from __future__ import annotations

import copy
from typing import Any

import pytest

from app.rules import Policy, check_proposal
from app.sync_client import ApplyConflict, PolicyRejected


def make_board() -> dict[str, Any]:
    cols = [("c-todo", "To do", "a0"), ("c-doing", "In progress", "a1"), ("c-done", "Done", "a2")]
    tasks = [
        ("t1", "Plan the Q1 launch", "c-todo", "a0", None),
        ("t2", "Redesign settings", "c-doing", "a0", "Sam"),
        ("t3", "Fix login bug", "c-doing", "a1", "Priya"),
    ]
    return {
        "columns": [{"id": i, "title": t, "order": o} for i, t, o in cols],
        "tasks": [
            {"id": i, "title": t, "description": "", "columnId": c, "order": o, "assignee": a, "archived": False}
            for i, t, c, o, a in tasks
        ],
    }


class FakeSync:
    """Stands in for the sync server: holds one board and checks ops like applyOps does."""

    def __init__(self) -> None:
        self.board = make_board()
        self.applied: list[tuple[str, list[dict[str, Any]]]] = []
        self.policy = Policy.load()

    def snapshot(self, board: str) -> dict[str, Any]:
        return copy.deepcopy(self.board)

    def apply(self, board: str, proposal_id: str, ops: list[dict[str, Any]], requested_by: str | None = None) -> dict[str, str]:
        live = {t["id"] for t in self.board["tasks"] if not t["archived"]}
        refs = set()
        for i, op in enumerate(ops):
            if op["type"] == "create_task":
                refs.add(op["ref"])
            elif op["taskId"] not in live | refs:
                raise ApplyConflict(f"task {op['taskId']} no longer exists", i)
        violations = check_proposal(self.board, ops, self.policy, requested_by)
        if violations:
            raise PolicyRejected(violations)
        self.applied.append((proposal_id, ops))
        return {r: f"real-{r}" for r in refs}


@pytest.fixture
def sync() -> FakeSync:
    return FakeSync()
