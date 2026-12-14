"""Tools the agent can call. Read tools look at the fork; write tools edit
the fork only and are recorded as proposed ops. Nothing here can reach the
live board, Slack, GitHub or anything else: post_message only records a
proposed outside message, which is sent by the outbox after a person
approves."""

from __future__ import annotations

import json
from typing import Any

from .fork import BoardFork, OpError

_str = {"type": "string"}
_opt_int = {"type": "integer", "minimum": 0, "description": "0-based position in the column. Omit to append."}

TOOLS: list[dict[str, Any]] = [
    {
        "name": "view_board",
        "description": (
            "Show every column and its tasks (id, title, description, assignee), in board order, "
            "and the names of places you may propose a message to (message_targets)."
        ),
        "input_schema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "search_tasks",
        "description": "Find tasks whose title or description contains the text (case-insensitive).",
        "input_schema": {
            "type": "object",
            "properties": {"query": _str},
            "required": ["query"],
            "additionalProperties": False,
        },
    },
    {
        "name": "create_task",
        "description": "Propose a new task. Returns a temporary id (like new-1) usable by later tool calls.",
        "input_schema": {
            "type": "object",
            "properties": {
                "column_id": _str,
                "title": _str,
                "description": _str,
                "assignee": {"type": "string", "description": "Person's name. Omit for unassigned."},
                "index": _opt_int,
            },
            "required": ["column_id", "title"],
            "additionalProperties": False,
        },
    },
    {
        "name": "move_task",
        "description": "Propose moving a task to a column (and optionally a position).",
        "input_schema": {
            "type": "object",
            "properties": {"task_id": _str, "column_id": _str, "index": _opt_int},
            "required": ["task_id", "column_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "edit_task",
        "description": "Propose changing a task's title, description or assignee. Use an empty assignee to unassign.",
        "input_schema": {
            "type": "object",
            "properties": {"task_id": _str, "title": _str, "description": _str, "assignee": _str},
            "required": ["task_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "archive_task",
        "description": "Propose archiving a task (it can be restored later). Use sparingly.",
        "input_schema": {
            "type": "object",
            "properties": {"task_id": _str},
            "required": ["task_id"],
            "additionalProperties": False,
        },
    },
    {
        "name": "post_message",
        "description": (
            "Propose a short message to a team channel listed in view_board's message_targets, e.g. to tell "
            "people what changed. It is only sent after a person approves the proposal. At most 2 per proposal."
        ),
        "input_schema": {
            "type": "object",
            "properties": {"target": _str, "text": {"type": "string", "maxLength": 1000}},
            "required": ["target", "text"],
            "additionalProperties": False,
        },
    },
]

_TOOL_NAMES = {t["name"] for t in TOOLS}


class TooManyOps(RuntimeError):
    pass


def run_tool(fork: BoardFork, name: str, args: dict[str, Any], max_ops: int) -> str:
    """Execute one tool call on the fork. Raises OpError for bad input."""
    if name not in _TOOL_NAMES:
        raise OpError(f"Unknown tool {name!r}.")
    if name == "view_board":
        return json.dumps(fork.view())
    if name == "search_tasks":
        return json.dumps(fork.search(str(args.get("query", ""))))

    if len(fork.ops) >= max_ops:
        raise TooManyOps(f"A proposal may hold at most {max_ops} changes.")

    def s(key: str) -> str:
        val = args.get(key)
        if not isinstance(val, str) or not val:
            raise OpError(f"{key} is required and must be a string.")
        return val

    index = args.get("index")
    if index is not None and (not isinstance(index, int) or index < 0):
        raise OpError("index must be a non-negative integer.")

    if name == "create_task":
        ref = fork.create_task(
            s("column_id"),
            s("title"),
            description=str(args.get("description") or ""),
            assignee=args.get("assignee") or None,
            index=index,
        )
        return f"Proposed new task {ref}."
    if name == "move_task":
        fork.move_task(s("task_id"), s("column_id"), index)
        return "Proposed move."
    if name == "edit_task":
        fork.edit_task(
            s("task_id"),
            title=args.get("title"),
            description=args.get("description"),
            assignee=args.get("assignee"),
        )
        return "Proposed edit."
    if name == "post_message":
        fork.post_message(s("target"), s("text"))
        return "Proposed message (sent only after approval)."
    fork.archive_task(s("task_id"))
    return "Proposed archive."
