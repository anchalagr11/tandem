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
    "violations", "usage",
)
UPDATABLE = {"status", "summary", "ops", "preview", "base_fingerprints", "error", "finished_at", "violations", "usage"}
JSON_FIELDS = {"ops", "preview", "base_fingerprints", "violations", "usage", "details"}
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


class MemoryStore:
    def __init__(self) -> None:
        self._rows: dict[str, Proposal] = {}
        self._disabled: set[str] = set()
        self._audit: list[dict[str, Any]] = []
        self._lock = threading.Lock()

    def create(self, board: str, request: str, requested_by: str, planner: str) -> Proposal:
        row: Proposal = {f: None for f in FIELDS}
        row.update(
            id=str(uuid.uuid4()), board=board, request=request, requested_by=requested_by, planner=planner,
            status="drafting", ops=[], preview=[], base_fingerprints={}, violations=[], usage={}, created_at=_now(),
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
