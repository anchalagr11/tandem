/**
 * Break-it tests for the sync server (see docs/safety.md). Each one is an
 * attack a browser or a stranger on the network could try.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { addTask, listColumns, listTasks, type BoardOp } from "@tandem/board";
import { fingerprint } from "@tandem/board/src/fingerprint.ts";
import type { Server } from "@hocuspocus/server";
import { createSyncServer } from "./server.ts";

let server: Server;
let base: string;
let ws: string;
const SECRET = "dev-internal-secret";

beforeAll(async () => {
  server = await createSyncServer({ port: 0, starterTasks: false, quiet: true });
  await server.listen();
  const { port } = server.address;
  base = `http://127.0.0.1:${port}`;
  ws = `ws://127.0.0.1:${port}`;
});
afterAll(async () => {
  await server.destroy();
});

const post = (path: string, body: unknown, secret: string | null = SECRET) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret === null ? {} : { "x-tandem-secret": secret }) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

function browser(board: string): Promise<{ doc: Y.Doc; provider: HocuspocusProvider }> {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({ url: ws, name: board, document: doc });
  return new Promise((resolve) => provider.on("synced", () => resolve({ doc, provider })));
}

const until = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
};

it("refuses the internal API without the right secret", async () => {
  expect((await post("/internal/snapshot", { board: "b" }, null)).status).toBe(401);
  expect((await post("/internal/snapshot", { board: "b" }, "guess")).status).toBe(401);
  expect((await post("/internal/snapshot", { board: "b" }, SECRET + "x")).status).toBe(401);
  expect((await post("/internal/snapshot", { board: "b" })).status).toBe(200);
});

it("refuses oversized requests instead of buffering them", async () => {
  const huge = JSON.stringify({ board: "b", proposalId: "p", ops: [], pad: "x".repeat(2 * 1024 * 1024) });
  const res = await post("/internal/apply", huge).catch(() => null);
  // Either a 413 or the connection is cut while we are still sending.
  if (res) expect(res.status).toBe(413);
});

it("won't let a browser open a board's private agent document", async () => {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({ url: ws, name: "secret-board::agent", document: doc });
  let synced = false;
  provider.on("synced", () => (synced = true));
  await new Promise((r) => setTimeout(r, 500));
  expect(synced).toBe(false);
  provider.destroy();
  expect((await post("/internal/snapshot", { board: "secret-board::agent" })).status).toBe(400);
});

it("ignores receipts a browser forges in the board document", async () => {
  const board = `forge-${Date.now()}`;
  const { doc, provider } = await browser(board);
  const column = listColumns(doc)[0]!.id;
  const victim = addTask(doc, { columnId: column, title: "Ship it" }, "user:mallory");
  // Mallory writes a fake "already applied" receipt for a proposal id she
  // expects to be approved, hoping apply will skip the real change.
  doc.getMap<string>("agentReceipts").set("p-forged", JSON.stringify({ receipt: [], created: {}, appliedAt: "x" }));
  await until(async () => {
    const snap = await (await post("/internal/snapshot", { board })).json();
    return snap.board.tasks.length === 1;
  });
  const ops: BoardOp[] = [{ type: "edit_task", taskId: victim, title: "Ship it (part 1)" }];
  const res = await post("/internal/apply", { board, proposalId: "p-forged", ops, requestedBy: "Ana" });
  const body = await res.json();
  expect(res.status).toBe(200);
  expect(body.alreadyApplied).toBe(false);
  await until(() => listTasks(doc)[0]?.title === "Ship it (part 1)");
  provider.destroy();
});

it("applies a proposal once, checks staleness, and undoes once", async () => {
  const board = `flow-${Date.now()}`;
  const { doc, provider } = await browser(board);
  const column = listColumns(doc)[0]!.id;
  const id = addTask(doc, { columnId: column, title: "Plan" }, "user:ana");
  const live = async () => (await (await post("/internal/snapshot", { board })).json()).board;
  await until(async () => (await live()).tasks.length === 1);
  const before = (await live()).tasks[0];
  const ops: BoardOp[] = [{ type: "edit_task", taskId: id, title: "Plan (part 1)" }];

  // Stale: someone renamed the task after the agent planned.
  const stale = await post("/internal/apply", {
    board, proposalId: "p1", ops, expectedFingerprints: { [id]: "0000000000000000" },
  });
  expect(stale.status).toBe(409);
  expect((await stale.json()).kind).toBe("stale");

  const first = await post("/internal/apply", { board, proposalId: "p1", ops, expectedFingerprints: { [id]: fingerprint(before) } });
  expect(first.status).toBe(200);
  const again = await (await post("/internal/apply", { board, proposalId: "p1", ops })).json();
  expect(again.alreadyApplied).toBe(true);

  // Deleting the map a browser can see changes nothing: receipts aren't there.
  doc.getMap("agentReceipts").clear();
  const plan = await (await post("/internal/undo", { board, proposalId: "p1", dryRun: true })).json();
  expect(plan.steps).toHaveLength(1);
  expect((await post("/internal/undo", { board, proposalId: "p1" })).status).toBe(200);
  expect((await post("/internal/undo", { board, proposalId: "p1" })).status).toBe(409);
  await until(() => listTasks(doc)[0]?.title === "Plan");
  provider.destroy();
});

it("refuses outside actions and disallowed ops on the board", async () => {
  const board = `ops-${Date.now()}`;
  for (const op of [{ type: "post_message", target: "team-chat", text: "hi" }, { type: "delete_column", columnId: "x" }]) {
    const res = await post("/internal/apply", { board, proposalId: `p-${op.type}`, ops: [op] });
    expect(res.status).toBe(422);
  }
});
