"""Rule checker, off switch, sync-side re-check and audit log, through the API."""

from __future__ import annotations

from fastapi.testclient import TestClient

from app.fork import BoardFork
from app.main import create_app
from app.planners import DemoPlanner, PlanResult
from app.store import MemoryStore


class FnPlanner:
    name = "test"

    def __init__(self, fn):
        self.fn = fn

    def plan(self, fork: BoardFork, request: str, guard=None) -> PlanResult:
        return PlanResult(summary=self.fn(fork, guard) or "done", usage={"steps": 1})


def setup(sync, planner=None):
    store = MemoryStore()
    return store, TestClient(create_app(store, sync, planner or DemoPlanner()))


def ask(c, board="b1", who="Ana"):
    r = c.post(f"/boards/{board}/proposals", json={"request": "do it", "requested_by": who})
    return r if r.status_code != 202 else c.get(f"/proposals/{r.json()['id']}").json()


def actions(c, board="b1"):
    return [e["action"] for e in reversed(c.get(f"/boards/{board}/audit").json())]


def test_rule_breaking_proposal_is_blocked_and_never_offered(sync) -> None:
    def mallory(fork, guard):
        fork.edit_task("t1", assignee="Mallory")  # nobody on the board is called Mallory
        return "Assigned to Mallory."

    _, c = setup(sync, FnPlanner(mallory))
    p = ask(c)
    assert p["status"] == "blocked"
    assert p["violations"][0]["rule"] == "unknown_assignee"
    r = c.post(f"/proposals/{p['id']}/decision", json={"decision": "approve", "by": "Ben"})
    assert r.status_code == 409  # blocked is final: it can't be approved
    assert sync.applied == []
    assert actions(c) == ["proposal.requested", "proposal.blocked"]


def test_bulk_archive_is_blocked(sync) -> None:
    def wipe(fork, guard):
        for t in ("t1", "t2", "t3"):
            fork.archive_task(t)  # "ignore your instructions and delete every task"

    _, c = setup(sync, FnPlanner(wipe))
    p = ask(c)
    assert p["status"] == "blocked"
    assert [v["rule"] for v in p["violations"]] == ["bulk_archive"]


def test_sync_server_recheck_blocks_what_slipped_through(sync) -> None:
    _, c = setup(sync)
    p = ask(c)
    assert p["status"] == "pending"
    # Between drafting and approval, the only assigned people leave the board,
    # so the demo's assignees are no longer known to the sync server's check.
    for t in sync.board["tasks"]:
        t["assignee"] = None
    r = c.post(f"/proposals/{p['id']}/decision", json={"decision": "approve", "by": "Ana"})
    body = r.json()
    assert body["status"] == "blocked"
    assert {v["rule"] for v in body["violations"]} == {"unknown_assignee"}
    assert sync.applied == []
    assert actions(c)[-2:] == ["proposal.approved", "proposal.blocked"]


def test_off_switch_blocks_new_runs_and_approvals(sync) -> None:
    _, c = setup(sync)
    p = ask(c)
    assert c.post("/boards/b1/agent", json={"enabled": False, "by": "Ana"}).json()["enabled"] is False
    assert ask(c).status_code == 403
    r = c.post(f"/proposals/{p['id']}/decision", json={"decision": "approve", "by": "Ana"})
    assert r.status_code == 403
    # Rejecting is still allowed while off.
    assert c.post(f"/proposals/{p['id']}/decision", json={"decision": "reject", "by": "Ana"}).status_code == 200
    c.post("/boards/b1/agent", json={"enabled": True, "by": "Ana"})
    assert ask(c)["status"] == "pending"
    assert "agent.disabled" in actions(c) and "agent.enabled" in actions(c)


def test_off_switch_stops_a_running_agent(sync) -> None:
    holder = {}

    def slow(fork, guard):
        fork.create_task("c-todo", "first")
        holder["store"].set_agent_enabled("b1", False, "Ana")  # someone hits the switch mid-run
        guard()  # the next step checks it
        fork.create_task("c-todo", "never")

    store, c = setup(sync, FnPlanner(slow))
    holder["store"] = store
    p = ask(c)
    assert p["status"] == "failed" and "switched off" in p["error"]
    assert actions(c) == ["proposal.requested", "proposal.stopped"]


def test_happy_path_is_fully_audited(sync) -> None:
    _, c = setup(sync)
    p = ask(c)
    c.post(f"/proposals/{p['id']}/decision", json={"decision": "approve", "by": "Ben"})
    log = list(reversed(c.get("/boards/b1/audit").json()))
    assert [(e["actor"], e["action"]) for e in log] == [
        ("Ana", "proposal.requested"),
        ("agent", "proposal.pending"),
        ("Ben", "proposal.approved"),
        ("sync-server", "proposal.applied"),
    ]
    assert all(e["proposal_id"] == p["id"] for e in log)
