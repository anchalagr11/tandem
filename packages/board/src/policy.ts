import type { BoardOp } from "./proposal.ts";
import type { Column, Task } from "./schema.ts";

/**
 * Deterministic rule checker for agent proposals. It is plain code, not the
 * model, and it runs twice: in the agent service before a person ever sees
 * a proposal, and in the sync server right before the ops touch the live
 * board. The Python twin lives in services/agent/app/rules.py; both run the
 * shared cases in policy/cases.json.
 */

export interface AgentPolicy {
  allowedActions: string[];
  maxOpsPerProposal: number;
  maxArchivesPerProposal: number;
  /** Archives may not exceed this share of the board's live tasks... */
  maxArchiveShare: number;
  /**
   * ...once a proposal archives at least this many tasks. On a board of 4 or
   * fewer tasks a single archive is already over 25%, so without this floor
   * the agent could never archive anything on a small board.
   */
  archiveShareAppliesFrom: number;
  maxTitleLength: number;
  maxDescriptionLength: number;
  /** Outside actions (post_message) per proposal, and their length. */
  maxMessagesPerProposal: number;
  maxMessageLength: number;
  /** Assignees must already be assigned somewhere on the board, or be the requester. */
  assigneesMustBeKnown: boolean;
  maxSteps: number;
  maxTokensPerRun: number;
}

export type RuleId =
  | "action_not_allowed"
  | "too_many_ops"
  | "bulk_archive"
  | "invalid_field"
  | "unknown_assignee"
  | "unknown_target"
  | "too_many_messages";

export interface Violation {
  rule: RuleId;
  message: string;
  opIndex?: number;
}

interface BoardSnapshot {
  columns: Column[];
  tasks: Task[];
}

type LooseOp = BoardOp | { type: string; [k: string]: unknown };

export function checkProposal(
  board: BoardSnapshot,
  ops: LooseOp[],
  policy: AgentPolicy,
  requestedBy: string | null,
): Violation[] {
  const out: Violation[] = [];
  const add = (rule: RuleId, message: string, opIndex?: number) =>
    out.push(opIndex === undefined ? { rule, message } : { rule, message, opIndex });

  const live = board.tasks.filter((t) => !t.archived);
  const liveIds = new Set(live.map((t) => t.id));
  const columnIds = new Set(board.columns.map((c) => c.id));
  const known = new Set(live.map((t) => t.assignee).filter((a): a is string => Boolean(a)));
  if (requestedBy) known.add(requestedBy);

  if (ops.length > policy.maxOpsPerProposal) {
    add("too_many_ops", `${ops.length} changes; the limit is ${policy.maxOpsPerProposal}.`);
  }

  const refs = new Set<string>();
  const archived = new Set<string>();
  let messages = 0;
  const exists = (id: unknown) => typeof id === "string" && (liveIds.has(id) || refs.has(id));

  ops.forEach((raw, i) => {
    const op = raw as Record<string, unknown>;
    const type = String(op.type);
    if (!policy.allowedActions.includes(type)) {
      add("action_not_allowed", `"${type}" is not an allowed action.`, i);
      return;
    }
    const title = op.title;
    const description = op.description;
    if (title !== undefined) {
      if (typeof title !== "string" || !title.trim()) add("invalid_field", "Title must not be empty.", i);
      else if (title.length > policy.maxTitleLength)
        add("invalid_field", `Title is longer than ${policy.maxTitleLength} characters.`, i);
    }
    if (description !== undefined && description !== null) {
      if (typeof description !== "string" || description.length > policy.maxDescriptionLength)
        add("invalid_field", `Description is longer than ${policy.maxDescriptionLength} characters.`, i);
    }
    const assignee = op.assignee;
    if (policy.assigneesMustBeKnown && typeof assignee === "string" && assignee && !known.has(assignee)) {
      add("unknown_assignee", `"${assignee}" isn't on this board.`, i);
    }

    switch (type) {
      case "create_task": {
        if (!columnIds.has(op.columnId as string)) add("unknown_target", `No column ${String(op.columnId)}.`, i);
        const ref = op.ref as string;
        if (typeof ref !== "string" || refs.has(ref) || liveIds.has(ref)) {
          add("unknown_target", `Bad or duplicate ref ${String(ref)}.`, i);
        } else refs.add(ref);
        if (title === undefined) add("invalid_field", "Title must not be empty.", i);
        break;
      }
      case "move_task":
        if (!columnIds.has(op.columnId as string)) add("unknown_target", `No column ${String(op.columnId)}.`, i);
        if (!exists(op.taskId)) add("unknown_target", `No task ${String(op.taskId)}.`, i);
        break;
      case "edit_task":
        if (!exists(op.taskId)) add("unknown_target", `No task ${String(op.taskId)}.`, i);
        break;
      case "archive_task":
        if (!exists(op.taskId)) add("unknown_target", `No task ${String(op.taskId)}.`, i);
        else archived.add(op.taskId as string);
        break;
      case "post_message": {
        messages += 1;
        const text = op.text;
        if (typeof op.target !== "string" || !op.target) add("unknown_target", "An outside message needs a target.", i);
        if (typeof text !== "string" || !text.trim()) add("invalid_field", "Message text must not be empty.", i);
        else if (text.length > policy.maxMessageLength)
          add("invalid_field", `Message is longer than ${policy.maxMessageLength} characters.`, i);
        break;
      }
    }
  });

  if (messages > policy.maxMessagesPerProposal) {
    add("too_many_messages", `${messages} outside messages; the limit is ${policy.maxMessagesPerProposal}.`);
  }

  const share = live.length ? archived.size / live.length : 0;
  if (archived.size > policy.maxArchivesPerProposal || (archived.size >= policy.archiveShareAppliesFrom && share > policy.maxArchiveShare)) {
    add(
      "bulk_archive",
      `Archives ${archived.size} of ${live.length} tasks; at most ${policy.maxArchivesPerProposal} and ${Math.round(
        policy.maxArchiveShare * 100,
      )}% of the board per proposal.`,
    );
  }
  return out;
}
