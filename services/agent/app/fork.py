"""The agent's private copy of a board.

The agent never touches the live board. It gets a JSON snapshot from the sync
server, edits this fork through tools, and every edit is recorded as a
semantic op (the same shapes as `BoardOp` in packages/board). The recorded
ops plus a before/after preview become the proposal a person reviews.
"""

from __future__ import annotations

import copy
import hashlib
import json
from typing import Any

Task = dict[str, Any]
Board = dict[str, Any]

EDITABLE_FIELDS = ("title", "description", "assignee")


def fingerprint(task: Task) -> str:
    """Stable hash of a task's user-visible fields, for staleness checks later."""
    fields = {k: task.get(k) for k in ("title", "description", "columnId", "assignee", "archived")}
    return hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()[:16]


class OpError(ValueError):
    """An op the agent asked for doesn't make sense on its fork."""


class BoardFork:
    def __init__(self, snapshot: Board):
        self.base: Board = copy.deepcopy(snapshot)
        self.columns: list[dict[str, Any]] = copy.deepcopy(snapshot["columns"])
        self.tasks: dict[str, Task] = {t["id"]: copy.deepcopy(t) for t in snapshot["tasks"]}
        # Per-column task order. The fork tracks positions as list order; the
        # live board turns indexes back into fractional keys on apply.
        self.order: dict[str, list[str]] = {c["id"]: [] for c in self.columns}
        for t in sorted(snapshot["tasks"], key=lambda t: (t["order"], t["id"])):
            if not t["archived"] and t["columnId"] in self.order:
                self.order[t["columnId"]].append(t["id"])
        self.ops: list[dict[str, Any]] = []
        self._refs = 0

    # ---- reads -------------------------------------------------------------

    def column_title(self, column_id: str) -> str:
        return next((c["title"] for c in self.columns if c["id"] == column_id), column_id)

    def view(self) -> dict[str, Any]:
        """What the agent sees: columns in order, with their live tasks."""
        return {
            "columns": [
                {
                    "id": c["id"],
                    "title": c["title"],
                    "tasks": [self._public(self.tasks[tid]) for tid in self.order[c["id"]]],
                }
                for c in self.columns
            ]
        }

    def get(self, task_id: str) -> Task:
        task = self.tasks.get(task_id)
        if task is None or task["archived"]:
            raise OpError(f"No task with id {task_id!r}.")
        return task

    def search(self, query: str) -> list[dict[str, Any]]:
        q = query.lower()
        return [
            self._public(t)
            for t in self.tasks.values()
            if not t["archived"] and (q in t["title"].lower() or q in t["description"].lower())
        ]

    @staticmethod
    def _public(t: Task) -> dict[str, Any]:
        return {k: t[k] for k in ("id", "title", "description", "assignee", "columnId")}

    # ---- writes (recorded as ops) -----------------------------------------

    def _column(self, column_id: str) -> None:
        if column_id not in self.order:
            raise OpError(f"No column with id {column_id!r}.")

    @staticmethod
    def _clamp(index: int | None, length: int) -> int:
        return length if index is None else max(0, min(index, length))

    def create_task(
        self,
        column_id: str,
        title: str,
        description: str = "",
        assignee: str | None = None,
        index: int | None = None,
    ) -> str:
        self._column(column_id)
        if not title.strip():
            raise OpError("Title must not be empty.")
        self._refs += 1
        ref = f"new-{self._refs}"
        self.tasks[ref] = {
            "id": ref,
            "title": title,
            "description": description,
            "columnId": column_id,
            "order": "",
            "assignee": assignee,
            "archived": False,
        }
        pos = self._clamp(index, len(self.order[column_id]))
        self.order[column_id].insert(pos, ref)
        op: dict[str, Any] = {
            "type": "create_task",
            "ref": ref,
            "columnId": column_id,
            "title": title,
            "description": description,
            "assignee": assignee,
        }
        if index is not None:
            op["index"] = pos
        self.ops.append(op)
        return ref

    def move_task(self, task_id: str, column_id: str, index: int | None = None) -> None:
        task = self.get(task_id)
        self._column(column_id)
        self.order[task["columnId"]].remove(task_id)
        pos = self._clamp(index, len(self.order[column_id]))
        self.order[column_id].insert(pos, task_id)
        task["columnId"] = column_id
        op: dict[str, Any] = {"type": "move_task", "taskId": task_id, "columnId": column_id}
        if index is not None:
            op["index"] = pos
        self.ops.append(op)

    def edit_task(self, task_id: str, **changes: Any) -> None:
        task = self.get(task_id)
        patch = {k: v for k, v in changes.items() if k in EDITABLE_FIELDS and v is not None}
        if "assignee" in changes and changes["assignee"] == "":
            patch["assignee"] = None
        if not patch:
            raise OpError("Nothing to change: give title, description or assignee.")
        task.update(patch)
        self.ops.append({"type": "edit_task", "taskId": task_id, **patch})

    def archive_task(self, task_id: str) -> None:
        task = self.get(task_id)
        task["archived"] = True
        self.order[task["columnId"]].remove(task_id)
        self.ops.append({"type": "archive_task", "taskId": task_id})

    # ---- proposal pieces --------------------------------------------------

    def touched_ids(self) -> list[str]:
        seen: list[str] = []
        for op in self.ops:
            tid = op.get("taskId") or op.get("ref")
            if tid not in seen:
                seen.append(tid)
        return seen

    def base_fingerprints(self) -> dict[str, str]:
        """Fingerprints of the existing tasks this proposal touches, as they were."""
        base = {t["id"]: t for t in self.base["tasks"]}
        return {tid: fingerprint(base[tid]) for tid in self.touched_ids() if tid in base}

    def preview(self) -> list[dict[str, Any]]:
        """One entry per touched task: its state before and after the proposal."""
        base = {t["id"]: t for t in self.base["tasks"]}
        base_fork = BoardFork(self.base)  # for "before" positions
        moved = {op["taskId"] for op in self.ops if op["type"] == "move_task"}
        out = []
        for tid in self.touched_ids():
            before = base.get(tid)
            after = self.tasks[tid]
            if before is None:
                kind = "created"
            elif after["archived"]:
                kind = "archived"
            elif after["columnId"] != before["columnId"] or tid in moved:
                kind = "moved"
            else:
                kind = "edited"
            out.append(
                {
                    "taskId": tid,
                    "kind": kind,
                    "before": base_fork._preview_task(before) if before else None,
                    "after": None if after["archived"] else self._preview_task(after),
                }
            )
        return out

    def _preview_task(self, t: Task) -> dict[str, Any]:
        col = self.order.get(t["columnId"], [])
        return {
            "title": t["title"],
            "description": t["description"],
            "assignee": t["assignee"],
            "column": self.column_title(t["columnId"]),
            # 1-based position in its column, so reorders show up in the diff.
            "position": col.index(t["id"]) + 1 if t["id"] in col else None,
        }
