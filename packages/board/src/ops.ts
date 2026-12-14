import * as Y from "yjs";
import { generateKeyBetween } from "fractional-indexing";
import {
  type Column,
  type Task,
  columnsOf,
  readColumn,
  readTask,
  tasksOf,
} from "./schema.ts";

/**
 * Typed helpers for every board mutation. The UI, tests and (later) the
 * server-side proposal applier all go through these, so there is exactly one
 * definition of what "move a task" means.
 *
 * `origin` is passed to the Yjs transaction so changes can be attributed,
 * e.g. "user:<id>" or "agent:<proposalId>".
 */

export const newId = () =>
  globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);

const sortByOrder = <T extends { order: string; id: string }>(a: T, b: T) =>
  a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : 1;

export function listColumns(doc: Y.Doc): Column[] {
  return [...columnsOf(doc).values()].map(readColumn).sort(sortByOrder);
}

export function listTasks(
  doc: Y.Doc,
  opts: { columnId?: string; includeArchived?: boolean } = {},
): Task[] {
  return [...tasksOf(doc).values()]
    .map(readTask)
    .filter((t) => opts.includeArchived || !t.archived)
    .filter((t) => !opts.columnId || t.columnId === opts.columnId)
    .sort(sortByOrder);
}

export function getTask(doc: Y.Doc, id: string): Task | null {
  const y = tasksOf(doc).get(id);
  return y ? readTask(y) : null;
}

/** Order key that places an item at `index` within `siblings` (already sorted). */
function orderAt(siblings: { order: string }[], index: number): string {
  const i = Math.max(0, Math.min(index, siblings.length));
  const before = siblings[i - 1]?.order ?? null;
  const after = siblings[i]?.order ?? null;
  // Concurrent inserts can produce equal keys; ties are broken by id when
  // sorting, so a duplicate key is harmless. Guard against before >= after.
  if (before !== null && after !== null && before >= after) {
    return generateKeyBetween(before, null);
  }
  return generateKeyBetween(before, after);
}

export function addColumn(
  doc: Y.Doc,
  title: string,
  origin?: unknown,
): string {
  const id = newId();
  doc.transact(() => {
    const cols = listColumns(doc);
    const y = new Y.Map<unknown>();
    y.set("id", id);
    y.set("title", title);
    y.set("order", orderAt(cols, cols.length));
    columnsOf(doc).set(id, y);
  }, origin);
  return id;
}

export function renameColumn(
  doc: Y.Doc,
  id: string,
  title: string,
  origin?: unknown,
) {
  doc.transact(() => columnsOf(doc).get(id)?.set("title", title), origin);
}

export function addTask(
  doc: Y.Doc,
  input: { columnId: string; title: string; description?: string; assignee?: string | null },
  origin?: unknown,
): string {
  const id = newId();
  doc.transact(() => {
    const siblings = listTasks(doc, { columnId: input.columnId });
    const y = new Y.Map<unknown>();
    y.set("id", id);
    y.set("title", input.title);
    y.set("description", new Y.Text(input.description ?? ""));
    y.set("columnId", input.columnId);
    y.set("order", orderAt(siblings, siblings.length));
    y.set("assignee", input.assignee ?? null);
    y.set("archived", false);
    tasksOf(doc).set(id, y);
  }, origin);
  return id;
}

export function moveTask(
  doc: Y.Doc,
  id: string,
  columnId: string,
  index: number,
  origin?: unknown,
) {
  doc.transact(() => {
    const y = tasksOf(doc).get(id);
    if (!y) return;
    const siblings = listTasks(doc, { columnId }).filter((t) => t.id !== id);
    y.set("columnId", columnId);
    y.set("order", orderAt(siblings, index));
  }, origin);
}

export function editTask(
  doc: Y.Doc,
  id: string,
  patch: Partial<Pick<Task, "title" | "assignee" | "archived">>,
  origin?: unknown,
) {
  doc.transact(() => {
    const y = tasksOf(doc).get(id);
    if (!y) return;
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) y.set(k, v);
    }
  }, origin);
}

/** Replace a task description with minimal Y.Text edits (common prefix/suffix diff). */
export function setDescription(
  doc: Y.Doc,
  id: string,
  next: string,
  origin?: unknown,
) {
  doc.transact(() => {
    const text = tasksOf(doc).get(id)?.get("description");
    if (!(text instanceof Y.Text)) return;
    const prev = text.toString();
    if (prev === next) return;
    let start = 0;
    while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
    let endPrev = prev.length;
    let endNext = next.length;
    while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
      endPrev--;
      endNext--;
    }
    if (endPrev > start) text.delete(start, endPrev - start);
    if (endNext > start) text.insert(start, next.slice(start, endNext));
  }, origin);
}

export function archiveTask(doc: Y.Doc, id: string, origin?: unknown) {
  editTask(doc, id, { archived: true }, origin);
}

/** Seed an empty board with default columns. Idempotent per document. */
export function seedBoard(doc: Y.Doc, origin?: unknown) {
  if (columnsOf(doc).size > 0) return;
  doc.transact(() => {
    for (const title of ["To do", "In progress", "Done"]) addColumn(doc, title, origin);
  }, origin);
}

/** Plain JSON snapshot of the whole board, handy for previews and tests. */
export function snapshot(doc: Y.Doc) {
  return { columns: listColumns(doc), tasks: listTasks(doc, { includeArchived: true }) };
}
