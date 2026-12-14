import { Server, type Extension } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { seedBoard } from "@tandem/board";
import { createPool, fetchBoard, migrate, storeBoard } from "./db.ts";

const port = Number(process.env.SYNC_PORT ?? 1234);
const databaseUrl = process.env.DATABASE_URL;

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
  // Seed new boards on the server, never in the browser. If two offline
  // browsers each seeded a fresh board they would end up with six columns.
  async afterLoadDocument({ document }) {
    seedBoard(document, "system:seed");
  },
});

await server.listen();
console.log(`[sync] listening on ws://localhost:${port}`);
