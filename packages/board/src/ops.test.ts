import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addTask,
  editTask,
  getTask,
  listColumns,
  listTasks,
  moveTask,
  seedBoard,
  setDescription,
  snapshot,
} from "./index.ts";

/** Two-way sync between docs, as a server round trip would do. */
function sync(a: Y.Doc, b: Y.Doc) {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
}

function pair() {
  const a = new Y.Doc();
  seedBoard(a);
  const b = new Y.Doc();
  sync(a, b);
  return { a, b };
}

describe("board ops", () => {
  it("seeds three ordered columns once", () => {
    const doc = new Y.Doc();
    seedBoard(doc);
    seedBoard(doc);
    expect(listColumns(doc).map((c) => c.title)).toEqual(["To do", "In progress", "Done"]);
  });

  it("adds, moves and reorders tasks", () => {
    const doc = new Y.Doc();
    seedBoard(doc);
    const [todo, doing] = listColumns(doc);
    const t1 = addTask(doc, { columnId: todo!.id, title: "one" });
    const t2 = addTask(doc, { columnId: todo!.id, title: "two" });
    moveTask(doc, t2, todo!.id, 0);
    expect(listTasks(doc, { columnId: todo!.id }).map((t) => t.title)).toEqual(["two", "one"]);
    moveTask(doc, t1, doing!.id, 0);
    expect(getTask(doc, t1)?.columnId).toBe(doing!.id);
  });

  it("converges when two offline peers edit the same task", () => {
    const { a, b } = pair();
    const col = listColumns(a)[0]!.id;
    const id = addTask(a, { columnId: col, title: "shared", description: "hello" });
    sync(a, b);

    // Both edit while "offline".
    editTask(a, id, { title: "renamed by A" });
    setDescription(a, id, "hello world");
    setDescription(b, id, "oh hello");
    moveTask(b, id, listColumns(b)[1]!.id, 0);

    sync(a, b);
    expect(snapshot(a)).toEqual(snapshot(b));
    const t = getTask(a, id)!;
    expect(t.title).toBe("renamed by A");
    expect(t.description).toBe("oh hello world");
    expect(t.columnId).toBe(listColumns(a)[1]!.id);
  });

  it("concurrent moves of the same task never duplicate it", () => {
    const { a, b } = pair();
    const [c1, c2, c3] = listColumns(a);
    const id = addTask(a, { columnId: c1!.id, title: "x" });
    sync(a, b);
    moveTask(a, id, c2!.id, 0);
    moveTask(b, id, c3!.id, 0);
    sync(a, b);
    expect(listTasks(a).filter((t) => t.id === id)).toHaveLength(1);
    expect(snapshot(a)).toEqual(snapshot(b));
  });

  it("tags transactions with the given origin", () => {
    const doc = new Y.Doc();
    seedBoard(doc);
    const origins: unknown[] = [];
    doc.on("afterTransaction", (tr) => origins.push(tr.origin));
    addTask(doc, { columnId: listColumns(doc)[0]!.id, title: "t" }, "agent:p1");
    expect(origins).toContain("agent:p1");
  });
});
