import { useCallback, useEffect, useState, type FormEvent } from "react";
import { agentApi, type AuditEntry, type PreviewChange, type PreviewTask, type Proposal } from "./agentApi.ts";

const STATUS_LABEL: Record<Proposal["status"], string> = {
  drafting: "Agent is working…",
  pending: "Waiting for approval",
  applying: "Applying…",
  applied: "Applied",
  rejected: "Rejected",
  failed: "Failed",
  blocked: "Blocked by the rules",
  no_changes: "No changes",
};

/**
 * Ask the agent for help and review its proposals. The agent's changes only
 * reach the board when someone presses Approve.
 */
export function AgentPanel({ boardId, userName }: { boardId: string; userName: string }) {
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [request, setRequest] = useState("");
  // Action errors stay until the next action; connection errors clear on the next good poll.
  const [error, setError] = useState<string | null>(null);
  const [connError, setConnError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [tab, setTab] = useState<"proposals" | "activity">("proposals");
  const [audit, setAudit] = useState<AuditEntry[]>([]);

  const refresh = useCallback(async () => {
    try {
      const [list, status, log] = await Promise.all([
        agentApi.list(boardId),
        agentApi.agentStatus(boardId),
        agentApi.audit(boardId),
      ]);
      setProposals(list);
      setEnabled(status.enabled);
      setAudit(log);
      setConnError(null);
    } catch {
      setConnError(`Can't reach the agent service at ${agentApi.url}.`);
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
    setError(null);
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

  const toggleAgent = async () => {
    setError(null);
    try {
      await agentApi.setAgent(boardId, !enabled, userName);
    } catch (err) {
      setError((err as Error).message);
    }
    await refresh();
  };

  const decide = async (id: string, decision: "approve" | "reject") => {
    setError(null);
    try {
      await agentApi.decide(id, decision, userName);
    } catch (err) {
      setError((err as Error).message);
    }
    await refresh();
  };

  return (
    <aside className="agent" data-testid="agent-panel">
      <div className="agent-head">
        <h2>Agent</h2>
        <button
          className={`agent-switch ${enabled ? "on" : "off"}`}
          onClick={toggleAgent}
          data-testid="agent-switch"
          title={enabled ? "Stop the agent on this board" : "Let the agent work on this board again"}
        >
          {enabled ? "On" : "Off"}
        </button>
      </div>
      {!enabled && <p className="agent-off">The agent is switched off for this board.</p>}
      <form onSubmit={ask} className="agent-ask">
        <textarea
          placeholder="Ask the agent, e.g. “Split the big tasks in In progress and share them out evenly”"
          value={request}
          onChange={(e) => setRequest(e.target.value)}
          data-testid="agent-request"
        />
        <button type="submit" disabled={!enabled || busy || drafting || !request.trim()} data-testid="agent-ask">
          {drafting ? "Agent is working…" : "Ask agent"}
        </button>
      </form>
      {connError && <p className="agent-error">{connError}</p>}
      {error && <p className="agent-error">{error}</p>}
      <div className="agent-tabs">
        <button className={tab === "proposals" ? "active" : ""} onClick={() => setTab("proposals")}>
          Proposals
        </button>
        <button className={tab === "activity" ? "active" : ""} onClick={() => setTab("activity")} data-testid="activity-tab">
          Activity log
        </button>
      </div>
      {tab === "proposals" ? (
        <ul className="proposals">
          {proposals.map((p) => (
            <ProposalCard key={p.id} proposal={p} onDecide={decide} />
          ))}
        </ul>
      ) : (
        <ActivityLog entries={audit} />
      )}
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
      {p.violations?.length > 0 && (
        <ul className="violations" data-testid="violations">
          {p.violations.map((v, i) => (
            <li key={i}>
              <code>{v.rule}</code> {v.message}
            </li>
          ))}
        </ul>
      )}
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

const ACTION_LABEL: Record<string, string> = {
  "proposal.requested": "asked the agent",
  "proposal.pending": "proposed changes",
  "proposal.no_changes": "proposed nothing",
  "proposal.blocked": "blocked a proposal",
  "proposal.approved": "approved a proposal",
  "proposal.rejected": "rejected a proposal",
  "proposal.applied": "applied a proposal",
  "proposal.conflict": "refused a stale proposal",
  "proposal.failed": "failed",
  "proposal.stopped": "stopped the agent mid-run",
  "agent.enabled": "switched the agent on",
  "agent.disabled": "switched the agent off",
};

/** Read-only view of the append-only audit log. */
function ActivityLog({ entries }: { entries: AuditEntry[] }) {
  if (entries.length === 0) return <p className="proposal-who">Nothing yet.</p>;
  return (
    <ol className="activity" data-testid="activity">
      {entries.map((e) => (
        <li key={e.id} data-action={e.action}>
          <time>{new Date(e.at).toLocaleTimeString()}</time> <strong>{e.actor}</strong>{" "}
          {ACTION_LABEL[e.action] ?? e.action}
          {e.details.stage ? <span className="proposal-who"> ({String(e.details.stage)})</span> : null}
        </li>
      ))}
    </ol>
  );
}
