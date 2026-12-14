"""Weeks 6-7: stale re-checks, undo, the outbox and half-finished proposals."""

from __future__ import annotations

import os
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.fork import BoardFork, OpError
from app.main import create_app
from app.outbox import OutboxWorker, SendError, parse_targets
from app.planners import DemoPlanner
from app.store import MemoryStore, PostgresStore

TARGETS = {"team-chat": "https://hooks.example/team-chat"}


class FakeSender:
    def __init__(self, fail: int = 0):
        self.fail = fail
        self.calls: list[tuple[str, dict, str]] = []

    def send(self, url, payload, key):
        self.calls.append((url, payload, key))
        if self.fail > 0:
            self.fail -= 1
            raise SendError("HTTP 503: try later")


def setup(sync, sender=None, **kw):
    store = MemoryStore()
    app = create_app(store, sync, DemoPlanner(), targets=TARGETS, sender=sender or FakeSender(),
                     outbox_settings={"max_attempts": 3, "base_delay": 1, "rng": lambda: 1.0}, **kw)
    return store, app, TestClient(app)


def ask(c, request="split the in-progress work", board="b1"):
    r = c.post(f"/boards/{board}/proposals", json={"request": request, "requested_by": "Ana"})
    assert r.status_code == 202, r.text
    return c.get(f"/proposals/{r.json()['id']}").json()


def approve(c, p, by="Ben"):
    return c.post(f"/proposals/{p['id']}/decision", json={"decision": "approve", "by": by}).json()


def actions(c, board="b1"):
    return [e["action"] for e in reversed(c.get(f"/boards/{board}/audit").json())]


def later(seconds: float) -> datetime:
    return datetime.now(timezone.utc) + timedelta(seconds=seconds)


# ---- staleness --------------------------------------------------------------


def test_stale_proposal_is_refreshed_and_needs_a_fresh_approval(sync) -> None:
    _, _, c = setup(sync)
    p = ask(c)
    assert p["revision"] == 1
    sync.task("t2")["title"] = "Redesign settings page"  # a person edits a task the agent touches
    body = approve(c, p)
    assert body["status"] == "pending" and body["revision"] == 2
    assert body["decided_by"] is None
    assert body["stale_changes"] == [{"taskId": "t2", "title": "Redesign settings page", "fields": ["title"]}]
    # The preview now starts from the person's edit, so the reviewer sees it.
    entry = next(e for e in body["preview"] if e["taskId"] == "t2")
    assert entry["before"]["title"] == "Redesign settings page"
    assert sync.applied == []
    # A second approval of the refreshed proposal goes through.
    assert approve(c, body)["status"] == "applied"
    assert actions(c)[-4:] == ["proposal.approved", "proposal.stale", "proposal.approved", "proposal.applied"]


def test_untouched_tasks_changing_is_not_stale(sync) -> None:
    _, _, c = setup(sync)
    p = ask(c)
    sync.task("t1")["title"] = "Plan the Q2 launch"  # not part of the proposal
    assert approve(c, p)["status"] == "applied"


def test_replay_keeps_refs_and_unassigning() -> None:
    from tests.conftest import make_board

    fork = BoardFork(make_board(), ("team-chat",))
    fork.create_task("c-todo", "New", index=0)
    fork.edit_task("t2", assignee="")
    fork.edit_task("new-1", title="Newer")
    fork.post_message("team-chat", "hi")
    again = BoardFork(make_board(), ("team-chat",))
    again.replay(fork.ops)
    assert again.ops == fork.ops
    gone = make_board()
    gone["tasks"][1]["archived"] = True
    with pytest.raises(OpError, match="Change 2 no longer fits"):
        BoardFork(gone, ("team-chat",)).replay(fork.ops)


# ---- undo -------------------------------------------------------------------


def test_undo_reverts_cleanly(sync) -> None:
    _, _, c = setup(sync)
    p = approve(c, ask(c))
    assert p["status"] == "applied" and p["receipt"]
    plan = c.get(f"/proposals/{p['id']}/undo").json()
    assert plan["conflicts"] == [] and len(plan["steps"]) >= 4
    r = c.post(f"/proposals/{p['id']}/undo", json={"by": "Ana"})
    assert r.status_code == 200, r.text
    assert r.json()["proposal"]["status"] == "undone"
    assert sync.task("t2")["title"] == "Redesign settings"
    assert all(t["archived"] for t in sync.board["tasks"] if t["id"].startswith("real-"))
    assert actions(c)[-1] == "proposal.undone"
    assert c.post(f"/proposals/{p['id']}/undo", json={"by": "Ana"}).status_code == 409


def test_undo_keeps_what_people_changed_unless_told_to_revert(sync) -> None:
    _, _, c = setup(sync)
    p = approve(c, ask(c))
    sync.task("t2")["title"] = "Settings: part 1 (Sam's version)"  # a person edits after apply
    plan = c.get(f"/proposals/{p['id']}/undo").json()
    assert [(x["taskId"], x["field"]) for x in plan["conflicts"]] == [("t2", "title")]
    c.post(f"/proposals/{p['id']}/undo", json={"by": "Ana", "decisions": {"t2:title": "keep"}})
    assert sync.task("t2")["title"] == "Settings: part 1 (Sam's version)"
    assert sync.task("t2")["assignee"] == "Sam"  # the agent's assignee change was still reverted


def test_undo_can_revert_a_conflict_when_asked(sync) -> None:
    _, _, c = setup(sync)
    p = approve(c, ask(c))
    sync.task("t3")["title"] = "Fix login bug (half done)"
    c.post(f"/proposals/{p['id']}/undo", json={"by": "Ana", "decisions": {"t3:title": "revert"}})
    assert sync.task("t3")["title"] == "Fix login bug"


def test_only_applied_proposals_can_be_undone(sync) -> None:
    _, _, c = setup(sync)
    p = ask(c)
    assert c.get(f"/proposals/{p['id']}/undo").status_code == 409


# ---- outside actions and the outbox ------------------------------------------


def test_outside_message_is_previewed_then_sent_after_approval(sync) -> None:
    sender = FakeSender()
    _, app, c = setup(sync, sender)
    p = ask(c, "split the in-progress work and announce it")
    msg = [op for op in p["ops"] if op["type"] == "post_message"]
    assert msg and msg[0]["target"] == "team-chat"
    assert sender.calls == [] and p["actions"] == []  # nothing goes out before approval
    p = approve(c, p)
    assert p["status"] == "applied"
    assert [a["status"] for a in p["actions"]] == ["pending"]
    assert all(op["type"] != "post_message" for _, ops in sync.applied for op in ops)
    assert app.state.outbox.run_once() == 1
    url, payload, key = sender.calls[0]
    assert url == TARGETS["team-chat"] and key == f"{p['id']}:{len(p['ops']) - 1}"
    assert payload["text"].startswith("Heads up") and payload["proposalId"] == p["id"]
    assert c.get(f"/proposals/{p['id']}").json()["actions"][0]["status"] == "sent"


def test_unknown_targets_are_refused_while_planning() -> None:
    from tests.conftest import make_board

    with pytest.raises(OpError, match="Unknown message target"):
        BoardFork(make_board(), ("team-chat",)).post_message("everyone@company", "hi")


def test_failures_back_off_then_land_in_the_holding_queue(sync) -> None:
    sender = FakeSender(fail=10)
    _, app, c = setup(sync, sender)
    p = approve(c, ask(c, "split and announce"))
    worker: OutboxWorker = app.state.outbox
    assert worker.run_once() == 1  # attempt 1 fails
    item = c.get(f"/proposals/{p['id']}").json()["actions"][0]
    assert item["status"] == "pending" and item["attempts"] == 1
    assert worker.run_once() == 0  # not due yet: backing off
    assert worker.run_once(later(1.5)) == 1  # attempt 2 (after ~1s)
    assert worker.run_once(later(2.5)) == 0  # attempt 3 waits ~2s more
    assert worker.run_once(later(10)) == 1
    dead = c.get("/boards/b1/outbox?status=dead").json()
    assert len(dead) == 1 and dead[0]["attempts"] == 3 and "503" in dead[0]["errors"][-1]["error"]
    assert "url" not in dead[0] and "hooks.example" not in str(dead)  # URLs never reach the browser
    assert {k for (_, _, k) in sender.calls} == {dead[0]["proposal_id"] + ":" + str(dead[0]["idx"])}
    assert "outbox.dead" in actions(c)

    # A person retries from the holding queue; this time it goes through.
    sender.fail = 0
    r = c.post(f"/outbox/{dead[0]['id']}/retry", json={"by": "Ana"})
    assert r.status_code == 200 and r.json()["status"] == "pending"
    assert worker.run_once() == 1
    assert c.get(f"/proposals/{p['id']}").json()["actions"][0]["status"] == "sent"
    assert c.post(f"/outbox/{dead[0]['id']}/retry", json={"by": "Ana"}).status_code == 409


def test_retry_after_the_board_changed_needs_a_fresh_ok(sync) -> None:
    sender = FakeSender(fail=3)
    _, app, c = setup(sync, sender)
    approve(c, ask(c, "split and announce"))
    for t in (0, 2, 10):
        app.state.outbox.run_once(later(t))
    item = c.get("/boards/b1/outbox?status=dead").json()[0]
    sync.task("t2")["title"] = "Settings, renamed by Sam"
    r = c.post(f"/outbox/{item['id']}/retry", json={"by": "Ana"})
    assert r.status_code == 409
    assert r.json()["detail"]["changed"] == ["Redesign settings (part 1)"]
    r = c.post(f"/outbox/{item['id']}/retry", json={"by": "Ana", "confirm": True})
    assert r.status_code == 200
    log = c.get("/boards/b1/audit").json()
    assert log[0]["action"] == "outbox.retried" and log[0]["details"]["reapproved_after_changes"]


def test_undo_cancels_messages_not_yet_sent(sync) -> None:
    _, app, c = setup(sync)
    p = approve(c, ask(c, "split and announce"))
    c.post(f"/proposals/{p['id']}/undo", json={"by": "Ana"})
    assert c.get(f"/proposals/{p['id']}").json()["actions"][0]["status"] == "cancelled"
    assert app.state.outbox.run_once() == 0


def test_unconfigured_target_goes_straight_to_the_holding_queue(sync) -> None:
    store, app, c = setup(sync)
    approve(c, ask(c, "split and announce"))
    app.state.outbox.targets = {}  # config changed after approval
    app.state.outbox.run_once()
    assert c.get("/boards/b1/outbox?status=dead").json()[0]["attempts"] == 1


def test_backoff_grows_and_is_capped() -> None:
    w = OutboxWorker(MemoryStore(), {}, FakeSender(), base_delay=2, max_delay=10, rng=lambda: 1.0)
    assert [w.backoff(n) for n in (1, 2, 3, 4, 5)] == [2, 4, 8, 10, 10]
    w.rng = lambda: 0.0
    assert w.backoff(2) == 2  # jitter takes it down to half at most


def test_parse_targets() -> None:
    assert parse_targets("a=http://x/1, b = http://y ,bad,") == {"a": "http://x/1", "b": "http://y"}


# ---- half-finished proposals --------------------------------------------------


def test_lost_reply_after_apply_is_finished_by_the_sweep(sync) -> None:
    _, app, c = setup(sync, recover_after=0)
    p = ask(c, "split and announce")
    sync.fail_next, sync.fail_after_applying = 1, True  # the board changes, then the reply is lost
    body = approve(c, p)
    assert body["status"] == "applying" and "Not confirmed yet" in body["error"]
    assert len(sync.applied) == 1
    app.state.recover()
    body = c.get(f"/proposals/{p['id']}").json()
    assert body["status"] == "applied" and body["error"] is None
    assert len(sync.applied) == 1  # applied once, not twice
    assert len(body["actions"]) == 1  # and the message queued once
    app.state.recover()
    assert len(c.get(f"/proposals/{p['id']}").json()["actions"]) == 1
    assert "proposal.unconfirmed" in actions(c)


def test_unreachable_sync_server_is_retried_by_the_sweep(sync) -> None:
    _, app, c = setup(sync, recover_after=0)
    p = ask(c)
    sync.fail_next = 1
    assert approve(c, p)["status"] == "applying"
    assert sync.applied == []
    app.state.recover()
    assert c.get(f"/proposals/{p['id']}").json()["status"] == "applied"


# ---- the dev webhook sink ---------------------------------------------------


def test_dev_sink_dedupes_and_can_fail_on_purpose(sync) -> None:
    _, _, c = setup(sync, dev_sink=True)
    c.post("/dev/webhook/team-chat/fail", json={"times": 1})
    h = {"Idempotency-Key": "p:0"}
    assert c.post("/dev/webhook/team-chat", json={"text": "hi"}, headers=h).status_code == 503
    assert c.post("/dev/webhook/team-chat", json={"text": "hi"}, headers=h).json() == {"ok": True}
    assert c.post("/dev/webhook/team-chat", json={"text": "hi"}, headers=h).json()["duplicate"] is True
    assert len(c.get("/dev/webhook/team-chat").json()) == 1


# ---- store: outbox and transitions, on both stores ---------------------------

params = ["memory"] + (["postgres"] if os.environ.get("TEST_DATABASE_URL") else [])


@pytest.fixture(params=params)
def store(request):
    if request.param == "memory":
        return MemoryStore()
    return PostgresStore(os.environ["TEST_DATABASE_URL"])


def test_store_outbox_lifecycle(store) -> None:
    board = f"board-ob-{uuid.uuid4()}"
    p = store.create(board, "x", "Ana", "demo")
    item = {"idx": 3, "kind": "post_message", "target": "team-chat", "payload": {"text": "hi"}}
    store.outbox_enqueue(board, p["id"], [item])
    store.outbox_enqueue(board, p["id"], [item])  # same key: no duplicate
    rows = store.outbox_for_proposals([p["id"]])[p["id"]]
    assert len(rows) == 1 and rows[0]["idempotency_key"] == f"{p['id']}:3"
    mine = lambda rs: [r["id"] for r in rs if r["board"] == board]  # noqa: E731  (the test DB is shared)
    assert mine(store.outbox_claim(later(1), limit=1000)) == [rows[0]["id"]]
    assert mine(store.outbox_claim(later(1), limit=1000)) == []  # claimed once
    assert store.outbox_reset_stuck() >= 1
    store.outbox_claim(later(1))
    store.outbox_update(rows[0]["id"], status="dead", attempts=5, errors=[{"error": "x"}])
    assert store.outbox_list(board, "dead")[0]["errors"] == [{"error": "x"}]
    assert store.outbox_requeue(rows[0]["id"])["status"] == "pending"
    assert store.outbox_requeue(rows[0]["id"]) is None
    assert store.outbox_cancel(p["id"]) == 1
    assert store.outbox_get(rows[0]["id"])["status"] == "cancelled"


def test_store_transition_is_compare_and_set(store) -> None:
    p = store.create(f"board-tr-{uuid.uuid4()}", "x", "Ana", "demo")
    assert store.transition(p["id"], "pending", status="applied") is None
    store.update(p["id"], status="pending")
    got = store.transition(p["id"], "pending", status="applying", revision=2, stale_changes=[{"taskId": "t1"}])
    assert got["status"] == "applying" and got["revision"] == 2 and got["stale_changes"] == [{"taskId": "t1"}]
    assert p["id"] in [r["id"] for r in store.by_status("applying")]


# ---- review fixes -------------------------------------------------------------


def test_reordering_a_task_within_its_column_makes_the_proposal_stale(sync) -> None:
    _, _, c = setup(sync)
    p = ask(c)
    sync.task("t3")["order"] = "Zz"  # a person drags "Fix login bug" to the top of In progress
    body = approve(c, p)
    assert body["status"] == "pending" and body["revision"] == 2
    assert body["stale_changes"] == [{"taskId": "t3", "title": "Fix login bug", "fields": ["position"]}]
    assert sync.applied == []


def test_interrupted_undo_that_never_reached_the_board_goes_back_to_applied(sync) -> None:
    store, app, c = setup(sync, recover_after=0)
    p = approve(c, ask(c))
    # The service stops right after marking the undo as started.
    store.transition(p["id"], "applied", status="undoing", undone_by="Ana", undone_at=later(-1))
    app.state.recover()
    got = c.get(f"/proposals/{p['id']}").json()
    assert got["status"] == "applied" and got["undone_by"] is None
    assert "proposal.undo_interrupted" in actions(c)
    # And undo works normally afterwards.
    assert c.post(f"/proposals/{p['id']}/undo", json={"by": "Ana"}).json()["proposal"]["status"] == "undone"


def test_interrupted_undo_that_did_reach_the_board_is_recorded_as_undone(sync) -> None:
    store, app, c = setup(sync, recover_after=0)
    p = approve(c, ask(c, "split and announce"))
    store.transition(p["id"], "applied", status="undoing", undone_by="Ana", undone_at=later(-1))
    sync.undo("b1", p["id"])  # the board was undone, but the service never recorded it
    app.state.recover()
    got = c.get(f"/proposals/{p['id']}").json()
    assert got["status"] == "undone" and got["undone_by"] == "Ana"
    assert got["actions"][0]["status"] == "cancelled"


def test_a_claimed_message_is_not_sent_once_its_proposal_is_undone(sync) -> None:
    sender = FakeSender()
    store, app, c = setup(sync, sender)
    p = approve(c, ask(c, "split and announce"))
    [item] = store.outbox_claim(later(1))  # the worker has claimed it...
    c.post(f"/proposals/{p['id']}/undo", json={"by": "Ana"})  # ...then someone undoes
    app.state.outbox._attempt(item, later(1))  # ...then the worker gets to it
    assert sender.calls == []
    assert store.outbox_get(item["id"])["status"] == "cancelled"
    assert "outbox.cancelled" in actions(c)


def test_messages_wait_while_their_proposal_is_applying_or_undoing(sync) -> None:
    sender = FakeSender()
    store, app, c = setup(sync, sender)
    p = approve(c, ask(c, "split and announce"))
    store.transition(p["id"], "applied", status="undoing", undone_by="Ana", undone_at=later(0))
    assert app.state.outbox.run_once() == 1
    item = store.outbox_for_proposals([p["id"]])[p["id"]][0]
    assert sender.calls == [] and item["status"] == "pending" and item["attempts"] == 0
    store.transition(p["id"], "undoing", status="applied")  # the undo failed: the message still goes
    assert app.state.outbox.run_once(later(5)) == 1
    assert len(sender.calls) == 1
