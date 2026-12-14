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
     - If a task the proposal touches changed since the agent planned, the
       service replays the ops on the current board, re-runs the rules and
       sends the refreshed proposal back for a fresh approval (revision + 1).
       If the ops no longer fit at all, the proposal is cancelled.
  6. Outside actions (messages) go to the outbox after the board change
     lands, and are sent with retries; repeated failures wait in a holding
     queue for a person to retry.
  7. An applied proposal can be undone. Fields people changed since are
     conflicts: kept unless a person chooses to revert them.

Every step is written to an append-only audit log. Each board has an off
switch that stops a running agent and blocks new runs and approvals.
"""

from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Literal

from fastapi import BackgroundTasks, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from .fork import BoardFork, OpError, fingerprint
from .outbox import HttpSender, OutboxWorker, Sender, parse_targets
from .planners import ClaudePlanner, DemoPlanner, Planner, PlannerError, PlannerStopped
from .rules import Policy, check_proposal
from .store import BoardBusy, MemoryStore, PostgresStore, Store
from .sync_client import ApplyConflict, HttpSyncClient, PolicyRejected, StaleBoard, SyncClient, UndoRefused

log = logging.getLogger("tandem.agent")


class ProposalRequest(BaseModel):
    request: str = Field(min_length=1, max_length=2000)
    requested_by: str = Field(min_length=1, max_length=100)


class Decision(BaseModel):
    decision: Literal["approve", "reject"]
    by: str = Field(min_length=1, max_length=100)


class UndoRequest(BaseModel):
    by: str = Field(min_length=1, max_length=100)
    # "<taskId>:<field>" -> "revert" | "keep", for fields people changed since.
    decisions: dict[str, Literal["revert", "keep"]] = Field(default_factory=dict)


class RetryRequest(BaseModel):
    by: str = Field(min_length=1, max_length=100)
    # Required when the tasks the action is about changed since approval.
    confirm: bool = False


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
    targets: dict[str, str] | None = None,
    sender: Sender | None = None,
    outbox_settings: dict[str, Any] | None = None,
    run_worker: bool = False,
    recover_after: float = 30.0,
    dev_sink: bool = False,
) -> FastAPI:
    policy = policy or Policy.load()
    targets = targets or {}
    worker = OutboxWorker(store, targets, sender or HttpSender(), **(outbox_settings or {}))

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        if run_worker:
            worker.start()
        yield
        worker.stop()

    app = FastAPI(title="Tandem agent service", lifespan=lifespan)
    app.state.outbox = worker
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
            fork = BoardFork(sync.snapshot(board), tuple(targets))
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
        return with_actions_many(store.list(board))

    @app.get("/boards/{board}/audit")
    def audit_log(board: str, limit: int = 100) -> list[dict[str, Any]]:
        return store.audit_list(board, min(max(limit, 1), 500))

    @app.get("/proposals/{proposal_id}")
    def get_proposal(proposal_id: str) -> dict[str, Any]:
        proposal = store.get(proposal_id)
        if not proposal:
            raise HTTPException(404, "No such proposal.")
        return with_actions(proposal)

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
            store.audit(board, body.by, "proposal.rejected", proposal_id, revision=proposal["revision"])
            return with_actions(proposal)
        store.audit(board, body.by, "proposal.approved", proposal_id, revision=proposal["revision"])
        apply_approved(proposal)
        return with_actions(store.get(proposal_id))  # type: ignore[arg-type]

    def apply_approved(proposal: dict[str, Any]) -> None:
        """Apply an approved proposal (status `applying`). Safe to call again
        for the same proposal: the sync server applies a proposal at most once."""
        pid, board = proposal["id"], proposal["board"]
        board_ops = [op for op in proposal["ops"] if op["type"] != "post_message"]
        try:
            result = sync.apply(board, pid, board_ops, proposal["requested_by"], proposal["base_fingerprints"])
        except StaleBoard as exc:
            refresh_stale(proposal, exc.changed)
            return
        except ApplyConflict as exc:
            error = f"The board changed and this proposal no longer fits: {exc}. Nothing was applied."
            if store.transition(pid, "applying", status="failed", finished_at=_now(), error=error):
                store.audit(board, "sync-server", "proposal.conflict", pid, error=str(exc))
            return
        except PolicyRejected as exc:
            if store.transition(pid, "applying", status="blocked", finished_at=_now(), violations=exc.violations,
                                error="The sync server's rule check refused this proposal. Nothing was applied."):
                store.audit(board, "rules", "proposal.blocked", pid, stage="sync-server", violations=exc.violations)
            return
        except Exception as exc:
            # We don't know whether the board change landed. Leave the proposal
            # in `applying`: the recovery sweep asks the sync server again,
            # which either applies it or returns the receipt it already has.
            log.exception("applying proposal %s: no answer from the sync server", pid)
            store.transition(pid, "applying", error=f"Not confirmed yet ({exc}). Tandem will check again shortly.")
            store.audit(board, "system", "proposal.unconfirmed", pid, error=str(exc))
            return
        # Outside actions are queued before the proposal is marked applied, so a
        # crash in between leaves it `applying` and the sweep finishes the job;
        # queueing the same action twice is a no-op.
        actions = [
            {"idx": i, "kind": op["type"], "target": op["target"],
             "payload": {"text": op["text"], "board": board, "proposalId": pid}}
            for i, op in enumerate(proposal["ops"]) if op["type"] == "post_message"
        ]
        if actions:
            store.outbox_enqueue(board, pid, actions)
        if store.transition(pid, "applying", status="applied", receipt=result["receipt"], finished_at=_now(),
                            error=None):
            store.audit(board, "sync-server", "proposal.applied", pid, created=result["created"],
                        already_applied=result.get("alreadyApplied", False), outside_actions=len(actions))
            if actions:
                worker.wake()

    def refresh_stale(proposal: dict[str, Any], changed: list[str]) -> None:
        """Tasks changed under the proposal. Replay it on the current board and
        ask a person again, or cancel it if it no longer makes sense."""
        pid, board = proposal["id"], proposal["board"]
        live = sync.snapshot(board)
        notes = describe_changes(proposal, live, changed)
        fork = BoardFork(live, tuple(targets))
        try:
            fork.replay(proposal["ops"])
        except OpError as exc:
            if store.transition(pid, "applying", status="cancelled", stale_changes=notes, finished_at=_now(),
                                error=f"The board changed while this waited and it no longer fits. {exc} "
                                      f"Nothing was applied; ask the agent again."):
                store.audit(board, "sync-server", "proposal.cancelled", pid, changed=notes, reason=str(exc))
            return
        violations = check_proposal(fork.base, fork.ops, policy, proposal["requested_by"])
        fields: dict[str, Any] = dict(
            ops=fork.ops, preview=fork.preview(), base_fingerprints=fork.base_fingerprints(),
            stale_changes=notes, revision=proposal["revision"] + 1, violations=violations,
        )
        if violations:
            if store.transition(pid, "applying", status="blocked", finished_at=_now(), **fields,
                                error="After the board changed, this proposal breaks a rule. Nothing was applied."):
                store.audit(board, "rules", "proposal.blocked", pid, stage="stale-recheck", violations=violations)
            return
        if store.transition(pid, "applying", status="pending", decided_by=None, decided_at=None, error=None,
                            **fields):
            store.audit(board, "sync-server", "proposal.stale", pid, changed=notes, revision=fields["revision"])

    def describe_changes(proposal: dict[str, Any], live: dict[str, Any], changed: list[str]) -> list[dict[str, Any]]:
        """Say which fields people changed, comparing the preview's "before" side with the live board."""
        before_by_id = {e["taskId"]: e.get("before") for e in proposal["preview"]}
        columns = {c["id"]: c["title"] for c in live["columns"]}
        now_by_id = {t["id"]: t for t in live["tasks"]}
        notes = []
        for tid in changed:
            before, now = before_by_id.get(tid) or {}, now_by_id.get(tid)
            if now is None:
                notes.append({"taskId": tid, "title": before.get("title", tid), "fields": ["deleted"]})
                continue
            fields = [f for f in ("title", "description", "assignee") if before.get(f) != now.get(f)]
            if before.get("column") != columns.get(now["columnId"]):
                fields.append("column")
            if now["archived"]:
                fields.append("archived")
            if not fields:  # same column, same text: it was moved within its column
                fields.append("position")
            notes.append({"taskId": tid, "title": now["title"], "fields": fields})
        return notes

    def recover() -> None:
        """Finish half-done work: proposals approved but never confirmed
        applied, and undos interrupted before they were recorded."""
        cutoff = _now() - timedelta(seconds=recover_after)
        for proposal in store.by_status("applying"):
            decided = proposal.get("decided_at")
            if decided is None or decided <= cutoff:
                log.info("recovering half-finished proposal %s", proposal["id"])
                apply_approved(proposal)
        for proposal in store.by_status("undoing"):
            started = proposal.get("undone_at")
            if started is None or started <= cutoff:
                recover_undo(proposal)

    def recover_undo(proposal: dict[str, Any]) -> None:
        """An undo stopped midway. The board server knows whether it happened:
        it refuses a second undo of the same proposal."""
        pid, board = proposal["id"], proposal["board"]
        try:
            sync.undo(board, pid, dry_run=True)
        except UndoRefused as exc:
            if exc.status == 409 and store.transition(pid, "undoing", status="undone"):
                cancelled = store.outbox_cancel(pid)
                store.audit(board, proposal.get("undone_by") or "system", "proposal.undone", pid,
                            recovered=True, cancelled_actions=cancelled)
            return
        except Exception:
            log.exception("checking interrupted undo of %s", pid)
            return  # try again on the next sweep
        # The board was never undone: the proposal is applied, and undo can be tried again.
        if store.transition(pid, "undoing", status="applied", undone_by=None, undone_at=None):
            store.audit(board, "system", "proposal.undo_interrupted", pid)

    worker.on_tick = recover
    app.state.recover = recover

    def with_actions(proposal: dict[str, Any]) -> dict[str, Any]:
        return with_actions_many([proposal])[0]

    def with_actions_many(proposals: list[dict[str, Any]]) -> list[dict[str, Any]]:
        items = store.outbox_for_proposals([p["id"] for p in proposals])
        out = []
        for p in proposals:
            actions = [_public_item(i) for i in items.get(p["id"], [])]
            out.append({**p, "actions": actions})
        return out

    # ---- undo ----------------------------------------------------------------

    def applied(proposal_id: str) -> dict[str, Any]:
        proposal = store.get(proposal_id)
        if not proposal:
            raise HTTPException(404, "No such proposal.")
        if proposal["status"] != "applied":
            raise HTTPException(409, f"Only applied proposals can be undone (this one is {proposal['status']}).")
        return proposal

    @app.get("/proposals/{proposal_id}/undo")
    def undo_plan(proposal_id: str) -> dict[str, Any]:
        """What undo would do: clean steps, and conflicts where people changed the agent's work since."""
        proposal = applied(proposal_id)
        try:
            plan = sync.undo(proposal["board"], proposal_id, dry_run=True)
        except UndoRefused as exc:
            raise HTTPException(409, str(exc)) from None
        sent = [i for i in store.outbox_for_proposals([proposal_id])[proposal_id] if i["status"] == "sent"]
        return {**plan, "sent_actions": [_public_item(i) for i in sent]}

    @app.post("/proposals/{proposal_id}/undo")
    def undo(proposal_id: str, body: UndoRequest) -> dict[str, Any]:
        proposal = applied(proposal_id)
        board = proposal["board"]
        # undone_by/undone_at are set when undo starts, so an interrupted undo
        # can be found and finished by the recovery sweep.
        if not store.transition(proposal_id, "applied", status="undoing", undone_by=body.by, undone_at=_now()):
            raise HTTPException(409, "Someone else is undoing this proposal.")
        try:
            result = sync.undo(board, proposal_id, decisions=body.decisions)
        except UndoRefused as exc:
            if exc.status == 409:  # the board says it was already undone: record that
                result = {"reverted": [], "kept": []}
            else:
                store.transition(proposal_id, "undoing", status="applied", undone_by=None, undone_at=None)
                raise HTTPException(409, str(exc)) from None
        except Exception as exc:
            # Unknown outcome. Back to applied; if the undo did land, the next
            # attempt hears "already undone" and records it.
            store.transition(proposal_id, "undoing", status="applied", undone_by=None, undone_at=None)
            log.exception("undo of %s failed", proposal_id)
            raise HTTPException(502, f"Could not reach the board server: {exc}") from None
        store.transition(proposal_id, "undoing", status="undone", undone_at=_now())
        cancelled = store.outbox_cancel(proposal_id)
        store.audit(board, body.by, "proposal.undone", proposal_id,
                    reverted=len(result["reverted"]), kept=len(result["kept"]),
                    kept_fields=[f"{c['title']}: {c['field']}" for c in result["kept"]],
                    cancelled_actions=cancelled)
        return {**result, "proposal": with_actions(store.get(proposal_id))}  # type: ignore[arg-type]

    # ---- outbox / holding queue ----------------------------------------------

    @app.get("/boards/{board}/outbox")
    def outbox_list(board: str, status: str | None = None) -> list[dict[str, Any]]:
        items = store.outbox_list(board, status)
        proposals = {i["proposal_id"]: store.get(i["proposal_id"]) for i in items}
        return [
            {**_public_item(i), "proposal_summary": (proposals.get(i["proposal_id"]) or {}).get("summary")}
            for i in items
        ]

    @app.post("/outbox/{item_id}/retry")
    def retry(item_id: str, body: RetryRequest) -> dict[str, Any]:
        item = store.outbox_get(item_id)
        if not item:
            raise HTTPException(404, "No such outside action.")
        if item["status"] != "dead":
            raise HTTPException(409, f"Only items in the holding queue can be retried (this one is {item['status']}).")
        proposal = store.get(item["proposal_id"])
        if not proposal or proposal["status"] != "applied":
            raise HTTPException(409, "The proposal behind this action is no longer applied.")
        if not store.agent_enabled(item["board"]):
            raise HTTPException(403, "The agent is switched off for this board. Turn it back on to retry.")
        # The message was approved for the board as it was then. If the tasks it
        # is about changed since, a person has to approve sending it again.
        receipt = proposal.get("receipt") or []
        expected = {e["taskId"]: fingerprint(e["after"]) for e in receipt}
        live = sync.fingerprints(item["board"], list(expected)) if expected else {}
        changed = [e["after"]["title"] for e in receipt if live.get(e["taskId"]) != expected[e["taskId"]]]
        if changed and not body.confirm:
            raise HTTPException(409, {
                "message": "The tasks this message is about changed since it was approved. Approve sending it anyway?",
                "changed": changed,
            })
        requeued = store.outbox_requeue(item_id)
        if not requeued:
            raise HTTPException(409, "Already retried.")
        store.audit(item["board"], body.by, "outbox.retried", item["proposal_id"], item=item_id,
                    reapproved_after_changes=changed or None)
        worker.wake()
        return _public_item(requeued)

    if dev_sink:
        _mount_dev_sink(app)

    return app


def _public_item(item: dict[str, Any]) -> dict[str, Any]:
    """An outbox item as the browser sees it: no URLs, last few errors."""
    return {
        "id": item["id"], "proposal_id": item["proposal_id"], "idx": item["idx"], "kind": item["kind"],
        "target": item["target"], "text": item["payload"].get("text"), "status": item["status"],
        "attempts": item["attempts"], "errors": item["errors"][-3:], "next_attempt_at": item["next_attempt_at"],
        "sent_at": item["sent_at"], "created_at": item["created_at"],
    }


def _mount_dev_sink(app: FastAPI) -> None:
    """A stand-in webhook receiver for local demos and tests (DEV_WEBHOOK_SINK=1).

    POST /dev/webhook/{name}        receive (dedupes on Idempotency-Key)
    GET  /dev/webhook/{name}        what was received
    POST /dev/webhook/{name}/fail   {"times": n}: fail the next n deliveries with a 503
    """
    received: dict[str, list[dict[str, Any]]] = {}
    fail_next: dict[str, int] = {}

    @app.post("/dev/webhook/{name}")
    async def sink(name: str, request: Request) -> dict[str, Any]:
        if fail_next.get(name, 0) > 0:
            fail_next[name] -= 1
            raise HTTPException(503, "dev sink: failing on purpose")
        key = request.headers.get("idempotency-key")
        box = received.setdefault(name, [])
        if key and any(m["key"] == key for m in box):
            return {"ok": True, "duplicate": True}
        box.append({"key": key, "body": await request.json()})
        return {"ok": True}

    @app.get("/dev/webhook/{name}")
    def sink_list(name: str) -> list[dict[str, Any]]:
        return received.get(name, [])

    @app.post("/dev/webhook/{name}/fail")
    def sink_fail(name: str, body: dict[str, int]) -> dict[str, int]:
        fail_next[name] = int(body.get("times", 0))
        return {"times": fail_next[name]}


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
    return create_app(
        store, sync, _planner_from_env(policy), origins, policy,
        targets=parse_targets(os.environ.get("WEBHOOK_TARGETS")),
        outbox_settings={
            "max_attempts": int(os.environ.get("OUTBOX_MAX_ATTEMPTS", "5")),
            "base_delay": float(os.environ.get("OUTBOX_BASE_DELAY", "2")),
        },
        run_worker=True,
        recover_after=float(os.environ.get("RECOVER_AFTER_SECONDS", "30")),
        dev_sink=os.environ.get("DEV_WEBHOOK_SINK") == "1",
    )
