import { useCallback, useEffect, useState, type FormEvent } from "react";
import { agentApi, type PreviewChange, type PreviewTask, type Proposal } from "./agentApi.ts";

const STATUS_LABEL: Record<Proposal["status"], string> = {
  drafting: "Agent is working…",
  pending: "Waiting for approval",
  applying: "Applying…",
  applied: "Applied",
  rejected: "Rejected",
  failed: "Failed",
  no_changes: "No changes",
};

/**
 * Ask the agent for help and review its proposals. The agent's changes only
 * reach the board when someone presses Approve.
 */
export function AgentPanel({ boardId, userName }: { boardId: string; userName: string }) {
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [request, setRequest] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setProposals(await agentApi.list(boardId));
      setError(null);
    } catch {
      setError(`Can't reach the agent service at ${agentApi.url}.`);
    }
  }, [boardId]);

  // Poll quickly while the agent is drafting, slowly otherwise.
  const drafting = proposals.some((p) => p.status === "drafting" || p.status === "applying");
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), drafting ? 1000 : 4000);
    return () => clearInterval(timer);
  }, [refresh, drafting]);

  const ask = async (e: FormEvent) => {
    e.preventDefault();
    if (!request.trim()) return;
    setBusy(true);
    try {
      await agentApi.ask(boardId, request.trim(), userName);
      setRequest("");
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const decide = async (id: string, decision: "approve" | "reject") => {
    try {
      await agentApi.decide(id, decision, userName);
    } catch (err) {
      setError((err as Error).message);
    }
    await refresh();
  };

  return (
    <aside className="agent" data-testid="agent-panel">
      <h2>Agent</h2>
      <form onSubmit={ask} className="agent-ask">
        <textarea
          placeholder="Ask the agent, e.g. “Split the big tasks in In progress and share them out evenly”"
          value={request}
          onChange={(e) => setRequest(e.target.value)}
          data-testid="agent-request"
        />
        <button type="submit" disabled={busy || drafting || !request.trim()} data-testid="agent-ask">
          {drafting ? "Agent is working…" : "Ask agent"}
        </button>
      </form>
      {error && <p className="agent-error">{error}</p>}
      <ul className="proposals">
        {proposals.map((p) => (
          <ProposalCard key={p.id} proposal={p} onDecide={decide} />
        ))}
      </ul>
    </aside>
  );
}

function ProposalCard({
  proposal: p,
  onDecide,
}: {
  proposal: Proposal;
  onDecide: (id: string, decision: "approve" | "reject") => void;
}) {
  return (
    <li className={`proposal proposal-${p.status}`} data-testid="proposal" data-status={p.status}>
      <div className="proposal-head">
        <span className="proposal-status">{STATUS_LABEL[p.status]}</span>
        <span className="proposal-who">asked by {p.requested_by}</span>
      </div>
      <p className="proposal-request">“{p.request}”</p>
      {p.summary && <p className="proposal-summary">{p.summary}</p>}
      {p.error && <p className="agent-error">{p.error}</p>}
      {p.preview.length > 0 && (
        <ul className="changes">
          {p.preview.map((c) => (
            <ChangeRow key={c.taskId} change={c} />
          ))}
        </ul>
      )}
      {p.status === "pending" && (
        <div className="proposal-actions">
          <button className="approve" onClick={() => onDecide(p.id, "approve")} data-testid="approve">
            Approve {p.preview.length} {p.preview.length === 1 ? "change" : "changes"}
          </button>
          <button className="reject" onClick={() => onDecide(p.id, "reject")} data-testid="reject">
            Reject
          </button>
        </div>
      )}
      {p.decided_by && p.status !== "pending" && <p className="proposal-who">Decided by {p.decided_by}</p>}
    </li>
  );
}

const FIELDS: { key: keyof PreviewTask; label: string }[] = [
  { key: "title", label: "Title" },
  { key: "column", label: "Column" },
  { key: "position", label: "Position" },
  { key: "assignee", label: "Assignee" },
  { key: "description", label: "Description" },
];

const show = (v: string | number | null) => (v === null || v === "" ? "—" : String(v));

function ChangeRow({ change: c }: { change: PreviewChange }) {
  const title = (c.after ?? c.before)!.title;
  return (
    <li className={`change change-${c.kind}`}>
      <div className="change-head">
        <span className="change-kind">{c.kind}</span> <strong>{title}</strong>
      </div>
      {c.kind === "created" && c.after && (
        <div className="change-detail">
          in {c.after.column}
          {c.after.assignee ? `, assigned to ${c.after.assignee}` : ""}
        </div>
      )}
      {c.kind !== "created" && c.before && c.after && (
        <table className="change-diff">
          <tbody>
            {FIELDS.filter((f) => c.before![f.key] !== c.after![f.key]).map((f) => (
              <tr key={f.key}>
                <th>{f.label}</th>
                <td className="was">{show(c.before![f.key])}</td>
                <td>→</td>
                <td className="now">{show(c.after![f.key])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </li>
  );
}
