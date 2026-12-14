import type * as Y from "yjs";
import { addTask, archiveTask, editTask, moveTask, setDescription } from "./ops.ts";
import { columnsOf, readTask, tasksOf } from "./schema.ts";
import { taskState, type Receipt } from "./receipt.ts";

/**
 * Semantic board operations. An agent proposal is a list of these, and they
 * are the source of truth for what gets applied: the agent never ships raw
 * Yjs updates to the live board.
 *
 * `create_task` carries a `ref` (e.g. "new-1") so later ops in the same
 * proposal can point at the task before it has a real id.
 */
export type BoardOp =
  | {
      type: "create_task";
      ref: string;
      columnId: string;
      title: string;
      description?: string;
      assignee?: string | null;
      index?: number;
    }
  | { type: "move_task"; taskId: string; columnId: string; index?: number }
  | {
      type: "edit_task";
      taskId: string;
      title?: string;
      description?: string;
      assignee?: string | null;
    }
  | { type: "archive_task"; taskId: string };

export class ProposalConflict extends Error {
  constructor(
    message: string,
    readonly opIndex: number,
  ) {
    super(message);
  }
}

/**
 * Check every op against the current board before touching it. Throws
 * ProposalConflict naming the first op that no longer makes sense, e.g. the
 * task was deleted or archived while the agent was working.
 */
export function validateOps(doc: Y.Doc, ops: BoardOp[]) {
  const refs = new Set<string>();
  const taskExists = (id: string) => {
    if (refs.has(id)) return true;
    const y = tasksOf(doc).get(id);
    return Boolean(y && !readTask(y).archived);
  };
  ops.forEach((op, i) => {
    switch (op.type) {
      case "create_task":
        if (!columnsOf(doc).has(op.columnId)) throw new ProposalConflict(`column ${op.columnId} no longer exists`, i);
        if (refs.has(op.ref) || tasksOf(doc).has(op.ref)) throw new ProposalConflict(`duplicate ref ${op.ref}`, i);
        refs.add(op.ref);
        break;
      case "move_task":
        if (!columnsOf(doc).has(op.columnId)) throw new ProposalConflict(`column ${op.columnId} no longer exists`, i);
        if (!taskExists(op.taskId)) throw new ProposalConflict(`task ${op.taskId} no longer exists`, i);
        break;
      case "edit_task":
      case "archive_task":
        if (!taskExists(op.taskId)) throw new ProposalConflict(`task ${op.taskId} no longer exists`, i);
        break;
      default:
        throw new ProposalConflict(`unknown op type ${(op as { type: string }).type}`, i);
    }
  });
}

/**
 * Apply a proposal's ops in a single Yjs transaction: all or nothing.
 * Returns the real ids given to created tasks (keyed by ref) and a receipt of
 * each touched task's state before and after, which undo works from.
 */
export function applyOps(
  doc: Y.Doc,
  ops: BoardOp[],
  origin?: unknown,
): { created: Record<string, string>; receipt: Receipt } {
  validateOps(doc, ops);
  const created: Record<string, string> = {};
  const touched = new Set<string>();
  for (const op of ops) if (op.type !== "create_task") touched.add(op.taskId);
  const before = new Map([...touched].filter((id) => tasksOf(doc).has(id)).map((id) => [id, taskState(doc, id)!]));
  const id = (taskId: string) => created[taskId] ?? taskId;
  doc.transact(() => {
    for (const op of ops) {
      switch (op.type) {
        case "create_task": {
          const newId = addTask(
            doc,
            { columnId: op.columnId, title: op.title, description: op.description, assignee: op.assignee ?? null },
            origin,
          );
          if (op.index !== undefined) moveTask(doc, newId, op.columnId, op.index, origin);
          created[op.ref] = newId;
          break;
        }
        case "move_task": {
          const count = [...tasksOf(doc).values()].filter(
            (y) => y.get("columnId") === op.columnId && !y.get("archived") && y.get("id") !== id(op.taskId),
          ).length;
          moveTask(doc, id(op.taskId), op.columnId, op.index ?? count, origin);
          break;
        }
        case "edit_task": {
          const patch: { title?: string; assignee?: string | null } = {};
          if (op.title !== undefined) patch.title = op.title;
          if (op.assignee !== undefined) patch.assignee = op.assignee;
          editTask(doc, id(op.taskId), patch, origin);
          if (op.description !== undefined) setDescription(doc, id(op.taskId), op.description, origin);
          break;
        }
        case "archive_task":
          archiveTask(doc, id(op.taskId), origin);
          break;
      }
    }
  }, origin);
  const ids = [...new Set([...before.keys(), ...Object.values(created), ...[...touched].map(id)])];
  const receipt: Receipt = ids
    .filter((tid) => tasksOf(doc).has(tid))
    .map((tid) => ({ taskId: tid, before: before.get(tid) ?? null, after: taskState(doc, tid)! }));
  return { created, receipt };
}
