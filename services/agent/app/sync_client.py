"""Talks to the sync server's internal API (see apps/sync/src/internal.ts)."""

from __future__ import annotations

from typing import Any, Protocol

import httpx


class ApplyConflict(Exception):
    def __init__(self, message: str, op_index: int | None):
        super().__init__(message)
        self.op_index = op_index


class PolicyRejected(Exception):
    """The sync server's own rule check refused the proposal."""

    def __init__(self, violations: list[dict[str, Any]]):
        super().__init__(f"{len(violations)} rule violations")
        self.violations = violations


class SyncClient(Protocol):
    def snapshot(self, board: str) -> dict[str, Any]: ...
    def apply(
        self, board: str, proposal_id: str, ops: list[dict[str, Any]], requested_by: str | None = None
    ) -> dict[str, str]: ...


class HttpSyncClient:
    def __init__(self, base_url: str, secret: str) -> None:
        self.http = httpx.Client(base_url=base_url, headers={"x-tandem-secret": secret}, timeout=10)

    def snapshot(self, board: str) -> dict[str, Any]:
        r = self.http.post("/internal/snapshot", json={"board": board})
        r.raise_for_status()
        return r.json()["board"]

    def apply(
        self, board: str, proposal_id: str, ops: list[dict[str, Any]], requested_by: str | None = None
    ) -> dict[str, str]:
        r = self.http.post(
            "/internal/apply",
            json={"board": board, "proposalId": proposal_id, "ops": ops, "requestedBy": requested_by},
        )
        if r.status_code == 422:
            raise PolicyRejected(r.json().get("violations", []))
        if r.status_code == 409:
            body = r.json()
            raise ApplyConflict(body.get("error", "conflict"), body.get("opIndex"))
        r.raise_for_status()
        return r.json()["created"]
