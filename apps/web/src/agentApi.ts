/** Client for the agent service (services/agent). */

const AGENT_URL = import.meta.env.VITE_AGENT_URL ?? "http://localhost:8000";

export type ProposalStatus = "drafting" | "pending" | "applying" | "applied" | "rejected" | "failed" | "no_changes";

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
  decided_by: string | null;
  created_at: string;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${AGENT_URL}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(typeof body.detail === "string" ? body.detail : `Agent service error ${res.status}`);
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
  decide: (id: string, decision: "approve" | "reject", by: string) =>
    call<Proposal>(`/proposals/${id}/decision`, { method: "POST", body: JSON.stringify({ decision, by }) }),
};
