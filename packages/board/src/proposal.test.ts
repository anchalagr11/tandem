import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addTask, applyOps, archiveTask, getTask, listColumns, listTasks, ProposalConflict, seedBoard } from "./index.ts";

function board() {
  const doc = new Y.Doc();
  seedBoard(doc);
  const [todo, doing, done] = listColumns(doc).map((c) => c.id) as [string, string, string];
  const big = addTask(doc, { columnId: doing, title: "Big task", description: "lots" });
  return { doc, todo, doing, done, big };
}

describe("applyOps", () => {
  it("applies create, move, edit and archive in one transaction", () => {
    const { doc, todo, doing, done, big } = board();
    let transactions = 0;
    doc.on("afterTransaction", () => transactions++);
    const { created } = applyOps(
      doc,
      [
        { type: "create_task", ref: "new-1", columnId: todo, title: "Part 1", assignee: "Sam" },
        { type: "create_task", ref: "new-2", columnId: todo, title: "Part 2", index: 0 },
        { type: "move_task", taskId: "new-1", columnId: doing, index: 0 },
        { type: "edit_task", taskId: big, title: "Big task (split)", description: "see parts" },
        { type: "archive_task", taskId: big },
      ],
      "agent:p1",
    );
    expect(transactions).toBe(1);
    expect(getTask(doc, created["new-1"]!)).toMatchObject({ title: "Part 1", columnId: doing, assignee: "Sam" });
    expect(listTasks(doc, { columnId: todo }).map((t) => t.title)).toEqual(["Part 2"]);
    expect(getTask(doc, big)).toMatchObject({ title: "Big task (split)", description: "see parts", archived: true });
    expect(listTasks(doc, { columnId: done })).toHaveLength(0);
  });

  it("rejects the whole proposal if a task it touches is gone", () => {
    const { doc, todo, big } = board();
    archiveTask(doc, big);
    const before = Y.encodeStateAsUpdate(doc);
    expect(() =>
      applyOps(doc, [
        { type: "create_task", ref: "new-1", columnId: todo, title: "fine" },
        { type: "edit_task", taskId: big, title: "too late" },
      ]),
    ).toThrow(ProposalConflict);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  });

  it("rejects unknown columns", () => {
    const { doc } = board();
    expect(() => applyOps(doc, [{ type: "create_task", ref: "r", columnId: "nope", title: "x" }])).toThrow(
      /column nope/,
    );
  });
});
