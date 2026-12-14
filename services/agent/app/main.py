"""Agent + rules service.

Life of one request:
  1. A person asks the agent for help: POST /boards/{board}/proposals.
  2. In the background the service snapshots the live board, gives the agent
     a private fork, and records its edits as semantic ops with a preview.
  3. The rule checker (plain code, policy/agent-policy.json) vets the ops.
     A proposal that breaks a rule is `blocked` and never shown for approval.
  4. A person approves or rejects. Only the first decision counts.
  5. The sync server re-checks staleness and the rules against the live
     board, then applies the ops in one transaction.

Every step is written to an append-only audit log. Each board has an off
switch that stops a running agent and blocks new runs and approvals.
"""

from __future__ import annotations

import logging
import os
from datetime import datetime, timezone
from typing import Any, Literal

from fastapi import BackgroundTasks, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from .fork import BoardFork
from .planners import ClaudePlanner, DemoPlanner, Planner, PlannerError, PlannerStopped
from .rules import Policy, check_proposal
from .store import BoardBusy, MemoryStore, PostgresStore, Store
from .sync_client import ApplyConflict, HttpSyncClient, PolicyRejected, SyncClient

log = logging.getLogger("tandem.agent")


class ProposalRequest(BaseModel):
    request: str = Field(min_length=1, max_length=2000)
    requested_by: str = Field(min_length=1, max_length=100)


class Decision(BaseModel):
    decision: Literal["approve", "reject"]
    by: str = Field(min_length=1, max_length=100)


class AgentSwitch(BaseModel):
    enabled: bool
    by: str = Field(min_length=1, max_length=100)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def create_app(
    store: Store,
    sync: SyncClient,
    planner: Planner,
    cors_origins: list[str] | None = None,
    policy: Policy | None = None,
) -> FastAPI:
    policy = policy or Policy.load()
    app = FastAPI(title="Tandem agent service")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=cors_origins or ["http://localhost:5173"],
        allow_methods=["GET", "POST"],
        allow_headers=["content-type"],
    )

    def draft(proposal_id: str, board: str, request: str, requested_by: str) -> None:
        def guard() -> None:
            if not store.agent_enabled(board):
                raise PlannerStopped("The agent was switched off for this board.")

        try:
            fork = BoardFork(sync.snapshot(board))
            result = planner.plan(fork, request, guard=guard)
            violations = check_proposal(fork.base, fork.ops, policy, requested_by)
            if violations:
                status = "blocked"
            else:
                status = "pending" if fork.ops else "no_changes"
            store.update(
                proposal_id,
                status=status,
                summary=result.summary,
                ops=fork.ops,
                preview=fork.preview(),
                base_fingerprints=fork.base_fingerprints(),
                violations=violations,
                usage=result.usage,
                finished_at=_now(),
            )
            if violations:
                store.audit(board, "rules", "proposal.blocked", proposal_id, stage="agent-service", violations=violations)
            else:
                store.audit(board, "agent", f"proposal.{status}", proposal_id,
                            changes=len(fork.ops), summary=result.summary, usage=result.usage)
        except PlannerStopped as exc:
            store.update(proposal_id, status="failed", error=str(exc), finished_at=_now())
            store.audit(board, "system", "proposal.stopped", proposal_id, reason=str(exc))
        except PlannerError as exc:
            store.update(proposal_id, status="failed", error=str(exc), finished_at=_now())
            store.audit(board, "agent", "proposal.failed", proposal_id, error=str(exc))
        except Exception as exc:  # keep the proposal visible instead of stuck in drafting
            log.exception("drafting proposal %s failed", proposal_id)
            store.update(proposal_id, status="failed", error=f"Agent error: {exc}", finished_at=_now())
            store.audit(board, "system", "proposal.failed", proposal_id, error=str(exc))

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok", "planner": planner.name}

    @app.get("/boards/{board}/agent")
    def agent_status(board: str) -> dict[str, Any]:
        return {"board": board, "enabled": store.agent_enabled(board), "planner": planner.name}

    @app.post("/boards/{board}/agent")
    def switch_agent(board: str, body: AgentSwitch) -> dict[str, Any]:
        store.set_agent_enabled(board, body.enabled, body.by)
        store.audit(board, body.by, "agent.enabled" if body.enabled else "agent.disabled")
        return agent_status(board)

    @app.post("/boards/{board}/proposals", status_code=202)
    def ask_agent(board: str, body: ProposalRequest, tasks: BackgroundTasks) -> dict[str, Any]:
        if not store.agent_enabled(board):
            raise HTTPException(403, "The agent is switched off for this board.")
        # One agent run per board at a time, reserved atomically by the store,
        # so a busy board can't pile up work or duplicate model calls.
        try:
            proposal = store.create(board, body.request, body.requested_by, planner.name)
        except BoardBusy:
            raise HTTPException(429, "The agent is already working on this board.") from None
        store.audit(board, body.requested_by, "proposal.requested", proposal["id"], request=body.request)
        tasks.add_task(draft, proposal["id"], board, body.request, body.requested_by)
        return proposal

    @app.get("/boards/{board}/proposals")
    def list_proposals(board: str) -> list[dict[str, Any]]:
        return store.list(board)

    @app.get("/boards/{board}/audit")
    def audit_log(board: str, limit: int = 100) -> list[dict[str, Any]]:
        return store.audit_list(board, min(max(limit, 1), 500))

    @app.get("/proposals/{proposal_id}")
    def get_proposal(proposal_id: str) -> dict[str, Any]:
        proposal = store.get(proposal_id)
        if not proposal:
            raise HTTPException(404, "No such proposal.")
        return proposal

    @app.post("/proposals/{proposal_id}/decision")
    def decide(proposal_id: str, body: Decision) -> dict[str, Any]:
        existing = store.get(proposal_id)
        if not existing:
            raise HTTPException(404, "No such proposal.")
        if body.decision == "approve" and not store.agent_enabled(existing["board"]):
            raise HTTPException(403, "The agent is switched off for this board. Turn it back on to approve.")
        proposal = store.decide(proposal_id, "applying" if body.decision == "approve" else "rejected", body.by)
        if proposal is None:
            raise HTTPException(409, f"Already decided: {store.get(proposal_id)['status']}.")  # type: ignore[index]
        board = proposal["board"]
        if body.decision == "reject":
            store.audit(board, body.by, "proposal.rejected", proposal_id)
            return proposal
        store.audit(board, body.by, "proposal.approved", proposal_id)
        try:
            created = sync.apply(board, proposal_id, proposal["ops"], proposal["requested_by"])
            store.update(proposal_id, status="applied", finished_at=_now())
            store.audit(board, "sync-server", "proposal.applied", proposal_id, created=created)
        except ApplyConflict as exc:
            error = f"The board changed and this proposal no longer fits: {exc}. Nothing was applied."
            store.update(proposal_id, status="failed", finished_at=_now(), error=error)
            store.audit(board, "sync-server", "proposal.conflict", proposal_id, error=str(exc))
        except PolicyRejected as exc:
            store.update(proposal_id, status="blocked", finished_at=_now(), violations=exc.violations,
                         error="The sync server's rule check refused this proposal. Nothing was applied.")
            store.audit(board, "rules", "proposal.blocked", proposal_id, stage="sync-server", violations=exc.violations)
        except Exception as exc:
            log.exception("applying proposal %s failed", proposal_id)
            store.update(proposal_id, status="failed", finished_at=_now(), error=f"Could not apply: {exc}")
            store.audit(board, "system", "proposal.failed", proposal_id, error=str(exc))
        return store.get(proposal_id)  # type: ignore[return-value]

    return app


def _planner_from_env(policy: Policy) -> Planner:
    kind = os.environ.get("AGENT_PLANNER", "demo")
    if kind == "claude":
        return ClaudePlanner(
            model=os.environ.get("AGENT_MODEL", "claude-opus-5-5"),
            max_steps=policy.max_steps,
            max_ops=policy.max_ops_per_proposal,
            max_tokens_per_run=policy.max_tokens_per_run,
        )
    if kind == "demo":
        log.warning("AGENT_PLANNER=demo: using the built-in demo planner, not Claude")
        return DemoPlanner(max_ops=policy.max_ops_per_proposal)
    raise RuntimeError(f"Unknown AGENT_PLANNER {kind!r} (use claude or demo)")


def app_from_env() -> FastAPI:
    """Entry point: `uvicorn app.main:app_from_env --factory`."""
    policy = Policy.load()
    url = os.environ.get("DATABASE_URL")
    store: Store = PostgresStore(url) if url else MemoryStore()
    sync = HttpSyncClient(
        os.environ.get("SYNC_HTTP_URL", "http://localhost:1234"),
        os.environ.get("TANDEM_INTERNAL_SECRET", "dev-internal-secret"),
    )
    origins = [o.strip() for o in os.environ.get("CORS_ORIGINS", "http://localhost:5173").split(",")]
    return create_app(store, sync, _planner_from_env(policy), origins, policy)
