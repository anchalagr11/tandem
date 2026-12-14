import * as Y from "yjs";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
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

/**
 * Order key that places an item at `index` within `siblings` (sorted, each
 * backed by its Y.Map).
 *
 * Concurrent inserts into the same gap generate identical keys, and no key
 * fits strictly between two equal keys. When the target slot sits inside such
 * a tie, the tied run is re-keyed first (in the caller's transaction) so the
 * new key lands exactly at `index`.
 */
function orderAt(siblings: { order: string; y: Y.Map<unknown> }[], index: number): string {
  const i = Math.max(0, Math.min(index, siblings.length));
  const before = siblings[i - 1]?.order ?? null;
  const after = siblings[i]?.order ?? null;
  if (before === null || after === null || before < after) {
    return generateKeyBetween(before, after);
  }

  // Find the run of siblings sharing the tied key around the slot.
  const tied = before;
  let lo = i - 1;
  while (lo > 0 && siblings[lo - 1]!.order === tied) lo--;
  let hi = i;
  while (hi < siblings.length && siblings[hi]!.order === tied) hi++;

  const keys = generateNKeysBetween(
    siblings[lo - 1]?.order ?? null,
    siblings[hi]?.order ?? null,
    hi - lo,
  );
  for (let k = lo; k < hi; k++) {
    const s = siblings[k]!;
    s.order = keys[k - lo]!;
    s.y.set("order", s.order);
  }
  return generateKeyBetween(siblings[i - 1]!.order, siblings[i]!.order);
}

/** Sorted siblings with their Y.Maps, for ordering math. */
function orderedEntries(ys: Iterable<Y.Map<unknown>>) {
  return [...ys]
    .map((y) => ({ id: y.get("id") as string, order: y.get("order") as string, y }))
    .sort(sortByOrder);
}

function taskSiblings(doc: Y.Doc, columnId: string, excludeId?: string) {
  return orderedEntries(
    [...tasksOf(doc).values()].filter(
      (y) => y.get("columnId") === columnId && !y.get("archived") && y.get("id") !== excludeId,
    ),
  );
}

export function addColumn(
  doc: Y.Doc,
  title: string,
  origin?: unknown,
): string {
  const id = newId();
  doc.transact(() => {
    const cols = orderedEntries(columnsOf(doc).values());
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
    const siblings = taskSiblings(doc, input.columnId);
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
    const siblings = taskSiblings(doc, columnId, id);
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

export const STARTER_TASKS: { column: number; title: string; description: string; assignee?: string }[] = [
  { column: 0, title: "Write the onboarding guide", description: "Cover setup, first board, and inviting people." },
  { column: 0, title: "Plan the Q1 launch", description: "A big task: needs splitting into smaller ones." },
  { column: 1, title: "Redesign the settings page", description: "Another big task worth splitting.", assignee: "Sam" },
  { column: 1, title: "Fix login timeout bug", description: "", assignee: "Priya" },
  { column: 2, title: "Set up the project board", description: "" },
];

/**
 * Seed an empty board with default columns, and optionally a few starter
 * tasks so a fresh demo board isn't blank. Idempotent per document.
 */
export function seedBoard(
  doc: Y.Doc,
  origin?: unknown,
  opts: { starterTasks?: boolean } = {},
) {
  if (columnsOf(doc).size > 0) return;
  doc.transact(() => {
    const ids = ["To do", "In progress", "Done"].map((title) => addColumn(doc, title, origin));
    if (!opts.starterTasks) return;
    for (const t of STARTER_TASKS) {
      addTask(
        doc,
        { columnId: ids[t.column]!, title: t.title, description: t.description, assignee: t.assignee ?? null },
        origin,
      );
    }
  }, origin);
}

/** Plain JSON snapshot of the whole board, handy for previews and tests. */
export function snapshot(doc: Y.Doc) {
  return { columns: listColumns(doc), tasks: listTasks(doc, { includeArchived: true }) };
}
