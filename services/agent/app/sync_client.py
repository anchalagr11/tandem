"""Talks to the sync server's internal API (see apps/sync/src/internal.ts)."""

from __future__ import annotations

from typing import Any, Protocol

import httpx


class ApplyConflict(Exception):
    def __init__(self, message: str, op_index: int | None):
        super().__init__(message)
        self.op_index = op_index


class StaleBoard(Exception):
    """Tasks the proposal touches changed on the live board since the agent planned."""

    def __init__(self, changed: list[str]):
        super().__init__(f"{len(changed)} tasks changed since the agent planned")
        self.changed = changed


class PolicyRejected(Exception):
    """The sync server's own rule check refused the proposal."""

    def __init__(self, violations: list[dict[str, Any]]):
        super().__init__(f"{len(violations)} rule violations")
        self.violations = violations


class SyncClient(Protocol):
    def snapshot(self, board: str) -> dict[str, Any]: ...
    def apply(
        self,
        board: str,
        proposal_id: str,
        ops: list[dict[str, Any]],
        requested_by: str | None = None,
        expected_fingerprints: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """Returns {created, receipt, alreadyApplied}. Raises StaleBoard, ApplyConflict or PolicyRejected."""
        ...
    def undo(
        self, board: str, proposal_id: str, decisions: dict[str, str] | None = None, dry_run: bool = False
    ) -> dict[str, Any]: ...
    def fingerprints(self, board: str, ids: list[str]) -> dict[str, str | None]: ...


class UndoRefused(Exception):
    def __init__(self, message: str, status: int):
        super().__init__(message)
        self.status = status


class HttpSyncClient:
    def __init__(self, base_url: str, secret: str) -> None:
        self.http = httpx.Client(base_url=base_url, headers={"x-tandem-secret": secret}, timeout=10)

    def snapshot(self, board: str) -> dict[str, Any]:
        r = self.http.post("/internal/snapshot", json={"board": board})
        r.raise_for_status()
        return r.json()["board"]

    def apply(
        self,
        board: str,
        proposal_id: str,
        ops: list[dict[str, Any]],
        requested_by: str | None = None,
        expected_fingerprints: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        r = self.http.post(
            "/internal/apply",
            json={
                "board": board,
                "proposalId": proposal_id,
                "ops": ops,
                "requestedBy": requested_by,
                "expectedFingerprints": expected_fingerprints or {},
            },
        )
        if r.status_code == 422:
            raise PolicyRejected(r.json().get("violations", []))
        if r.status_code == 409:
            body = r.json()
            if body.get("kind") == "stale":
                raise StaleBoard(body.get("changed", []))
            raise ApplyConflict(body.get("error", "conflict"), body.get("opIndex"))
        r.raise_for_status()
        return r.json()

    def undo(
        self, board: str, proposal_id: str, decisions: dict[str, str] | None = None, dry_run: bool = False
    ) -> dict[str, Any]:
        r = self.http.post(
            "/internal/undo",
            json={"board": board, "proposalId": proposal_id, "decisions": decisions or {}, "dryRun": dry_run},
        )
        if r.status_code in (404, 409):
            raise UndoRefused(r.json().get("error", "cannot undo"), r.status_code)
        r.raise_for_status()
        return r.json()

    def fingerprints(self, board: str, ids: list[str]) -> dict[str, str | None]:
        r = self.http.post("/internal/tasks", json={"board": board, "ids": ids})
        r.raise_for_status()
        return r.json()["fingerprints"]
