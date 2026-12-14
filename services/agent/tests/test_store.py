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
