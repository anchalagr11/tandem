import { createSyncServer } from "./server.ts";
import { assertSecretConfigured } from "./internal.ts";

assertSecretConfigured();

// Broadcast batching (see docs/load-test.md). "off" sends each update as it
// arrives instead of merging a batch first.
const flushDelayEnv = process.env.SYNC_FLUSH_DELAY;

const server = await createSyncServer({
  port: Number(process.env.SYNC_PORT ?? 1234),
  databaseUrl: process.env.DATABASE_URL,
  // Set STARTER_TASKS=off for empty boards (the e2e tests do).
  starterTasks: process.env.STARTER_TASKS !== "off",
  flushDelay: flushDelayEnv === undefined ? undefined : flushDelayEnv === "off" ? false : Number(flushDelayEnv),
  flushMaxBytes: process.env.SYNC_FLUSH_MAX_BYTES ? Number(process.env.SYNC_FLUSH_MAX_BYTES) : undefined,
});

await server.listen();
console.log(`[sync] listening on ws://localhost:${server.configuration.port}`);
