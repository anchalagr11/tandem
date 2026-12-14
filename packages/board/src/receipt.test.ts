import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addTask,
  applyOps,
  applyUndo,
  editTask,
  getTask,
  listColumns,
  moveTask,
  planUndo,
  seedBoard,
  setDescription,
} from "./index.ts";

function board() {
  const doc = new Y.Doc();
  seedBoard(doc);
  const [todo, doing, done] = listColumns(doc).map((c) => c.id) as [string, string, string];
  const t1 = addTask(doc, { columnId: doing, title: "Launch plan", description: "draft" });
  const t2 = addTask(doc, { columnId: doing, title: "Settings", assignee: "Sam" });
  return { doc, todo, doing, done, t1, t2 };
}

function agentSplit(b: ReturnType<typeof board>) {
  return applyOps(b.doc, [
    { type: "edit_task", taskId: b.t1, title: "Launch plan (part 1)", assignee: "Priya" },
    { type: "create_task", ref: "new-1", columnId: b.doing, title: "Launch plan (part 2)" },
    { type: "move_task", taskId: b.t2, columnId: b.done },
  ]);
}

describe("receipts and undo", () => {
  it("records before and after for every touched task", () => {
    const b = board();
    const { created, receipt } = agentSplit(b);
    const byId = Object.fromEntries(receipt.map((e) => [e.taskId, e]));
    expect(byId[b.t1]!.before!.title).toBe("Launch plan");
    expect(byId[b.t1]!.after.title).toBe("Launch plan (part 1)");
    expect(byId[created["new-1"]!]!.before).toBeNull();
    expect(byId[b.t2]!.after.columnId).toBe(b.done);
  });

  it("undoes everything when nobody touched the agent's work", () => {
    const b = board();
    const { created, receipt } = agentSplit(b);
    expect(planUndo(b.doc, receipt).conflicts).toEqual([]);
    applyUndo(b.doc, receipt);
    expect(getTask(b.doc, b.t1)).toMatchObject({ title: "Launch plan", assignee: null, description: "draft" });
    expect(getTask(b.doc, created["new-1"]!)!.archived).toBe(true);
    expect(getTask(b.doc, b.t2)!.columnId).toBe(b.doing);
  });

  it("keeps a person's later edit and reports it as a conflict", () => {
    const b = board();
    const { receipt } = agentSplit(b);
    editTask(b.doc, b.t1, { title: "Launch plan v2 (renamed by Ana)" });
    const plan = planUndo(b.doc, receipt);
    expect(plan.conflicts).toEqual([
      expect.objectContaining({ taskId: b.t1, field: "title", agent: "Launch plan (part 1)", current: "Launch plan v2 (renamed by Ana)" }),
    ]);
    const { kept } = applyUndo(b.doc, receipt);
    expect(kept).toHaveLength(1);
    // Ana's rename stays; the agent's other change to the same task is undone.
    expect(getTask(b.doc, b.t1)).toMatchObject({ title: "Launch plan v2 (renamed by Ana)", assignee: null });
  });

  it("reverts a conflict only when a person chooses to", () => {
    const b = board();
    const { receipt } = agentSplit(b);
    moveTask(b.doc, b.t2, b.todo, 0); // Ben moved the task the agent had moved
    applyUndo(b.doc, receipt, { [`${b.t2}:position`]: "revert" });
    expect(getTask(b.doc, b.t2)!.columnId).toBe(b.doing);
  });

  it("does not archive a created task that a person has since edited", () => {
    const b = board();
    const { created, receipt } = agentSplit(b);
    setDescription(b.doc, created["new-1"]!, "Ana added notes here");
    const plan = planUndo(b.doc, receipt);
    expect(plan.conflicts.map((c) => c.field)).toEqual(["created"]);
    applyUndo(b.doc, receipt);
    expect(getTask(b.doc, created["new-1"]!)!.archived).toBe(false);
  });

  it("undo is one transaction", () => {
    const b = board();
    const { receipt } = agentSplit(b);
    let n = 0;
    b.doc.on("afterTransaction", () => n++);
    applyUndo(b.doc, receipt, {}, "undo:p1");
    expect(n).toBe(1);
  });
});
