"""Store behaviour, run against the in-memory store and, when
TEST_DATABASE_URL is set (CI does), against Postgres too."""

from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor

import pytest

from app.store import MemoryStore, PostgresStore

params = ["memory"] + (["postgres"] if os.environ.get("TEST_DATABASE_URL") else [])


@pytest.fixture(params=params)
def store(request):
    if request.param == "memory":
        return MemoryStore()
    return PostgresStore(os.environ["TEST_DATABASE_URL"])


def test_round_trip(store) -> None:
    p = store.create("board-rt", "split tasks", "Ana", "demo")
    store.update(p["id"], status="pending", ops=[{"type": "archive_task", "taskId": "t1"}], summary="s")
    got = store.get(p["id"])
    assert got["status"] == "pending" and got["ops"] == [{"type": "archive_task", "taskId": "t1"}]
    assert store.get("not-a-uuid") is None


def test_concurrent_decisions_only_one_wins(store) -> None:
    p = store.create("board-race", "x", "Ana", "demo")
    store.update(p["id"], status="pending")
    attempts = [("applying", "Ana"), ("rejected", "Ben")] * 5
    with ThreadPoolExecutor(max_workers=10) as pool:
        results = list(pool.map(lambda a: store.decide(p["id"], *a), attempts))
    winners = [r for r in results if r is not None]
    assert len(winners) == 1
    assert store.get(p["id"])["status"] == winners[0]["status"]


def test_one_draft_per_board_even_when_racing(store) -> None:
    from app.store import BoardBusy

    board = f"board-busy-{os.getpid()}-{id(store)}"

    def attempt(_: int):
        try:
            return store.create(board, "x", "Ana", "demo")
        except BoardBusy:
            return None

    with ThreadPoolExecutor(max_workers=8) as pool:
        created = [p for p in pool.map(attempt, range(8)) if p]
    assert len(created) == 1
    # Once that draft finishes, the board is free again.
    store.update(created[0]["id"], status="pending")
    assert store.create(board, "y", "Ben", "demo")["status"] == "drafting"


def test_audit_log_and_agent_switch(store) -> None:
    board = f"board-audit-{os.getpid()}-{id(store)}"
    assert store.agent_enabled(board) is True
    store.set_agent_enabled(board, False, "Ana")
    assert store.agent_enabled(board) is False
    store.audit(board, "Ana", "agent.disabled")
    store.audit(board, "rules", "proposal.blocked", None, violations=[{"rule": "bulk_archive"}])
    entries = store.audit_list(board)
    assert [e["action"] for e in entries] == ["proposal.blocked", "agent.disabled"]
    assert entries[0]["details"] == {"violations": [{"rule": "bulk_archive"}]}


@pytest.mark.skipif("postgres" not in params, reason="needs TEST_DATABASE_URL")
def test_audit_log_is_append_only_in_postgres() -> None:
    import psycopg

    store = PostgresStore(os.environ["TEST_DATABASE_URL"])
    store.audit("board-ao", "Ana", "test.entry")
    with store.pool.connection() as conn:
        for sql in ("UPDATE audit_log SET actor = 'Mallory'", "DELETE FROM audit_log", "TRUNCATE audit_log"):
            with pytest.raises(psycopg.errors.RaiseException, match="append-only"):
                conn.execute(sql)
    assert store.audit_list("board-ao")[0]["actor"] == "Ana"
