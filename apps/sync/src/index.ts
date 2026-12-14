import { Server, type Extension } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { seedBoard } from "@tandem/board";
import { handleInternal } from "./internal.ts";
import { createPool, fetchBoard, migrate, storeBoard } from "./db.ts";

const port = Number(process.env.SYNC_PORT ?? 1234);
const databaseUrl = process.env.DATABASE_URL;
// New boards get a few example tasks so they aren't blank. Set
// STARTER_TASKS=off for empty boards (the e2e tests do).
const starterTasks = process.env.STARTER_TASKS !== "off";

// Broadcast batching (see docs/load-test.md). "off" sends each update as it
// arrives instead of merging a batch first.
const flushDelayEnv = process.env.SYNC_FLUSH_DELAY;
const flushDelay = flushDelayEnv === undefined ? undefined : flushDelayEnv === "off" ? false : Number(flushDelayEnv);
const flushMaxBytes = process.env.SYNC_FLUSH_MAX_BYTES ? Number(process.env.SYNC_FLUSH_MAX_BYTES) : undefined;

const extensions: Extension[] = [];

if (databaseUrl) {
  const pool = createPool(databaseUrl);
  await migrate(pool);
  extensions.push(
    new Database({
      fetch: ({ documentName }) => fetchBoard(pool, documentName),
      store: ({ documentName, state }) => storeBoard(pool, documentName, state),
    }),
  );
  console.log("[sync] persisting boards to Postgres");
} else {
  console.warn("[sync] DATABASE_URL not set: boards live in memory only");
}

const server = new Server({
  port,
  name: "tandem-sync",
  extensions,
  ...(flushDelay !== undefined ? { flushDelay } : {}),
  ...(flushMaxBytes !== undefined ? { flushMaxBytes } : {}),
  // Seed new boards on the server, never in the browser. If two offline
  // browsers each seeded a fresh board they would end up with six columns.
  async onRequest({ request, response, instance }) {
    // Throwing null stops Hocuspocus from writing its default reply.
    if (await handleInternal(request, response, instance)) throw null;
  },
  async afterLoadDocument({ document }) {
    seedBoard(document, "system:seed", { starterTasks });
  },
});

await server.listen();
console.log(`[sync] listening on ws://localhost:${port}`);
