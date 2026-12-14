import type { IncomingMessage, ServerResponse } from "node:http";
import type { Hocuspocus } from "@hocuspocus/server";
import { readFileSync } from "node:fs";
import { applyOps, checkProposal, ProposalConflict, snapshot, validateOps, type AgentPolicy, type BoardOp } from "@tandem/board";

/**
 * Internal HTTP API used by the agent service. Not for browsers: every call
 * needs the shared secret. The agent service never writes Yjs data itself;
 * it reads a snapshot here and, after a person approves, asks the sync
 * server to apply the proposal's semantic ops to the live board.
 *
 *   POST /internal/snapshot  { board }                     -> { board: snapshot }
 *   POST /internal/apply     { board, proposalId, ops, requestedBy }
 *        -> { created } | 409 { error, opIndex } | 422 { error, violations }
 *
 * Apply re-runs the rule checker against the live board, independently of
 * the agent service, so a bug or a forged request there still can't push a
 * disallowed change onto the board.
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

  let body: { board?: string; proposalId?: string; ops?: BoardOp[]; requestedBy?: string };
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
    if (url === "/internal/apply") {
      if (!body.proposalId || !Array.isArray(body.ops)) {
        return send(res, 400, { error: "proposalId and ops are required" }), true;
      }
      // Disallowed actions are a policy refusal (422), whatever the board looks like.
      const disallowed = body.ops.findIndex((op) => !POLICY.allowedActions.includes(String(op?.type)));
      if (disallowed >= 0) {
        const violations = [
          { rule: "action_not_allowed", message: `"${String(body.ops[disallowed]?.type)}" is not an allowed action.`, opIndex: disallowed },
        ];
        return send(res, 422, { error: "proposal breaks the agent policy", violations }), true;
      }
      // Then staleness (409: the board moved on), then the full policy (422).
      try {
        validateOps(doc, body.ops);
      } catch (err) {
        if (err instanceof ProposalConflict) {
          return send(res, 409, { error: err.message, opIndex: err.opIndex }), true;
        }
        throw err;
      }
      const violations = checkProposal(snapshot(doc), body.ops, POLICY, body.requestedBy ?? null);
      if (violations.length > 0) {
        console.warn(`[sync] blocked proposal ${body.proposalId} on ${body.board}:`, violations);
        return send(res, 422, { error: "proposal breaks the agent policy", violations }), true;
      }
      const actor = `agent:${body.proposalId}`;
      let created: Record<string, string> = {};
      try {
        // Hocuspocus tags this transaction as a local change with our context,
        // so it is broadcast to every browser and persisted like any edit.
        doc.transact(() => {
          created = applyOps(doc, body.ops!, actor);
        }, { source: "local", context: { actor, proposalId: body.proposalId } });
      } catch (err) {
        if (err instanceof ProposalConflict) {
          return send(res, 409, { error: err.message, opIndex: err.opIndex }), true;
        }
        throw err;
      }
      return send(res, 200, { created, board: snapshot(doc) }), true;
    }
    return send(res, 404, { error: "not found" }), true;
  } finally {
    await conn.disconnect({ unloadImmediately: false });
  }
}
