import type { IncomingMessage, ServerResponse } from "node:http";
import type { Hocuspocus } from "@hocuspocus/server";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import * as Y from "yjs";
import {
  applyOps,
  applyUndo,
  checkProposal,
  planUndo,
  ProposalConflict,
  readTask,
  snapshot,
  tasksOf,
  validateOps,
  type AgentPolicy,
  type BoardOp,
  type Receipt,
  type UndoDecisions,
} from "@tandem/board";
import { fingerprint } from "@tandem/board/src/fingerprint.ts";

/**
 * Internal HTTP API used by the agent service. Not for browsers: every call
 * needs the shared secret. The agent service never writes Yjs data itself;
 * it reads a snapshot here and, after a person approves, asks the sync
 * server to apply the proposal's semantic ops to the live board.
 *
 *   POST /internal/snapshot  { board }  -> { board: snapshot }
 *   POST /internal/apply     { board, proposalId, ops, requestedBy, expectedFingerprints }
 *        -> { created, receipt, alreadyApplied }
 *         | 409 { kind: "stale", changed }      a task changed since the agent planned
 *         | 409 { kind: "conflict", opIndex }   an op no longer makes sense
 *         | 422 { violations }                  the rule check refused it
 *   POST /internal/undo      { board, proposalId, decisions?, dryRun? }
 *        -> { steps, conflicts } (dry run) | { reverted, kept }
 *   POST /internal/tasks     { board, ids }  -> { fingerprints }
 *
 * Apply re-runs the rule checker against the live board, independently of
 * the agent service, so a bug or a forged request there still can't push a
 * disallowed change onto the board.
 *
 * Every applied proposal's receipt is kept in a server-only document next to
 * the board ("<board>::agent"), written in the same synchronous step as the
 * change. Browsers can't open that document (server.ts refuses it), so they
 * can't forge or delete receipts. Apply is idempotent per proposal: if the
 * agent service crashed after the board changed but before it heard back,
 * asking again returns the stored receipt instead of applying twice. Undo
 * reads the receipt from there too.
 *
 * (Until weeks 9-10 the receipts lived in the board document itself, where
 * any browser could write to them. Found while trying to break the system:
 * see docs/safety.md.)
 */

const DEV_SECRET = "dev-internal-secret";
const SECRET = process.env.TANDEM_INTERNAL_SECRET ?? DEV_SECRET;
const MAX_BODY_BYTES = 1024 * 1024;
const PRIVATE_SUFFIX = "::agent";

/** The server-only document that holds a board's agent receipts. */
export const privateDocumentName = (board: string) => `${board}${PRIVATE_SUFFIX}`;
export const isPrivateDocument = (name: string) => name.endsWith(PRIVATE_SUFFIX);

/** In production the shared secret must be set explicitly, never the dev default. */
export function assertSecretConfigured() {
  const production = process.env.TANDEM_ENV === "production" || process.env.NODE_ENV === "production";
  if (production && (!process.env.TANDEM_INTERNAL_SECRET || process.env.TANDEM_INTERNAL_SECRET === DEV_SECRET)) {
    console.error("[sync] TANDEM_INTERNAL_SECRET must be set to a real secret in production.");
    process.exit(1);
  }
}

function secretMatches(given: string | string[] | undefined): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

class TooLarge extends Error {}
const POLICY_PATH =
  process.env.AGENT_POLICY_PATH ?? new URL("../../../policy/agent-policy.json", import.meta.url).pathname;
const POLICY = JSON.parse(readFileSync(POLICY_PATH, "utf8")) as AgentPolicy;

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new TooLarge();
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Saves documents to the database in one transaction. */
export type PersistTogether = (docs: { name: string; state: Uint8Array }[]) => Promise<void>;

/** Returns true if it handled the request. */
export async function handleInternal(
  req: IncomingMessage,
  res: ServerResponse,
  instance: Hocuspocus,
  persistTogether: PersistTogether = async () => {},
): Promise<boolean> {
  const url = req.url ?? "";
  if (!url.startsWith("/internal/")) return false;
  if (req.method !== "POST") return send(res, 405, { error: "POST only" }), true;
  if (!secretMatches(req.headers["x-tandem-secret"])) return send(res, 401, { error: "bad secret" }), true;

  let body: {
    board?: string;
    proposalId?: string;
    ops?: BoardOp[];
    requestedBy?: string;
    expectedFingerprints?: Record<string, string>;
    decisions?: UndoDecisions;
    dryRun?: boolean;
    ids?: string[];
  };
  try {
    body = (await readJson(req)) as typeof body;
  } catch (err) {
    if (err instanceof TooLarge) {
      // Don't read the rest; close the connection so it can't be reused half-read.
      res.setHeader("connection", "close");
      res.on("finish", () => req.destroy());
      return send(res, 413, { error: "request too large" }), true;
    }
    return send(res, 400, { error: "invalid JSON" }), true;
  }
  if (!body.board || typeof body.board !== "string") return send(res, 400, { error: "board is required" }), true;
  if (isPrivateDocument(body.board)) return send(res, 400, { error: "not a board" }), true;

  const conn = await instance.openDirectConnection(body.board, { actor: "system:internal" });
  const privateConn = await instance.openDirectConnection(privateDocumentName(body.board), { actor: "system:internal" });
  try {
    const doc = conn.document!;
    const receipts = privateConn.document!.getMap<string>("agentReceipts");
    if (url === "/internal/snapshot") {
      return send(res, 200, { board: snapshot(doc) }), true;
    }
    if (url === "/internal/tasks") {
      const ids = Array.isArray(body.ids) ? body.ids : [];
      const fingerprints: Record<string, string | null> = {};
      for (const id of ids) {
        const y = tasksOf(doc).get(id);
        fingerprints[id] = y ? fingerprint(readTask(y)) : null;
      }
      return send(res, 200, { fingerprints }), true;
    }
    // Hocuspocus saves each document on its own, a little later. A board
    // change and its receipt must be durable together: if only the receipt
    // survived a crash, a retry would say "already applied" for a change that
    // is gone; if only the change survived, a retry would apply it twice. So
    // both documents are saved in one database transaction before the agent
    // service hears "done".
    const commit = () =>
      persistTogether([
        { name: body.board!, state: Y.encodeStateAsUpdate(doc) },
        { name: privateDocumentName(body.board!), state: Y.encodeStateAsUpdate(privateConn.document!) },
      ]);
    if (url === "/internal/apply") return await applyRoute(doc, receipts, body, res, commit), true;
    if (url === "/internal/undo") return await undoRoute(doc, receipts, body, res, commit), true;
    return send(res, 404, { error: "not found" }), true;
  } catch (err) {
    // E.g. the database is down while saving. The change may be in memory
    // but isn't confirmed durable: the agent service treats a 500 as "not
    // confirmed" and asks again, which saves again before answering.
    console.error("[sync] internal request failed:", err);
    if (!res.headersSent) send(res, 500, { error: "could not save the change; try again" });
    return true;
  } finally {
    await conn.disconnect({ unloadImmediately: false });
    await privateConn.disconnect({ unloadImmediately: false });
  }
}

interface StoredReceipt {
  receipt: Receipt;
  created: Record<string, string>;
  appliedAt: string;
  undoneAt?: string;
}

type Receipts = Y.Map<string>;
const readReceipt = (receipts: Receipts, id: string): StoredReceipt | null => {
  const raw = receipts.get(id);
  return raw ? (JSON.parse(raw) as StoredReceipt) : null;
};

async function applyRoute(
  doc: Y.Doc,
  receipts: Receipts,
  body: { board?: string; proposalId?: string; ops?: BoardOp[]; requestedBy?: string; expectedFingerprints?: Record<string, string> },
  res: ServerResponse,
  commit: () => Promise<void>,
) {
  if (!body.proposalId || !Array.isArray(body.ops)) {
    return send(res, 400, { error: "proposalId and ops are required" });
  }
  const proposalId = body.proposalId;
  // Idempotent: a proposal is applied at most once, whatever retries happen.
  const done = readReceipt(receipts, proposalId);
  if (done) {
    // The earlier attempt may have failed while saving; save again so "already
    // applied" is only ever reported for a change that is durable.
    await commit();
    return send(res, 200, { created: done.created, receipt: done.receipt, alreadyApplied: true });
  }

  // Disallowed actions are a policy refusal (422), whatever the board looks like.
  // Outside actions are sent by the agent service's outbox, never applied here.
  const disallowed = body.ops.findIndex(
    (op) => !POLICY.allowedActions.includes(String(op?.type)) || String(op?.type) === "post_message",
  );
  if (disallowed >= 0) {
    const violations = [
      { rule: "action_not_allowed", message: `"${String(body.ops[disallowed]?.type)}" is not an allowed board action.`, opIndex: disallowed },
    ];
    return send(res, 422, { error: "proposal breaks the agent policy", violations });
  }
  // Then staleness (409: the board moved on since the agent planned)...
  const changed: string[] = [];
  for (const [id, expected] of Object.entries(body.expectedFingerprints ?? {})) {
    const y = tasksOf(doc).get(id);
    if (!y || fingerprint(readTask(y)) !== expected) changed.push(id);
  }
  if (changed.length > 0) {
    return send(res, 409, { kind: "stale", error: "the board changed since the agent planned", changed });
  }
  try {
    validateOps(doc, body.ops);
  } catch (err) {
    if (err instanceof ProposalConflict) {
      return send(res, 409, { kind: "conflict", error: err.message, opIndex: err.opIndex });
    }
    throw err;
  }
  // ...then the full policy (422).
  const violations = checkProposal(snapshot(doc), body.ops, POLICY, body.requestedBy ?? null);
  if (violations.length > 0) {
    console.warn(`[sync] blocked proposal ${proposalId} on ${body.board}:`, violations);
    return send(res, 422, { error: "proposal breaks the agent policy", violations });
  }
  const actor = `agent:${proposalId}`;
  let result: { created: Record<string, string>; receipt: Receipt } = { created: {}, receipt: [] };
  // Hocuspocus tags this transaction as a local change with our context, so
  // it is broadcast to every browser and persisted like any edit. applyOps
  // throws before touching the board if anything is off, and the receipt is
  // written right after in the same synchronous step, so no other request can
  // run in between.
  doc.transact(
    () => {
      result = applyOps(doc, body.ops!, actor);
    },
    { source: "local", context: { actor, proposalId } },
  );
  const stored: StoredReceipt = { ...result, appliedAt: new Date().toISOString() };
  receipts.set(proposalId, JSON.stringify(stored));
  await commit();
  return send(res, 200, { ...result, alreadyApplied: false });
}

async function undoRoute(
  doc: Y.Doc,
  receipts: Receipts,
  body: { proposalId?: string; decisions?: UndoDecisions; dryRun?: boolean; requestedBy?: string },
  res: ServerResponse,
  commit: () => Promise<void>,
) {
  if (!body.proposalId) return send(res, 400, { error: "proposalId is required" });
  const stored = readReceipt(receipts, body.proposalId);
  if (!stored) return send(res, 404, { error: "this proposal was never applied to the board" });
  if (stored.undoneAt) {
    await commit(); // as for apply: only report "already undone" once it is durable
    return send(res, 409, { error: "already undone", undoneAt: stored.undoneAt });
  }
  if (body.dryRun) return send(res, 200, planUndo(doc, stored.receipt));
  const actor = `undo:${body.proposalId}`;
  const origin = { source: "local", context: { actor, proposalId: body.proposalId, by: body.requestedBy } };
  let result: ReturnType<typeof applyUndo> = { reverted: [], kept: [] };
  doc.transact(() => {
    result = applyUndo(doc, stored.receipt, body.decisions ?? {}, origin);
  }, origin);
  receipts.set(body.proposalId, JSON.stringify({ ...stored, undoneAt: new Date().toISOString() }));
  await commit();
  return send(res, 200, result);
}
