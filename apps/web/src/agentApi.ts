/** Client for the agent service (services/agent). */

const AGENT_URL = import.meta.env.VITE_AGENT_URL ?? "http://localhost:8000";

export type ProposalStatus =
  | "drafting"
  | "pending"
  | "applying"
  | "applied"
  | "rejected"
  | "failed"
  | "blocked"
  | "no_changes"
  | "cancelled"
  | "undoing"
  | "undone";

export interface Violation {
  rule: string;
  message: string;
  opIndex?: number;
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  action: string;
  proposal_id: string | null;
  details: Record<string, unknown>;
}

export interface PreviewTask {
  title: string;
  description: string;
  assignee: string | null;
  column: string;
  /** 1-based position within the column. */
  position: number | null;
}

export interface PreviewChange {
  taskId: string;
  kind: "created" | "moved" | "edited" | "archived";
  before: PreviewTask | null;
  after: PreviewTask | null;
}

export interface StaleChange {
  taskId: string;
  title: string;
  /** title, description, assignee, column, archived or deleted */
  fields: string[];
}

/** An outside action (a message to a team channel) and how sending it went. */
export interface OutsideAction {
  id: string;
  proposal_id: string;
  idx: number;
  kind: string;
  target: string;
  text: string;
  status: "pending" | "sending" | "sent" | "dead" | "cancelled";
  attempts: number;
  errors: { at: string; attempt: number; error: string }[];
  next_attempt_at: string;
  sent_at: string | null;
  proposal_summary?: string | null;
}

export type BoardOp = { type: string; target?: string; text?: string; [k: string]: unknown };

export interface UndoConflict {
  taskId: string;
  field: string;
  title: string;
  before: unknown;
  agent: unknown;
  current: unknown;
}

export interface UndoPlan {
  steps: { taskId: string; field: string }[];
  conflicts: UndoConflict[];
  sent_actions: OutsideAction[];
}

/** Thrown when a retry needs a person to approve sending again. */
export class NeedsConfirmation extends Error {
  constructor(
    message: string,
    readonly changed: string[],
  ) {
    super(message);
  }
}

export interface Proposal {
  id: string;
  board: string;
  request: string;
  requested_by: string;
  planner: string;
  status: ProposalStatus;
  summary: string | null;
  preview: PreviewChange[];
  error: string | null;
  violations: Violation[];
  decided_by: string | null;
  created_at: string;
  ops: BoardOp[];
  revision: number;
  stale_changes: StaleChange[];
  actions: OutsideAction[];
  undone_by: string | null;
  /** Changes a person left out when approving only some of the proposal. */
  skipped?: { key: string; kind: string; title: string | null }[];
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${AGENT_URL}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    if (res.status === 409 && body.detail && Array.isArray(body.detail.changed)) {
      throw new NeedsConfirmation(body.detail.message, body.detail.changed);
    }
    const detail = body.detail;
    if (detail && typeof detail === "object" && typeof detail.message === "string") {
      const rules = Array.isArray(detail.violations) ? detail.violations.map((v: { message: string }) => v.message) : [];
      throw new Error([detail.message, ...rules].join(" "));
    }
    if (Array.isArray(detail) && detail.length > 0) {
      // FastAPI validation errors, e.g. a reserved name like "agent".
      throw new Error(detail.map((d: { msg: string }) => d.msg.replace(/^Value error, /, "")).join(" "));
    }
    throw new Error(typeof detail === "string" ? detail : `Agent service error ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const agentApi = {
  url: AGENT_URL,
  list: (board: string) => call<Proposal[]>(`/boards/${encodeURIComponent(board)}/proposals`),
  ask: (board: string, request: string, requestedBy: string) =>
    call<Proposal>(`/boards/${encodeURIComponent(board)}/proposals`, {
      method: "POST",
      body: JSON.stringify({ request, requested_by: requestedBy }),
    }),
  audit: (board: string) => call<AuditEntry[]>(`/boards/${encodeURIComponent(board)}/audit?limit=50`),
  agentStatus: (board: string) => call<{ enabled: boolean; planner: string }>(`/boards/${encodeURIComponent(board)}/agent`),
  setAgent: (board: string, enabled: boolean, by: string) =>
    call<{ enabled: boolean; planner: string }>(`/boards/${encodeURIComponent(board)}/agent`, {
      method: "POST",
      body: JSON.stringify({ enabled, by }),
    }),
  /** `only`: approve just these changes (preview task ids and "message:<n>"). */
  decide: (id: string, decision: "approve" | "reject", by: string, only?: string[]) =>
    call<Proposal>(`/proposals/${id}/decision`, { method: "POST", body: JSON.stringify({ decision, by, only }) }),
  undoPlan: (id: string) => call<UndoPlan>(`/proposals/${id}/undo`),
  undo: (id: string, by: string, decisions: Record<string, "revert" | "keep">, postCorrection = false) =>
    call<{ proposal: Proposal }>(`/proposals/${id}/undo`, {
      method: "POST",
      body: JSON.stringify({ by, decisions, post_correction: postCorrection }),
    }),
  outbox: (board: string, status?: string) =>
    call<OutsideAction[]>(`/boards/${encodeURIComponent(board)}/outbox${status ? `?status=${status}` : ""}`),
  retry: (id: string, by: string, confirm = false) =>
    call<OutsideAction>(`/outbox/${id}/retry`, { method: "POST", body: JSON.stringify({ by, confirm }) }),
};
