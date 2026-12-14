import * as Y from "yjs";

/**
 * Board document layout (one Y.Doc per board):
 *
 *   doc.getMap("columns")  columnId -> Y.Map { id, title, order }
 *   doc.getMap("tasks")    taskId   -> Y.Map { id, title, description: Y.Text,
 *                                             columnId, order, assignee, archived }
 *
 * Ordering uses fractional-index strings rather than a Y.Array, because Yjs has
 * no native move and concurrent array moves produce duplicates.
 */

export interface Column {
  id: string;
  title: string;
  order: string;
}

export interface Task {
  id: string;
  title: string;
  description: string;
  columnId: string;
  order: string;
  assignee: string | null;
  archived: boolean;
}

export type YColumn = Y.Map<unknown>;
export type YTask = Y.Map<unknown>;

export const columnsOf = (doc: Y.Doc) => doc.getMap<YColumn>("columns");
export const tasksOf = (doc: Y.Doc) => doc.getMap<YTask>("tasks");

export function readColumn(y: YColumn): Column {
  return {
    id: y.get("id") as string,
    title: y.get("title") as string,
    order: y.get("order") as string,
  };
}

export function readTask(y: YTask): Task {
  const description = y.get("description");
  return {
    id: y.get("id") as string,
    title: y.get("title") as string,
    description: description instanceof Y.Text ? description.toString() : "",
    columnId: y.get("columnId") as string,
    order: y.get("order") as string,
    assignee: (y.get("assignee") as string | null | undefined) ?? null,
    archived: Boolean(y.get("archived")),
  };
}
