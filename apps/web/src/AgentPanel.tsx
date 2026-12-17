import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  agentApi,
  NeedsConfirmation,
  type AuditEntry,
  type OutsideAction,
  type PreviewChange,
  type PreviewTask,
  type Proposal,
  type UndoPlan,
} from "./agentApi.ts";

const STATUS_LABEL: Record<Proposal["status"], string> = {
  drafting: "Agent is working…",
  pending: "Waiting for approval",
  applying: "Applying…",
  applied: "Applied",
  rejected: "Rejected",
  failed: "Failed",
  blocked: "Blocked by the rules",
  no_changes: "No changes",
  cancelled: "Cancelled: the board changed",
  undoing: "Undoing…",
  undone: "Undone",
};

/**
 * Ask the agent for help and review its proposals. The agent's changes only
 * reach the board when someone presses Approve.
 */
export function AgentPanel({ boardId, userName, online }: { boardId: string; userName: string; online: boolean }) {
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [request, setRequest] = useState("");
  // Action errors stay until the next action; connection errors clear on the next good poll.
  const [error, setError] = useState<string | null>(null);
  const [connError, setConnError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [tab, setTab] = useState<"proposals" | "queue" | "activity">("proposals");
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [held, setHeld] = useState<OutsideAction[]>([]);

  const refresh = useCallback(async () => {
    try {
      const [list, status, log, dead] = await Promise.all([
        agentApi.list(boardId),
        agentApi.agentStatus(boardId),
        agentApi.audit(boardId),
        agentApi.outbox(boardId, "dead"),
      ]);
      setProposals(list);
      setEnabled(status.enabled);
      setAudit(log);
      setHeld(dead);
      setConnError(null);
    } catch {
      setConnError(`Can't reach the agent service at ${agentApi.url}.`);
    }
  }, [boardId]);

  // Poll quickly while something is in flight, slowly otherwise.
  const drafting = proposals.some((p) => p.status === "drafting");
  const inFlight =
    drafting ||
    proposals.some(
      (p) =>
        p.status === "applying" ||
        p.status === "undoing" ||
        p.actions.some((a) => a.status === "pending" || a.status === "sending"),
    );
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), inFlight ? 1000 : 4000);
    return () => clearInterval(timer);
  }, [refresh, inFlight]);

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

  const decide = async (id: string, decision: "approve" | "reject", only?: string[]) => {
    setError(null);
    try {
      await agentApi.decide(id, decision, userName, only);
    } catch (err) {
      setError((err as Error).message);
    }
    await refresh();
  };

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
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
        <button className={tab === "queue" ? "active" : ""} onClick={() => setTab("queue")} data-testid="queue-tab">
          Holding queue{held.length > 0 && <span className="badge">{held.length}</span>}
        </button>
        <button className={tab === "activity" ? "active" : ""} onClick={() => setTab("activity")} data-testid="activity-tab">
          Activity log
        </button>
      </div>
      {tab === "proposals" && (
        <ul className="proposals">
          {proposals.map((p) => (
            <ProposalCard
              key={p.id}
              proposal={p}
              online={online}
              onDecide={decide}
              onUndo={(decisions, correction) => act(() => agentApi.undo(p.id, userName, decisions, correction))}
            />
          ))}
        </ul>
      )}
      {tab === "queue" && <HoldingQueue items={held} userName={userName} onChange={refresh} />}
      {tab === "activity" && <ActivityLog entries={audit} />}
    </aside>
  );
}

function ProposalCard({
  proposal: p,
  online,
  onDecide,
  onUndo,
}: {
  proposal: Proposal;
  online: boolean;
  onDecide: (id: string, decision: "approve" | "reject", only?: string[]) => void;
  onUndo: (decisions: Record<string, "revert" | "keep">, postCorrection: boolean) => Promise<void>;
}) {
  const [undoing, setUndoing] = useState(false);
  const messages = p.ops.filter((op) => op.type === "post_message");
  const keys = [...p.preview.map((c) => c.taskId), ...messages.map((_, i) => `message:${i}`)];
  const changes = keys.length;
  // Everything is picked by default; a person can untick the parts that no
  // longer make sense. Reset when a stale re-check sends a new revision.
  const [unpicked, setUnpicked] = useState<Set<string>>(new Set());
  useEffect(() => setUnpicked(new Set()), [p.revision]);
  const picked = keys.filter((k) => !unpicked.has(k));
  const toggle = (k: string) =>
    setUnpicked((s) => {
      const next = new Set(s);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  const pickable = p.status === "pending" && changes > 1;
  const outside = messages.some((_, i) => picked.includes(`message:${i}`)) || (messages.length > 0 && !pickable);
  const originals = p.actions.filter((a) => a.kind !== "correction");
  const corrections = p.actions.filter((a) => a.kind === "correction");
  const sent = originals.filter((a) => a.status === "sent").length;
  return (
    <li className={`proposal proposal-${p.status}`} data-testid="proposal" data-status={p.status}>
      <div className="proposal-head">
        <span className="proposal-status">{STATUS_LABEL[p.status]}</span>
        <span className="proposal-who">asked by {p.requested_by}</span>
      </div>
      <p className="proposal-request">“{p.request}”</p>
      {p.stale_changes?.length > 0 && (p.status === "pending" || p.status === "cancelled") && (
        <div className="stale" data-testid="stale">
          <strong>The board changed while this was waiting.</strong>
          <ul>
            {p.stale_changes.map((c) => (
              <li key={c.taskId}>
                “{c.title}”: {c.fields.join(", ")} changed
              </li>
            ))}
          </ul>
          {p.status === "pending" && <span>The preview below is updated. Please review it again before approving.</span>}
        </div>
      )}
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
            <ChangeRow
              key={c.taskId}
              change={c}
              picked={pickable ? !unpicked.has(c.taskId) : undefined}
              onToggle={() => toggle(c.taskId)}
            />
          ))}
        </ul>
      )}
      {messages.length > 0 && (
        <div className="outside" data-testid="outside-actions">
          <div className="outside-head">
            Outside {messages.length === 1 ? "action" : "actions"}
            {originals.length > 0 && (
              <span className="proposal-who" data-testid="outside-progress">
                {" "}
                · {sent} of {originals.length} sent
              </span>
            )}
          </div>
          <ul>
            {messages.map((m, i) => {
              const action = p.actions.find((a) => a.idx === p.ops.indexOf(m));
              return (
                <li key={i} className="outside-item">
                  {pickable && (
                    <input
                      type="checkbox"
                      className="change-pick"
                      checked={!unpicked.has(`message:${i}`)}
                      onChange={() => toggle(`message:${i}`)}
                      data-testid="change-select"
                      aria-label={`Include the message to ${m.target}`}
                    />
                  )}
                  <span className="change-kind">message</span> to <strong>{m.target}</strong>
                  {action && <ActionStatus action={action} />}
                  <div className="outside-text">{m.text}</div>
                </li>
              );
            })}
          </ul>
          {p.status === "pending" && <p className="proposal-who">Sent only after approval, once the board change is in.</p>}
          {corrections.map((a) => (
            <div key={a.id} className="outside-item" data-testid="correction">
              <span className="change-kind">correction</span> to <strong>{a.target}</strong>
              <ActionStatus action={a} />
              <div className="outside-text">{a.text}</div>
            </div>
          ))}
        </div>
      )}
      {p.skipped && p.skipped.length > 0 && (
        <p className="proposal-who" data-testid="skipped">
          Left out when approving: {p.skipped.map((s) => s.title ?? s.key).join(", ")}
        </p>
      )}
      {p.status === "pending" && (
        <div className="proposal-actions">
          <button
            className="approve"
            onClick={() => onDecide(p.id, "approve", picked.length < changes ? picked : undefined)}
            disabled={(outside && !online) || picked.length === 0}
            data-testid="approve"
          >
            {picked.length < changes
              ? `Approve ${picked.length} of ${changes} changes`
              : `Approve ${changes} ${changes === 1 ? "change" : "changes"}`}
            {p.revision > 1 ? " again" : ""}
          </button>
          <button className="reject" onClick={() => onDecide(p.id, "reject")} data-testid="reject">
            Reject
          </button>
        </div>
      )}
      {p.status === "pending" && outside && !online && (
        <p className="proposal-who" data-testid="offline-note">
          You're offline. Proposals that message people outside the board can be approved once you're back online.
        </p>
      )}
      {p.status === "applied" && !undoing && (
        <div className="proposal-actions">
          <button className="reject" onClick={() => setUndoing(true)} data-testid="undo">
            Undo
          </button>
        </div>
      )}
      {p.status === "applied" && undoing && (
        <UndoDialog
          proposalId={p.id}
          onCancel={() => setUndoing(false)}
          onConfirm={async (d, correction) => {
            await onUndo(d, correction);
            setUndoing(false);
          }}
        />
      )}
      {p.decided_by && p.status !== "pending" && <p className="proposal-who">Decided by {p.decided_by}</p>}
      {p.status === "undone" && p.undone_by && <p className="proposal-who">Undone by {p.undone_by}</p>}
    </li>
  );
}

function ActionStatus({ action: a }: { action: OutsideAction }) {
  const label =
    a.status === "sent"
      ? "sent"
      : a.status === "dead"
        ? `in holding queue after ${a.attempts} tries`
        : a.status === "cancelled"
          ? "cancelled"
          : a.attempts > 0
            ? `retrying (tried ${a.attempts}×)`
            : "sending…";
  return (
    <span className={`action-status action-${a.status}`} data-testid="action-status" data-status={a.status}>
      {label}
    </span>
  );
}

const showValue = (v: unknown) => {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "object") return "another spot";
  return String(v);
};

/** Shows what undo will do; for each field a person changed since, they choose. */
function UndoDialog({
  proposalId,
  onCancel,
  onConfirm,
}: {
  proposalId: string;
  onCancel: () => void;
  onConfirm: (decisions: Record<string, "revert" | "keep">, postCorrection: boolean) => Promise<void>;
}) {
  const [plan, setPlan] = useState<UndoPlan | null>(null);
  const [correction, setCorrection] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [decisions, setDecisions] = useState<Record<string, "revert" | "keep">>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    agentApi.undoPlan(proposalId).then(setPlan, (err: Error) => setError(err.message));
  }, [proposalId]);
  if (error) return <p className="agent-error">{error}</p>;
  if (!plan) return <p className="proposal-who">Checking what can be undone…</p>;
  const key = (c: { taskId: string; field: string }) => `${c.taskId}:${c.field}`;
  return (
    <div className="undo" data-testid="undo-dialog">
      <p>
        Undo will put back {plan.steps.length} {plan.steps.length === 1 ? "change" : "changes"} the agent made.
      </p>
      {plan.conflicts.length > 0 && (
        <>
          <p>People changed these since. Keep their version, or put back what was there before the agent?</p>
          <ul className="undo-conflicts">
            {plan.conflicts.map((c) => (
              <li key={key(c)} data-testid="undo-conflict">
                <strong>{c.title}</strong> · {c.field === "created" ? "task the agent created" : c.field}
                {c.field !== "created" && (
                  <div className="proposal-who">
                    before: {showValue(c.before)} · agent: {showValue(c.agent)} · now: {showValue(c.current)}
                  </div>
                )}
                <label>
                  <input
                    type="radio"
                    name={key(c)}
                    checked={(decisions[key(c)] ?? "keep") === "keep"}
                    onChange={() => setDecisions({ ...decisions, [key(c)]: "keep" })}
                  />{" "}
                  Keep current
                </label>{" "}
                <label>
                  <input
                    type="radio"
                    name={key(c)}
                    checked={decisions[key(c)] === "revert"}
                    onChange={() => setDecisions({ ...decisions, [key(c)]: "revert" })}
                    data-testid="undo-revert"
                  />{" "}
                  {c.field === "created" ? "Archive it" : "Put back"}
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
      {plan.sent_actions.length > 0 && (
        <>
          <p className="proposal-who">
            Messages already sent ({plan.sent_actions.map((a) => a.target).join(", ")}) can't be unsent. Unsent ones are
            cancelled.
          </p>
          <label className="undo-correction">
            <input
              type="checkbox"
              checked={correction}
              onChange={(e) => setCorrection(e.target.checked)}
              data-testid="undo-correction"
            />{" "}
            Post a correction to {[...new Set(plan.sent_actions.map((a) => a.target))].join(", ")}
          </label>
        </>
      )}
      <div className="proposal-actions">
        <button
          className="approve"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await onConfirm(decisions, plan.sent_actions.length > 0 && correction);
            setBusy(false);
          }}
          data-testid="undo-confirm"
        >
          Undo
        </button>
        <button className="reject" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Outside actions that kept failing. A person can retry them. */
function HoldingQueue({ items, userName, onChange }: { items: OutsideAction[]; userName: string; onChange: () => Promise<void> }) {
  const [confirm, setConfirm] = useState<Record<string, string[]>>({});
  const [error, setError] = useState<string | null>(null);
  const retry = async (id: string, confirmed = false) => {
    setError(null);
    try {
      await agentApi.retry(id, userName, confirmed);
      setConfirm(({ [id]: _, ...rest }) => rest);
    } catch (err) {
      if (err instanceof NeedsConfirmation) setConfirm((c) => ({ ...c, [id]: err.changed }));
      else setError((err as Error).message);
    }
    await onChange();
  };
  if (items.length === 0) return <p className="proposal-who">Nothing is waiting. Messages that keep failing land here.</p>;
  return (
    <ul className="proposals" data-testid="holding-queue">
      {error && <p className="agent-error">{error}</p>}
      {items.map((a) => (
        <li key={a.id} className="proposal proposal-failed" data-testid="held-item">
          <div className="proposal-head">
            <span className="proposal-status">Message to {a.target}</span>
            <span className="proposal-who">{a.attempts} tries</span>
          </div>
          <p className="outside-text">{a.text}</p>
          {a.errors.length > 0 && <p className="agent-error">Last error: {a.errors.at(-1)?.error}</p>}
          {a.proposal_summary && <p className="proposal-who">From: {a.proposal_summary}</p>}
          {confirm[a.id] ? (
            <div className="stale" data-testid="retry-confirm">
              <strong>These tasks changed since the message was approved:</strong>
              <ul>
                {(confirm[a.id] ?? []).map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
              <div className="proposal-actions">
                <button className="approve" onClick={() => retry(a.id, true)} data-testid="retry-anyway">
                  Send anyway
                </button>
                <button className="reject" onClick={() => setConfirm(({ [a.id]: _, ...rest }) => rest)}>
                  Keep holding
                </button>
              </div>
            </div>
          ) : (
            <div className="proposal-actions">
              <button className="approve" onClick={() => retry(a.id)} data-testid="retry">
                Retry
              </button>
            </div>
          )}
        </li>
      ))}
    </ul>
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

function ChangeRow({
  change: c,
  picked,
  onToggle,
}: {
  change: PreviewChange;
  /** undefined: not pickable (not pending, or only one change). */
  picked?: boolean;
  onToggle?: () => void;
}) {
  const title = (c.after ?? c.before)!.title;
  return (
    <li className={`change change-${c.kind}${picked === false ? " change-unpicked" : ""}`}>
      <div className="change-head">
        {picked !== undefined && (
          <input
            type="checkbox"
            className="change-pick"
            checked={picked}
            onChange={onToggle}
            data-testid="change-select"
            aria-label={`Include: ${title}`}
          />
        )}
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
  "proposal.stale": "sent back a proposal because the board changed",
  "proposal.cancelled": "cancelled a proposal that no longer fits",
  "proposal.unconfirmed": "couldn't confirm a proposal yet",
  "proposal.undone": "undid a proposal",
  "proposal.undo_interrupted": "found an interrupted undo; nothing was undone",
  "outbox.cancelled": "cancelled a message after undo",
  "outbox.sent": "sent a message",
  "outbox.dead": "moved a message to the holding queue",
  "outbox.retried": "retried a held message",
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
