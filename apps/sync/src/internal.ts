import type { IncomingMessage, ServerResponse } from "node:http";
import type { Hocuspocus } from "@hocuspocus/server";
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
 * Every applied proposal's receipt is kept in the board document itself
 * (map "agentReceipts"), written in the same transaction as the change. So
 * apply is idempotent per proposal: if the agent service crashed after the
 * board changed but before it heard back, asking again returns the stored
 * receipt instead of applying twice. Undo reads the receipt from there too.
 */

const SECRET = process.env.TANDEM_INTERNAL_SECRET ?? "dev-internal-secret";
const POLICY_PATH =
  process.env.AGENT_POLICY_PATH ?? new URL("../../../policy/agent-policy.json", import.meta.url).pathname;
const POLICY = JSON.parse(readFileSync(POLICY_PATH, "utf8")) as AgentPolicy;

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Returns true if it handled the request. */
export async function handleInternal(
  req: IncomingMessage,
  res: ServerResponse,
  instance: Hocuspocus,
): Promise<boolean> {
  const url = req.url ?? "";
  if (!url.startsWith("/internal/")) return false;
  if (req.method !== "POST") return send(res, 405, { error: "POST only" }), true;
  if (req.headers["x-tandem-secret"] !== SECRET) return send(res, 401, { error: "bad secret" }), true;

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
  } catch {
    return send(res, 400, { error: "invalid JSON" }), true;
  }
  if (!body.board) return send(res, 400, { error: "board is required" }), true;

  const conn = await instance.openDirectConnection(body.board, { actor: "system:internal" });
  try {
    const doc = conn.document!;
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
    if (url === "/internal/apply") return applyRoute(doc, body, res), true;
    if (url === "/internal/undo") return undoRoute(doc, body, res), true;
    return send(res, 404, { error: "not found" }), true;
  } finally {
    await conn.disconnect({ unloadImmediately: false });
  }
}

interface StoredReceipt {
  receipt: Receipt;
  created: Record<string, string>;
  appliedAt: string;
  undoneAt?: string;
}

const receiptsOf = (doc: Y.Doc) => doc.getMap<string>("agentReceipts");
const readReceipt = (doc: Y.Doc, id: string): StoredReceipt | null => {
  const raw = receiptsOf(doc).get(id);
  return raw ? (JSON.parse(raw) as StoredReceipt) : null;
};

function applyRoute(
  doc: Y.Doc,
  body: { board?: string; proposalId?: string; ops?: BoardOp[]; requestedBy?: string; expectedFingerprints?: Record<string, string> },
  res: ServerResponse,
) {
  if (!body.proposalId || !Array.isArray(body.ops)) {
    return send(res, 400, { error: "proposalId and ops are required" });
  }
  const proposalId = body.proposalId;
  // Idempotent: a proposal is applied at most once, whatever retries happen.
  const done = readReceipt(doc, proposalId);
  if (done) return send(res, 200, { created: done.created, receipt: done.receipt, alreadyApplied: true });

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
  // it is broadcast to every browser and persisted like any edit. The
  // receipt is written in the same transaction: both land or neither does.
  doc.transact(
    () => {
      result = applyOps(doc, body.ops!, actor);
      const stored: StoredReceipt = { ...result, appliedAt: new Date().toISOString() };
      receiptsOf(doc).set(proposalId, JSON.stringify(stored));
    },
    { source: "local", context: { actor, proposalId } },
  );
  return send(res, 200, { ...result, alreadyApplied: false });
}

function undoRoute(
  doc: Y.Doc,
  body: { proposalId?: string; decisions?: UndoDecisions; dryRun?: boolean; requestedBy?: string },
  res: ServerResponse,
) {
  if (!body.proposalId) return send(res, 400, { error: "proposalId is required" });
  const stored = readReceipt(doc, body.proposalId);
  if (!stored) return send(res, 404, { error: "this proposal was never applied to the board" });
  if (stored.undoneAt) return send(res, 409, { error: "already undone", undoneAt: stored.undoneAt });
  if (body.dryRun) return send(res, 200, planUndo(doc, stored.receipt));
  const actor = `undo:${body.proposalId}`;
  const origin = { source: "local", context: { actor, proposalId: body.proposalId, by: body.requestedBy } };
  let result: ReturnType<typeof applyUndo> = { reverted: [], kept: [] };
  doc.transact(() => {
    result = applyUndo(doc, stored.receipt, body.decisions ?? {}, origin);
    receiptsOf(doc).set(body.proposalId!, JSON.stringify({ ...stored, undoneAt: new Date().toISOString() }));
  }, origin);
  return send(res, 200, result);
}
