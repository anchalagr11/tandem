"""Agent + rules service.

Flow for one request (weeks 3-4 of the plan):
  1. A person asks the agent for help: POST /boards/{board}/proposals.
  2. In the background, the service takes a snapshot of the live board from
     the sync server, gives the agent a private fork of it, and records the
     agent's edits as semantic ops with a before/after preview.
  3. The proposal waits as `pending` until a person approves or rejects it.
  4. On approval the sync server applies the ops to the live board in one
     transaction. If a task it touches is gone, nothing is applied.

The agent never writes to the live board from here. The rule checker
(week 5) and re-checking stale proposals (week 6) slot in between 2 and 4.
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
from .planners import MAX_OPS, ClaudePlanner, DemoPlanner, Planner, PlannerError
from .store import BoardBusy, MemoryStore, PostgresStore, Store
from .sync_client import ApplyConflict, HttpSyncClient, SyncClient

log = logging.getLogger("tandem.agent")


class ProposalRequest(BaseModel):
    request: str = Field(min_length=1, max_length=2000)
    requested_by: str = Field(min_length=1, max_length=100)


class Decision(BaseModel):
    decision: Literal["approve", "reject"]
    by: str = Field(min_length=1, max_length=100)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def create_app(
    store: Store,
    sync: SyncClient,
    planner: Planner,
    cors_origins: list[str] | None = None,
    max_ops: int = MAX_OPS,
) -> FastAPI:
    app = FastAPI(title="Tandem agent service")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=cors_origins or ["http://localhost:5173"],
        allow_methods=["GET", "POST"],
        allow_headers=["content-type"],
    )

    def draft(proposal_id: str, board: str, request: str) -> None:
        try:
            fork = BoardFork(sync.snapshot(board))
            result = planner.plan(fork, request)
            # Enforced here for every planner, whatever it does internally.
            if len(fork.ops) > max_ops:
                raise PlannerError(f"The proposal has {len(fork.ops)} changes; the limit is {max_ops}.")
            store.update(
                proposal_id,
                status="pending" if fork.ops else "no_changes",
                summary=result.summary,
                ops=fork.ops,
                preview=fork.preview(),
                base_fingerprints=fork.base_fingerprints(),
                finished_at=_now(),
            )
        except PlannerError as exc:
            store.update(proposal_id, status="failed", error=str(exc), finished_at=_now())
        except Exception as exc:  # keep the proposal visible instead of stuck in drafting
            log.exception("drafting proposal %s failed", proposal_id)
            store.update(proposal_id, status="failed", error=f"Agent error: {exc}", finished_at=_now())

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok", "planner": planner.name}

    @app.post("/boards/{board}/proposals", status_code=202)
    def ask_agent(board: str, body: ProposalRequest, tasks: BackgroundTasks) -> dict[str, Any]:
        # One agent run per board at a time, reserved atomically by the store,
        # so a busy board can't pile up work or duplicate model calls.
        try:
            proposal = store.create(board, body.request, body.requested_by, planner.name)
        except BoardBusy:
            raise HTTPException(429, "The agent is already working on this board.") from None
        tasks.add_task(draft, proposal["id"], board, body.request)
        return proposal

    @app.get("/boards/{board}/proposals")
    def list_proposals(board: str) -> list[dict[str, Any]]:
        return store.list(board)

    @app.get("/proposals/{proposal_id}")
    def get_proposal(proposal_id: str) -> dict[str, Any]:
        proposal = store.get(proposal_id)
        if not proposal:
            raise HTTPException(404, "No such proposal.")
        return proposal

    @app.post("/proposals/{proposal_id}/decision")
    def decide(proposal_id: str, body: Decision) -> dict[str, Any]:
        proposal = store.decide(proposal_id, "applying" if body.decision == "approve" else "rejected", body.by)
        if proposal is None:
            existing = store.get(proposal_id)
            if not existing:
                raise HTTPException(404, "No such proposal.")
            raise HTTPException(409, f"Already decided: {existing['status']}.")
        if body.decision == "reject":
            return proposal
        try:
            sync.apply(proposal["board"], proposal_id, proposal["ops"])
            store.update(proposal_id, status="applied", finished_at=_now())
        except ApplyConflict as exc:
            store.update(
                proposal_id, status="failed", finished_at=_now(),
                error=f"The board changed and this proposal no longer fits: {exc}. Nothing was applied.",
            )
        except Exception as exc:
            log.exception("applying proposal %s failed", proposal_id)
            store.update(proposal_id, status="failed", finished_at=_now(), error=f"Could not apply: {exc}")
        return store.get(proposal_id)  # type: ignore[return-value]

    return app


def _planner_from_env() -> Planner:
    kind = os.environ.get("AGENT_PLANNER", "demo")
    if kind == "claude":
        return ClaudePlanner(model=os.environ.get("AGENT_MODEL", "claude-opus-5-5"))
    if kind == "demo":
        log.warning("AGENT_PLANNER=demo: using the built-in demo planner, not Claude")
        return DemoPlanner()
    raise RuntimeError(f"Unknown AGENT_PLANNER {kind!r} (use claude or demo)")


def app_from_env() -> FastAPI:
    """Entry point: `uvicorn app.main:app_from_env --factory`."""
    url = os.environ.get("DATABASE_URL")
    store: Store = PostgresStore(url) if url else MemoryStore()
    sync = HttpSyncClient(
        os.environ.get("SYNC_HTTP_URL", "http://localhost:1234"),
        os.environ.get("TANDEM_INTERNAL_SECRET", "dev-internal-secret"),
    )
    origins = [o.strip() for o in os.environ.get("CORS_ORIGINS", "http://localhost:5173").split(",")]
    return create_app(store, sync, _planner_from_env(), origins)

