"""Proposal storage. Postgres in real use; an in-memory store for tests and
for running without a database.

The one rule that matters for safety: a decision is a compare-and-set from
`pending`. If two people approve and reject at once, the first wins and the
second is told it was already decided."""

from __future__ import annotations

import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Protocol

FIELDS = (
    "id", "board", "request", "requested_by", "planner", "status", "summary", "ops", "preview",
    "base_fingerprints", "error", "decided_by", "created_at", "decided_at", "finished_at",
    "violations", "usage", "revision", "stale_changes", "receipt", "undone_by", "undone_at", "skipped",
)
UPDATABLE = {
    "status", "summary", "ops", "preview", "base_fingerprints", "error", "finished_at", "violations", "usage",
    "revision", "stale_changes", "receipt", "decided_by", "decided_at", "undone_by", "undone_at", "skipped",
}
JSON_FIELDS = {"ops", "preview", "base_fingerprints", "violations", "usage", "details", "stale_changes", "receipt",
               "skipped", "payload", "errors"}
OUTBOX_FIELDS = (
    "id", "board", "proposal_id", "idx", "kind", "target", "payload", "idempotency_key", "status", "attempts",
    "next_attempt_at", "errors", "created_at", "updated_at", "sent_at",
)
OUTBOX_UPDATABLE = {"status", "attempts", "next_attempt_at", "errors", "sent_at"}
AUDIT_FIELDS = ("id", "at", "board", "actor", "action", "proposal_id", "details")

Proposal = dict[str, Any]


class BoardBusy(Exception):
    """The agent is already drafting a proposal for this board."""


def _now() -> datetime:
    return datetime.now(timezone.utc)


class Store(Protocol):
    def create(self, board: str, request: str, requested_by: str, planner: str) -> Proposal:
        """Create a proposal in `drafting`. Raises BoardBusy if one is already drafting for the board."""
        ...
    def get(self, proposal_id: str) -> Proposal | None: ...
    def list(self, board: str, limit: int = 20) -> list[Proposal]: ...
    def update(self, proposal_id: str, **fields: Any) -> None: ...
    def decide(self, proposal_id: str, to_status: str, by: str) -> Proposal | None:
        """Move pending -> to_status. Returns the proposal, or None if it wasn't pending."""
        ...

    def agent_enabled(self, board: str) -> bool: ...
    def set_agent_enabled(self, board: str, enabled: bool, by: str) -> None: ...

    def audit(self, board: str, actor: str, action: str, proposal_id: str | None = None, **details: Any) -> None:
        """Append one entry to the audit log. Entries are never changed or removed."""
        ...

    def audit_list(self, board: str, limit: int = 100) -> list[dict[str, Any]]: ...

    def transition(self, proposal_id: str, from_status: str, **fields: Any) -> Proposal | None:
        """Compare-and-set: apply fields only if the status is still from_status."""
        ...

    def by_status(self, status: str) -> list[Proposal]: ...

    def count_recent(self, board: str, seconds: float) -> int:
        """How many agent requests this board made in the last `seconds`."""
        ...

    # ---- outbox -----------------------------------------------------------
    def outbox_enqueue(self, board: str, proposal_id: str, items: list[dict[str, Any]]) -> None:
        """items: {idx, kind, target, payload}. Re-enqueueing the same idx is a no-op."""
        ...
    def outbox_claim(self, now: datetime, limit: int = 10) -> list[dict[str, Any]]:
        """Move due pending items to sending and return them. Each item is claimed by one worker."""
        ...
    def outbox_update(self, item_id: str, **fields: Any) -> None: ...
    def outbox_get(self, item_id: str) -> dict[str, Any] | None: ...
    def outbox_list(self, board: str, status: str | None = None, limit: int = 100) -> list[dict[str, Any]]: ...
    def outbox_for_proposals(self, proposal_ids: list[str]) -> dict[str, list[dict[str, Any]]]: ...
    def outbox_requeue(self, item_id: str) -> dict[str, Any] | None:
        """dead -> pending, for a person's retry. None if it wasn't dead."""
        ...
    def outbox_cancel(self, proposal_id: str) -> int:
        """Cancel a proposal's unsent messages (pending or dead), not its
        corrections, which are meant to go out after an undo. Returns how many."""
        ...
    def outbox_reset_stuck(self) -> int:
        """Items left in `sending` by a crash go back to pending. Safe: receivers dedupe on the key."""
        ...


def _outbox_row(board: str, proposal_id: str, item: dict[str, Any]) -> dict[str, Any]:
    now = _now()
    return {
        "id": str(uuid.uuid4()), "board": board, "proposal_id": proposal_id, "idx": item["idx"],
        "kind": item["kind"], "target": item["target"], "payload": item["payload"],
        "idempotency_key": f"{proposal_id}:{item['idx']}", "status": "pending", "attempts": 0,
        "next_attempt_at": now, "errors": [], "created_at": now, "updated_at": now, "sent_at": None,
    }


class MemoryStore:
    def __init__(self) -> None:
        self._rows: dict[str, Proposal] = {}
        self._disabled: set[str] = set()
        self._audit: list[dict[str, Any]] = []
        self._outbox: dict[str, dict[str, Any]] = {}
        self._lock = threading.Lock()

    def create(self, board: str, request: str, requested_by: str, planner: str) -> Proposal:
        row: Proposal = {f: None for f in FIELDS}
        row.update(
            id=str(uuid.uuid4()), board=board, request=request, requested_by=requested_by, planner=planner,
            status="drafting", ops=[], preview=[], base_fingerprints={}, violations=[], usage={}, created_at=_now(),
            revision=1, stale_changes=[], skipped=[],
        )
        with self._lock:
            if any(r["board"] == board and r["status"] == "drafting" for r in self._rows.values()):
                raise BoardBusy(board)
            self._rows[row["id"]] = row
        return dict(row)

    def get(self, proposal_id: str) -> Proposal | None:
        with self._lock:
            row = self._rows.get(proposal_id)
            return dict(row) if row else None

    def list(self, board: str, limit: int = 20) -> list[Proposal]:
        with self._lock:
            rows = [dict(r) for r in self._rows.values() if r["board"] == board]
        return sorted(rows, key=lambda r: r["created_at"], reverse=True)[:limit]

    def update(self, proposal_id: str, **fields: Any) -> None:
        assert set(fields) <= UPDATABLE, fields
        with self._lock:
            self._rows[proposal_id].update(fields)

    def decide(self, proposal_id: str, to_status: str, by: str) -> Proposal | None:
        with self._lock:
            row = self._rows.get(proposal_id)
            if not row or row["status"] != "pending":
                return None
            row.update(status=to_status, decided_by=by, decided_at=_now())
            return dict(row)

    def agent_enabled(self, board: str) -> bool:
        with self._lock:
            return board not in self._disabled

    def set_agent_enabled(self, board: str, enabled: bool, by: str) -> None:
        with self._lock:
            (self._disabled.discard if enabled else self._disabled.add)(board)

    def audit(self, board: str, actor: str, action: str, proposal_id: str | None = None, **details: Any) -> None:
        with self._lock:
            self._audit.append(
                {"id": len(self._audit) + 1, "at": _now(), "board": board, "actor": actor, "action": action,
                 "proposal_id": proposal_id, "details": details}
            )

    def audit_list(self, board: str, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            rows = [dict(r) for r in self._audit if r["board"] == board]
        return list(reversed(rows))[:limit]

    def transition(self, proposal_id: str, from_status: str, **fields: Any) -> Proposal | None:
        assert set(fields) <= UPDATABLE, fields
        with self._lock:
            row = self._rows.get(proposal_id)
            if not row or row["status"] != from_status:
                return None
            row.update(fields)
            return dict(row)

    def by_status(self, status: str) -> list[Proposal]:
        with self._lock:
            return [dict(r) for r in self._rows.values() if r["status"] == status]

    def count_recent(self, board: str, seconds: float) -> int:
        cutoff = _now().timestamp() - seconds
        with self._lock:
            return sum(1 for r in self._rows.values() if r["board"] == board and r["created_at"].timestamp() >= cutoff)

    def outbox_enqueue(self, board: str, proposal_id: str, items: list[dict[str, Any]]) -> None:
        with self._lock:
            keys = {r["idempotency_key"] for r in self._outbox.values()}
            for item in items:
                row = _outbox_row(board, proposal_id, item)
                if row["idempotency_key"] not in keys:
                    self._outbox[row["id"]] = row

    def outbox_claim(self, now: datetime, limit: int = 10) -> list[dict[str, Any]]:
        with self._lock:
            due = sorted(
                (r for r in self._outbox.values() if r["status"] == "pending" and r["next_attempt_at"] <= now),
                key=lambda r: r["next_attempt_at"],
            )[:limit]
            for r in due:
                r.update(status="sending", updated_at=_now())
            return [dict(r) for r in due]

    def outbox_update(self, item_id: str, **fields: Any) -> None:
        assert set(fields) <= OUTBOX_UPDATABLE, fields
        with self._lock:
            self._outbox[item_id].update(fields, updated_at=_now())

    def outbox_get(self, item_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._outbox.get(item_id)
            return dict(row) if row else None

    def outbox_list(self, board: str, status: str | None = None, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            rows = [dict(r) for r in self._outbox.values()
                    if r["board"] == board and (status is None or r["status"] == status)]
        return sorted(rows, key=lambda r: r["created_at"], reverse=True)[:limit]

    def outbox_for_proposals(self, proposal_ids: list[str]) -> dict[str, list[dict[str, Any]]]:
        out: dict[str, list[dict[str, Any]]] = {pid: [] for pid in proposal_ids}
        with self._lock:
            for r in self._outbox.values():
                if r["proposal_id"] in out:
                    out[r["proposal_id"]].append(dict(r))
        for rows in out.values():
            rows.sort(key=lambda r: r["idx"])
        return out

    def outbox_requeue(self, item_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._outbox.get(item_id)
            if not row or row["status"] != "dead":
                return None
            row.update(status="pending", attempts=0, next_attempt_at=_now(), updated_at=_now())
            return dict(row)

    def outbox_cancel(self, proposal_id: str) -> int:
        n = 0
        with self._lock:
            for r in self._outbox.values():
                if r["proposal_id"] == proposal_id and r["status"] in ("pending", "dead") and r["kind"] != "correction":
                    r.update(status="cancelled", updated_at=_now())
                    n += 1
        return n

    def outbox_reset_stuck(self) -> int:
        n = 0
        with self._lock:
            for r in self._outbox.values():
                if r["status"] == "sending":
                    r.update(status="pending", updated_at=_now())
                    n += 1
        return n


class PostgresStore:
    def __init__(self, url: str) -> None:
        from psycopg.types.json import Jsonb
        from psycopg_pool import ConnectionPool  # type: ignore[import-not-found]

        self._Jsonb = Jsonb
        self.pool = ConnectionPool(url, min_size=1, max_size=5, kwargs={"autocommit": True}, open=True)
        migrations = Path(__file__).resolve().parent.parent / "migrations"
        with self.pool.connection() as conn:
            for f in sorted(migrations.glob("*.sql")):
                conn.execute(f.read_text())

    def _row(self, cur_row: tuple[Any, ...] | None) -> Proposal | None:
        if cur_row is None:
            return None
        row = dict(zip(FIELDS, cur_row))
        row["id"] = str(row["id"])
        return row

    def _wrap(self, key: str, value: Any) -> Any:
        return self._Jsonb(value) if key in JSON_FIELDS else value

    def create(self, board: str, request: str, requested_by: str, planner: str) -> Proposal:
        from psycopg.errors import UniqueViolation

        pid = str(uuid.uuid4())
        with self.pool.connection() as conn:
            try:
                row = conn.execute(
                    f"INSERT INTO proposals (id, board, request, requested_by, planner, status) "
                    f"VALUES (%s, %s, %s, %s, %s, 'drafting') RETURNING {', '.join(FIELDS)}",
                    (pid, board, request, requested_by, planner),
                ).fetchone()
            except UniqueViolation as exc:  # proposals_one_draft_per_board
                raise BoardBusy(board) from exc
        return self._row(row)  # type: ignore[return-value]

    def get(self, proposal_id: str) -> Proposal | None:
        try:
            uuid.UUID(proposal_id)
        except ValueError:
            return None
        with self.pool.connection() as conn:
            return self._row(conn.execute(f"SELECT {', '.join(FIELDS)} FROM proposals WHERE id = %s", (proposal_id,)).fetchone())

    def list(self, board: str, limit: int = 20) -> list[Proposal]:
        with self.pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {', '.join(FIELDS)} FROM proposals WHERE board = %s ORDER BY created_at DESC LIMIT %s",
                (board, limit),
            ).fetchall()
        return [self._row(r) for r in rows]  # type: ignore[misc]

    def update(self, proposal_id: str, **fields: Any) -> None:
        assert set(fields) <= UPDATABLE, fields
        sets = ", ".join(f"{k} = %s" for k in fields)
        with self.pool.connection() as conn:
            conn.execute(
                f"UPDATE proposals SET {sets} WHERE id = %s",
                (*[self._wrap(k, v) for k, v in fields.items()], proposal_id),
            )

    def decide(self, proposal_id: str, to_status: str, by: str) -> Proposal | None:
        with self.pool.connection() as conn:
            row = conn.execute(
                f"UPDATE proposals SET status = %s, decided_by = %s, decided_at = now() "
                f"WHERE id = %s AND status = 'pending' RETURNING {', '.join(FIELDS)}",
                (to_status, by, proposal_id),
            ).fetchone()
        return self._row(row)

    def agent_enabled(self, board: str) -> bool:
        with self.pool.connection() as conn:
            row = conn.execute("SELECT agent_enabled FROM board_settings WHERE board = %s", (board,)).fetchone()
        return True if row is None else bool(row[0])

    def set_agent_enabled(self, board: str, enabled: bool, by: str) -> None:
        with self.pool.connection() as conn:
            conn.execute(
                "INSERT INTO board_settings (board, agent_enabled, updated_by) VALUES (%s, %s, %s) "
                "ON CONFLICT (board) DO UPDATE SET agent_enabled = EXCLUDED.agent_enabled, "
                "updated_by = EXCLUDED.updated_by, updated_at = now()",
                (board, enabled, by),
            )

    def audit(self, board: str, actor: str, action: str, proposal_id: str | None = None, **details: Any) -> None:
        with self.pool.connection() as conn:
            conn.execute(
                "INSERT INTO audit_log (board, actor, action, proposal_id, details) VALUES (%s, %s, %s, %s, %s)",
                (board, actor, action, proposal_id, self._Jsonb(details)),
            )

    def audit_list(self, board: str, limit: int = 100) -> list[dict[str, Any]]:
        with self.pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {', '.join(AUDIT_FIELDS)} FROM audit_log WHERE board = %s ORDER BY id DESC LIMIT %s",
                (board, limit),
            ).fetchall()
        out = [dict(zip(AUDIT_FIELDS, r)) for r in rows]
        for r in out:
            r["proposal_id"] = str(r["proposal_id"]) if r["proposal_id"] else None
        return out

    def transition(self, proposal_id: str, from_status: str, **fields: Any) -> Proposal | None:
        assert set(fields) <= UPDATABLE, fields
        sets = ", ".join(f"{k} = %s" for k in fields)
        with self.pool.connection() as conn:
            row = conn.execute(
                f"UPDATE proposals SET {sets} WHERE id = %s AND status = %s RETURNING {', '.join(FIELDS)}",
                (*[self._wrap(k, v) for k, v in fields.items()], proposal_id, from_status),
            ).fetchone()
        return self._row(row)

    def by_status(self, status: str) -> list[Proposal]:
        with self.pool.connection() as conn:
            rows = conn.execute(f"SELECT {', '.join(FIELDS)} FROM proposals WHERE status = %s", (status,)).fetchall()
        return [self._row(r) for r in rows]  # type: ignore[misc]

    def count_recent(self, board: str, seconds: float) -> int:
        with self.pool.connection() as conn:
            row = conn.execute(
                "SELECT count(*) FROM proposals WHERE board = %s AND created_at >= now() - make_interval(secs => %s)",
                (board, seconds),
            ).fetchone()
        return int(row[0])  # type: ignore[index]

    # ---- outbox -----------------------------------------------------------

    _OB = ", ".join(OUTBOX_FIELDS)

    def _ob(self, r: tuple[Any, ...] | None) -> dict[str, Any] | None:
        if r is None:
            return None
        row = dict(zip(OUTBOX_FIELDS, r))
        row["id"], row["proposal_id"] = str(row["id"]), str(row["proposal_id"])
        return row

    def outbox_enqueue(self, board: str, proposal_id: str, items: list[dict[str, Any]]) -> None:
        with self.pool.connection() as conn:
            for item in items:
                row = _outbox_row(board, proposal_id, item)
                conn.execute(
                    "INSERT INTO outbox (id, board, proposal_id, idx, kind, target, payload, idempotency_key, status) "
                    "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 'pending') ON CONFLICT (idempotency_key) DO NOTHING",
                    (row["id"], board, proposal_id, row["idx"], row["kind"], row["target"],
                     self._Jsonb(row["payload"]), row["idempotency_key"]),
                )

    def outbox_claim(self, now: datetime, limit: int = 10) -> list[dict[str, Any]]:
        with self.pool.connection() as conn:
            rows = conn.execute(
                f"UPDATE outbox SET status = 'sending', updated_at = now() WHERE id IN ("
                f"  SELECT id FROM outbox WHERE status = 'pending' AND next_attempt_at <= %s"
                f"  ORDER BY next_attempt_at LIMIT %s FOR UPDATE SKIP LOCKED"
                f") RETURNING {self._OB}",
                (now, limit),
            ).fetchall()
        return [self._ob(r) for r in rows]  # type: ignore[misc]

    def outbox_update(self, item_id: str, **fields: Any) -> None:
        assert set(fields) <= OUTBOX_UPDATABLE, fields
        sets = ", ".join(f"{k} = %s" for k in fields)
        with self.pool.connection() as conn:
            conn.execute(
                f"UPDATE outbox SET {sets}, updated_at = now() WHERE id = %s",
                (*[self._wrap(k, v) for k, v in fields.items()], item_id),
            )

    def outbox_get(self, item_id: str) -> dict[str, Any] | None:
        try:
            uuid.UUID(item_id)
        except ValueError:
            return None
        with self.pool.connection() as conn:
            return self._ob(conn.execute(f"SELECT {self._OB} FROM outbox WHERE id = %s", (item_id,)).fetchone())

    def outbox_list(self, board: str, status: str | None = None, limit: int = 100) -> list[dict[str, Any]]:
        with self.pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {self._OB} FROM outbox WHERE board = %s AND (%s::text IS NULL OR status = %s) "
                f"ORDER BY created_at DESC LIMIT %s",
                (board, status, status, limit),
            ).fetchall()
        return [self._ob(r) for r in rows]  # type: ignore[misc]

    def outbox_for_proposals(self, proposal_ids: list[str]) -> dict[str, list[dict[str, Any]]]:
        out: dict[str, list[dict[str, Any]]] = {pid: [] for pid in proposal_ids}
        if not proposal_ids:
            return out
        with self.pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {self._OB} FROM outbox WHERE proposal_id = ANY(%s::uuid[]) ORDER BY idx",
                (proposal_ids,),
            ).fetchall()
        for r in rows:
            row = self._ob(r)
            out[row["proposal_id"]].append(row)  # type: ignore[index]
        return out

    def outbox_requeue(self, item_id: str) -> dict[str, Any] | None:
        with self.pool.connection() as conn:
            return self._ob(conn.execute(
                f"UPDATE outbox SET status = 'pending', attempts = 0, next_attempt_at = now(), updated_at = now() "
                f"WHERE id = %s AND status = 'dead' RETURNING {self._OB}",
                (item_id,),
            ).fetchone())

    def outbox_cancel(self, proposal_id: str) -> int:
        with self.pool.connection() as conn:
            cur = conn.execute(
                "UPDATE outbox SET status = 'cancelled', updated_at = now() "
                "WHERE proposal_id = %s AND status IN ('pending', 'dead') AND kind <> 'correction'",
                (proposal_id,),
            )
            return cur.rowcount

    def outbox_reset_stuck(self) -> int:
        with self.pool.connection() as conn:
            return conn.execute(
                "UPDATE outbox SET status = 'pending', updated_at = now() WHERE status = 'sending'"
            ).rowcount
