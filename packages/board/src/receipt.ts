import * as Y from "yjs";
import { setDescription } from "./ops.ts";
import { tasksOf } from "./schema.ts";

/**
 * What an applied agent proposal actually did to each task, recorded by the
 * sync server at apply time. Undo works from this receipt: it only reverts a
 * field if it still holds the value the agent wrote, so later edits by people
 * are never silently overwritten.
 */

export interface TaskState {
  title: string;
  description: string;
  columnId: string;
  order: string;
  assignee: string | null;
  archived: boolean;
}

export interface ReceiptEntry {
  taskId: string;
  /** null when the agent created the task. */
  before: TaskState | null;
  after: TaskState;
}

export type Receipt = ReceiptEntry[];

/** Fields undo treats as one unit. A move is column + order together. */
export type UndoField = "title" | "description" | "assignee" | "archived" | "position" | "created";

export interface UndoStep {
  taskId: string;
  field: UndoField;
  /** What undo would restore. For "created" this means archiving the task. */
  restore: unknown;
}

export interface UndoConflict {
  taskId: string;
  field: UndoField;
  title: string;
  before: unknown;
  agent: unknown;
  current: unknown;
}

export interface UndoPlan {
  steps: UndoStep[];
  conflicts: UndoConflict[];
}

export function taskState(doc: Y.Doc, id: string): TaskState | null {
  const y = tasksOf(doc).get(id);
  if (!y) return null;
  const d = y.get("description");
  return {
    title: y.get("title") as string,
    description: d instanceof Y.Text ? d.toString() : "",
    columnId: y.get("columnId") as string,
    order: y.get("order") as string,
    assignee: (y.get("assignee") as string | null | undefined) ?? null,
    archived: Boolean(y.get("archived")),
  };
}

const pick = (s: TaskState, f: Exclude<UndoField, "created">) =>
  f === "position" ? { columnId: s.columnId, order: s.order } : s[f];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const FIELDS = ["title", "description", "assignee", "archived", "position"] as const;

/** Work out what undo can do cleanly and where people have changed the agent's work since. */
export function planUndo(doc: Y.Doc, receipt: Receipt): UndoPlan {
  const steps: UndoStep[] = [];
  const conflicts: UndoConflict[] = [];
  for (const entry of receipt) {
    const current = taskState(doc, entry.taskId);
    if (!current) continue;
    if (entry.before === null) {
      if (current.archived) continue; // already gone
      const untouched = FIELDS.every((f) => same(pick(current, f), pick(entry.after, f)));
      if (untouched) steps.push({ taskId: entry.taskId, field: "created", restore: true });
      else
        conflicts.push({
          taskId: entry.taskId,
          field: "created",
          title: current.title,
          before: null,
          agent: entry.after.title,
          current: current.title,
        });
      continue;
    }
    for (const f of FIELDS) {
      const before = pick(entry.before, f);
      const agent = pick(entry.after, f);
      if (same(before, agent)) continue; // the agent didn't change this field
      const now = pick(current, f);
      if (same(now, agent)) steps.push({ taskId: entry.taskId, field: f, restore: before });
      else if (!same(now, before))
        conflicts.push({ taskId: entry.taskId, field: f, title: current.title, before, agent, current: now });
    }
  }
  return { steps, conflicts };
}

export type UndoDecisions = Record<string, "revert" | "keep">;
export const decisionKey = (c: { taskId: string; field: UndoField }) => `${c.taskId}:${c.field}`;

/**
 * Undo an agent proposal in one transaction. Clean steps always run;
 * conflicts are kept as they are unless a person chose "revert" for them.
 */
export function applyUndo(
  doc: Y.Doc,
  receipt: Receipt,
  decisions: UndoDecisions = {},
  origin?: unknown,
): { reverted: UndoStep[]; kept: UndoConflict[] } {
  const plan = planUndo(doc, receipt);
  const reverted: UndoStep[] = [...plan.steps];
  const kept: UndoConflict[] = [];
  for (const c of plan.conflicts) {
    if (decisions[decisionKey(c)] === "revert") {
      reverted.push({ taskId: c.taskId, field: c.field, restore: c.field === "created" ? true : c.before });
    } else kept.push(c);
  }
  doc.transact(() => {
    for (const step of reverted) {
      const y = tasksOf(doc).get(step.taskId);
      if (!y) continue;
      switch (step.field) {
        case "created":
          y.set("archived", true);
          break;
        case "description":
          setDescription(doc, step.taskId, step.restore as string, origin);
          break;
        case "position": {
          const p = step.restore as { columnId: string; order: string };
          y.set("columnId", p.columnId);
          y.set("order", p.order);
          break;
        }
        default:
          y.set(step.field, step.restore);
      }
    }
  }, origin);
  return { reverted, kept };
}
