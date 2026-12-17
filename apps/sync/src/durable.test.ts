/**
 * A board change and its receipt are saved together, before the agent
 * service hears "done" (see internal.ts). Needs Postgres: set DATABASE_URL
 * (CI does).
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import * as Y from "yjs";
import type { Server } from "@hocuspocus/server";
import { createPool } from "./db.ts";
import { createSyncServer } from "./server.ts";

const url = process.env.DATABASE_URL;
let server: Server;
let base: string;

beforeAll(async () => {
  if (!url) return;
  server = await createSyncServer({ port: 0, databaseUrl: url, starterTasks: true, quiet: true });
  await server.listen();
  base = `http://127.0.0.1:${server.address.port}`;
});
afterAll(async () => {
  await server?.destroy();
});

const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tandem-secret": "dev-internal-secret" },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

it.skipIf(!url)("saves the board change and its receipt together before answering", async () => {
  const board = `durable-${Date.now()}`;
  const { body: snap } = await post("/internal/snapshot", { board });
  const column = snap.board.columns[0].id;
  const ops = [{ type: "create_task", ref: "new-1", columnId: column, title: "Durable task" }];
  const applied = await post("/internal/apply", { board, proposalId: "p-durable", ops });
  expect(applied.status).toBe(200);

  // Read straight from Postgres right away: well before Hocuspocus's own
  // debounced save (2 s) would have run.
  const pool = createPool(url!);
  try {
    const { rows } = await pool.query<{ name: string; data: Buffer }>(
      "SELECT name, data FROM board_documents WHERE name = ANY($1)",
      [[board, `${board}::agent`]],
    );
    const docs = Object.fromEntries(
      rows.map((r) => {
        const doc = new Y.Doc();
        Y.applyUpdate(doc, new Uint8Array(r.data));
        return [r.name, doc];
      }),
    );
    const realId = applied.body.created["new-1"];
    expect(docs[board]?.getMap("tasks").has(realId)).toBe(true);
    expect(docs[`${board}::agent`]?.getMap("agentReceipts").has("p-durable")).toBe(true);
  } finally {
    await pool.end();
  }
});
