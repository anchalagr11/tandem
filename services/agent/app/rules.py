"""Deterministic rule checker for agent proposals.

Plain code, not the model. Twin of packages/board/src/policy.ts: both run
the shared cases in policy/cases.json so they can't drift apart. The sync
server runs its copy again right before applying, so this is the first of
two independent checks.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_POLICY_PATH = Path(__file__).resolve().parents[3] / "policy" / "agent-policy.json"


@dataclass(frozen=True)
class Policy:
    allowed_actions: tuple[str, ...]
    max_ops_per_proposal: int
    max_archives_per_proposal: int
    max_archive_share: float
    # The share rule applies once a proposal archives this many tasks. On a board
    # of 4 or fewer tasks one archive is already over 25%, so without this floor
    # the agent could never archive anything on a small board.
    archive_share_applies_from: int
    max_title_length: int
    max_description_length: int
    max_messages_per_proposal: int
    max_message_length: int
    assignees_must_be_known: bool
    max_steps: int
    max_tokens_per_run: int

    @classmethod
    def load(cls, path: str | Path | None = None) -> "Policy":
        path = path or os.environ.get("AGENT_POLICY_PATH") or DEFAULT_POLICY_PATH
        raw = json.loads(Path(path).read_text())
        return cls(
            allowed_actions=tuple(raw["allowedActions"]),
            max_ops_per_proposal=raw["maxOpsPerProposal"],
            max_archives_per_proposal=raw["maxArchivesPerProposal"],
            max_archive_share=raw["maxArchiveShare"],
            archive_share_applies_from=raw["archiveShareAppliesFrom"],
            max_title_length=raw["maxTitleLength"],
            max_description_length=raw["maxDescriptionLength"],
            max_messages_per_proposal=raw["maxMessagesPerProposal"],
            max_message_length=raw["maxMessageLength"],
            assignees_must_be_known=raw["assigneesMustBeKnown"],
            max_steps=raw["maxSteps"],
            max_tokens_per_run=raw["maxTokensPerRun"],
        )


def check_proposal(
    board: dict[str, Any], ops: list[dict[str, Any]], policy: Policy, requested_by: str | None
) -> list[dict[str, Any]]:
    """Return a list of violations ({rule, message, opIndex?}); empty means allowed."""
    out: list[dict[str, Any]] = []

    def add(rule: str, message: str, op_index: int | None = None) -> None:
        v: dict[str, Any] = {"rule": rule, "message": message}
        if op_index is not None:
            v["opIndex"] = op_index
        out.append(v)

    live = [t for t in board["tasks"] if not t["archived"]]
    live_ids = {t["id"] for t in live}
    column_ids = {c["id"] for c in board["columns"]}
    known = {t["assignee"] for t in live if t["assignee"]}
    if requested_by:
        known.add(requested_by)

    if len(ops) > policy.max_ops_per_proposal:
        add("too_many_ops", f"{len(ops)} changes; the limit is {policy.max_ops_per_proposal}.")

    refs: set[str] = set()
    archived: set[str] = set()
    messages = 0

    def exists(task_id: Any) -> bool:
        return isinstance(task_id, str) and (task_id in live_ids or task_id in refs)

    for i, op in enumerate(ops):
        kind = str(op.get("type"))
        if kind not in policy.allowed_actions:
            add("action_not_allowed", f'"{kind}" is not an allowed action.', i)
            continue
        title = op.get("title")
        if "title" in op:
            if not isinstance(title, str) or not title.strip():
                add("invalid_field", "Title must not be empty.", i)
            elif len(title) > policy.max_title_length:
                add("invalid_field", f"Title is longer than {policy.max_title_length} characters.", i)
        description = op.get("description")
        if description is not None and (
            not isinstance(description, str) or len(description) > policy.max_description_length
        ):
            add("invalid_field", f"Description is longer than {policy.max_description_length} characters.", i)
        assignee = op.get("assignee")
        if policy.assignees_must_be_known and isinstance(assignee, str) and assignee and assignee not in known:
            add("unknown_assignee", f'"{assignee}" isn\'t on this board.', i)

        if kind == "create_task":
            if op.get("columnId") not in column_ids:
                add("unknown_target", f"No column {op.get('columnId')}.", i)
            ref = op.get("ref")
            if not isinstance(ref, str) or ref in refs or ref in live_ids:
                add("unknown_target", f"Bad or duplicate ref {ref}.", i)
            else:
                refs.add(ref)
            if "title" not in op:
                add("invalid_field", "Title must not be empty.", i)
        elif kind == "move_task":
            if op.get("columnId") not in column_ids:
                add("unknown_target", f"No column {op.get('columnId')}.", i)
            if not exists(op.get("taskId")):
                add("unknown_target", f"No task {op.get('taskId')}.", i)
        elif kind == "edit_task":
            if not exists(op.get("taskId")):
                add("unknown_target", f"No task {op.get('taskId')}.", i)
        elif kind == "archive_task":
            if not exists(op.get("taskId")):
                add("unknown_target", f"No task {op.get('taskId')}.", i)
            else:
                archived.add(op["taskId"])
        elif kind == "post_message":
            messages += 1
            text = op.get("text")
            if not isinstance(op.get("target"), str) or not op.get("target"):
                add("unknown_target", "An outside message needs a target.", i)
            if not isinstance(text, str) or not text.strip():
                add("invalid_field", "Message text must not be empty.", i)
            elif len(text) > policy.max_message_length:
                add("invalid_field", f"Message is longer than {policy.max_message_length} characters.", i)

    if messages > policy.max_messages_per_proposal:
        add("too_many_messages", f"{messages} outside messages; the limit is {policy.max_messages_per_proposal}.")

    share = len(archived) / len(live) if live else 0
    if len(archived) > policy.max_archives_per_proposal or (
        len(archived) >= policy.archive_share_applies_from and share > policy.max_archive_share
    ):
        add(
            "bulk_archive",
            f"Archives {len(archived)} of {len(live)} tasks; at most {policy.max_archives_per_proposal} "
            f"and {round(policy.max_archive_share * 100)}% of the board per proposal.",
        )
    return out
