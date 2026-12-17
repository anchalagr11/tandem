import { Server, type Extension } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { seedBoard } from "@tandem/board";
import { handleInternal, isPrivateDocument, type PersistTogether } from "./internal.ts";
import { createPool, fetchBoard, migrate, storeBoard, storeBoardsTogether } from "./db.ts";

export interface SyncOptions {
  port: number;
  databaseUrl?: string;
  /** New boards get a few example tasks so they aren't blank. */
  starterTasks: boolean;
  flushDelay?: false | number;
  flushMaxBytes?: number;
  quiet?: boolean;
}

export async function createSyncServer(opts: SyncOptions): Promise<Server> {
  const extensions: Extension[] = [];
  // Without a database there is nothing to make durable.
  let persistTogether: PersistTogether = async () => {};
  if (opts.databaseUrl) {
    const pool = createPool(opts.databaseUrl);
    await migrate(pool);
    extensions.push(
      new Database({
        fetch: ({ documentName }) => fetchBoard(pool, documentName),
        store: ({ documentName, state }) => storeBoard(pool, documentName, state),
      }),
    );
    persistTogether = (docs) => storeBoardsTogether(pool, docs);
    if (!opts.quiet) console.log("[sync] persisting boards to Postgres");
  } else if (!opts.quiet) {
    console.warn("[sync] DATABASE_URL not set: boards live in memory only");
  }

  return new Server({
    port: opts.port,
    name: "tandem-sync",
    ...(opts.quiet ? { quiet: true } : {}),
    extensions,
    ...(opts.flushDelay !== undefined ? { flushDelay: opts.flushDelay } : {}),
    ...(opts.flushMaxBytes !== undefined ? { flushMaxBytes: opts.flushMaxBytes } : {}),
    // Agent receipts live in a server-only document next to each board.
    // Browsers may never open it: if they could, they could forge a receipt
    // (making an approved proposal look already applied, or steering undo).
    async onConnect({ documentName }) {
      if (isPrivateDocument(documentName)) throw new Error("not a board");
    },
    async onRequest({ request, response, instance }) {
      // Throwing null stops Hocuspocus from writing its default reply.
      if (await handleInternal(request, response, instance, persistTogether)) throw null;
    },
    // Seed new boards on the server, never in the browser. If two offline
    // browsers each seeded a fresh board they would end up with six columns.
    async afterLoadDocument({ document, documentName }) {
      if (!isPrivateDocument(documentName)) seedBoard(document, "system:seed", { starterTasks: opts.starterTasks });
    },
  });
}
