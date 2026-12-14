from __future__ import annotations

import copy
from typing import Any

import pytest

from app.fork import fingerprint
from app.rules import Policy, check_proposal
from app.sync_client import ApplyConflict, PolicyRejected, StaleBoard, UndoRefused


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


def _state(t: dict[str, Any]) -> dict[str, Any]:
    return {k: t[k] for k in ("title", "description", "columnId", "order", "assignee", "archived")}


class FakeSync:
    """Stands in for the sync server: holds one board, checks staleness and
    rules like the real one, applies ops, keeps receipts, and undoes."""

    def __init__(self) -> None:
        self.board = make_board()
        self.applied: list[tuple[str, list[dict[str, Any]]]] = []
        self.receipts: dict[str, dict[str, Any]] = {}
        self.undone: set[str] = set()
        self.policy = Policy.load()
        self.fail_next = 0  # raise a network-style error on the next N applies (after applying if land=True)
        self.fail_after_applying = False

    def snapshot(self, board: str) -> dict[str, Any]:
        return copy.deepcopy(self.board)

    def task(self, tid: str) -> dict[str, Any] | None:
        return next((t for t in self.board["tasks"] if t["id"] == tid), None)

    def fingerprints(self, board: str, ids: list[str]) -> dict[str, str | None]:
        return {i: (fingerprint(t) if (t := self.task(i)) else None) for i in ids}

    def apply(
        self, board: str, proposal_id: str, ops: list[dict[str, Any]], requested_by: str | None = None,
        expected_fingerprints: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        if self.fail_next and not self.fail_after_applying:
            self.fail_next -= 1
            raise ConnectionError("sync server unreachable")
        if proposal_id in self.receipts:
            return {**self.receipts[proposal_id], "alreadyApplied": True}
        assert all(op["type"] != "post_message" for op in ops), "outside actions must not reach the board"
        changed = [i for i, fp in (expected_fingerprints or {}).items()
                   if (t := self.task(i)) is None or fingerprint(t) != fp]
        if changed:
            raise StaleBoard(changed)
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
        created = {r: f"real-{r}" for r in refs}
        ids = lambda x: created.get(x, x)  # noqa: E731
        before = {ids(op["taskId"]): _state(self.task(op["taskId"])) for op in ops
                  if op["type"] != "create_task" and self.task(op["taskId"])}
        for op in ops:
            if op["type"] == "create_task":
                self.board["tasks"].append({
                    "id": created[op["ref"]], "title": op["title"], "description": op.get("description") or "",
                    "columnId": op["columnId"], "order": "z", "assignee": op.get("assignee"), "archived": False,
                })
                continue
            t = self.task(ids(op["taskId"]))
            if op["type"] == "edit_task":
                t.update({k: op[k] for k in ("title", "description", "assignee") if k in op})
            elif op["type"] == "move_task":
                t["columnId"] = op["columnId"]
            elif op["type"] == "archive_task":
                t["archived"] = True
        touched = list(dict.fromkeys([*before, *created.values()]))
        receipt = [{"taskId": i, "before": before.get(i), "after": _state(self.task(i))} for i in touched]
        self.applied.append((proposal_id, ops))
        self.receipts[proposal_id] = {"created": created, "receipt": receipt}
        if self.fail_next:
            self.fail_next -= 1
            raise ConnectionError("connection reset after the board changed")
        return {"created": created, "receipt": receipt, "alreadyApplied": False}

    def _plan(self, receipt: list[dict[str, Any]]) -> dict[str, Any]:
        steps, conflicts = [], []
        for e in receipt:
            now = self.task(e["taskId"])
            if e["before"] is None:
                if _state(now) == e["after"]:
                    steps.append({"taskId": e["taskId"], "field": "created", "restore": True})
                else:
                    conflicts.append({"taskId": e["taskId"], "field": "created", "title": now["title"],
                                      "before": None, "agent": e["after"]["title"], "current": now["title"]})
                continue
            for f in ("title", "description", "assignee", "archived", "columnId"):
                b, a, c = e["before"][f], e["after"][f], now[f]
                field = "position" if f == "columnId" else f
                if b == a:
                    continue
                if c == a:
                    steps.append({"taskId": e["taskId"], "field": field, "restore": b})
                elif c != b:
                    conflicts.append({"taskId": e["taskId"], "field": field, "title": now["title"],
                                      "before": b, "agent": a, "current": c})
        return {"steps": steps, "conflicts": conflicts}

    def undo(self, board: str, proposal_id: str, decisions: dict[str, str] | None = None,
             dry_run: bool = False) -> dict[str, Any]:
        if proposal_id not in self.receipts:
            raise UndoRefused("never applied", 404)
        if proposal_id in self.undone:
            raise UndoRefused("already undone", 409)
        plan = self._plan(self.receipts[proposal_id]["receipt"])
        if dry_run:
            return plan
        reverted = list(plan["steps"])
        kept = []
        for c in plan["conflicts"]:
            (reverted if (decisions or {}).get(f"{c['taskId']}:{c['field']}") == "revert" else kept).append(
                {**c, "restore": c["before"]})
        for step in reverted:
            t = self.task(step["taskId"])
            if step["field"] == "created":
                t["archived"] = True
            elif step["field"] == "position":
                t["columnId"] = step["restore"]
            else:
                t[step["field"]] = step["restore"]
        self.undone.add(proposal_id)
        return {"reverted": reverted, "kept": kept}


@pytest.fixture
def sync() -> FakeSync:
    return FakeSync()
