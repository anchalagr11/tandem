from __future__ import annotations

from fastapi.testclient import TestClient

from app.fork import BoardFork
from app.main import create_app
from app.planners import DemoPlanner, PlanResult, PlannerError
from app.store import MemoryStore


class FnPlanner:
    name = "test"

    def __init__(self, fn):
        self.fn = fn

    def plan(self, fork: BoardFork, request: str, guard=None) -> PlanResult:
        if guard:
            guard()
        return PlanResult(summary=self.fn(fork) or "done")


def client(sync, planner=None) -> TestClient:
    return TestClient(create_app(MemoryStore(), sync, planner or DemoPlanner()))


def ask(c: TestClient, board: str = "b1") -> dict:
    r = c.post(f"/boards/{board}/proposals", json={"request": "split the big tasks", "requested_by": "Ana"})
    assert r.status_code == 202
    # TestClient runs background tasks before returning, so drafting is done.
    return c.get(f"/proposals/{r.json()['id']}").json()


def test_drafts_a_pending_proposal_without_touching_the_board(sync) -> None:
    c = client(sync)
    p = ask(c)
    assert p["status"] == "pending"
    assert p["planner"] == "demo"
    assert len(p["ops"]) == 4  # 2 tasks in progress -> 2 edits + 2 creates
    assert {x["kind"] for x in p["preview"]} == {"created", "edited"}
    assert set(p["base_fingerprints"]) == {"t2", "t3"}
    assert sync.applied == []


def test_approve_applies_ops(sync) -> None:
    c = client(sync)
    p = ask(c)
    r = c.post(f"/proposals/{p['id']}/decision", json={"decision": "approve", "by": "Ben"})
    assert r.json()["status"] == "applied"
    assert r.json()["decided_by"] == "Ben"
    assert sync.applied == [(p["id"], p["ops"])]


def test_reject_discards(sync) -> None:
    c = client(sync)
    p = ask(c)
    r = c.post(f"/proposals/{p['id']}/decision", json={"decision": "reject", "by": "Ben"})
    assert r.json()["status"] == "rejected"
    assert sync.applied == []


def test_only_the_first_decision_counts(sync) -> None:
    c = client(sync)
    p = ask(c)
    assert c.post(f"/proposals/{p['id']}/decision", json={"decision": "reject", "by": "Ben"}).status_code == 200
    r = c.post(f"/proposals/{p['id']}/decision", json={"decision": "approve", "by": "Ana"})
    assert r.status_code == 409
    assert "rejected" in r.json()["detail"]
    assert sync.applied == []


def test_board_changed_underneath_means_nothing_applies(sync) -> None:
    c = client(sync)
    p = ask(c)
    sync.board["tasks"][1]["archived"] = True  # someone archived t2 meanwhile
    r = c.post(f"/proposals/{p['id']}/decision", json={"decision": "approve", "by": "Ben"})
    assert r.json()["status"] == "cancelled"
    assert "no longer fits" in r.json()["error"]
    assert r.json()["stale_changes"] == [{"taskId": "t2", "title": "Redesign settings", "fields": ["archived"]}]
    assert sync.applied == []


def test_no_changes_and_planner_errors_are_reported(sync) -> None:
    p = ask(client(sync, FnPlanner(lambda fork: "Nothing to do.")))
    assert p["status"] == "no_changes" and p["summary"] == "Nothing to do."

    def boom(fork):
        raise PlannerError("The agent hit its limit of 12 steps.")

    p = ask(client(sync, FnPlanner(boom)))
    assert p["status"] == "failed" and "12 steps" in p["error"]


def test_lists_proposals_newest_first(sync) -> None:
    c = client(sync)
    first = ask(c)
    second = ask(c)
    assert [p["id"] for p in c.get("/boards/b1/proposals").json()] == [second["id"], first["id"]]
    assert c.get("/boards/other/proposals").json() == []


def test_op_cap_applies_to_every_planner(sync) -> None:
    def flood(fork):
        for i in range(30):  # bypasses the tools' own cap on purpose
            fork.create_task("c-todo", f"task {i}")

    p = ask(client(sync, FnPlanner(flood)))
    assert p["status"] == "blocked"
    assert [v["rule"] for v in p["violations"]] == ["too_many_ops"]
    assert "30 changes" in p["violations"][0]["message"]
    assert sync.applied == []


def test_demo_planner_stays_under_the_cap(sync) -> None:
    sync.board["tasks"] += [
        {"id": f"x{i}", "title": f"Extra {i}", "description": "", "columnId": "c-doing",
         "order": f"b{i}", "assignee": None, "archived": False}
        for i in range(11)
    ]  # 13 tasks in progress -> would need 26 changes
    p = ask(client(sync))
    assert p["status"] == "pending"
    assert len(p["ops"]) == 24  # 12 tasks x 2 changes
    assert "Stopped at the limit of 25" in p["summary"]


def test_busy_board_returns_429(sync) -> None:
    store = MemoryStore()
    store.create("b1", "already running", "Ana", "demo")
    c = TestClient(create_app(store, sync, DemoPlanner()))
    r = c.post("/boards/b1/proposals", json={"request": "again", "requested_by": "Ben"})
    assert r.status_code == 429
