"""Sends approved outside actions (messages to team channels) with retries.

The board change and the outside action can't be one transaction, so the
service uses an outbox: once the sync server has applied a proposal, each of
its outside actions is written to the outbox table, and this worker sends
them. Every attempt carries the same Idempotency-Key (proposal id + action
index), so a receiver that saw an earlier attempt can drop the repeat.

A failed attempt is retried with exponential backoff and jitter. After
`max_attempts` the item is `dead`: it waits in the holding queue until a
person retries it from the board.

Only the service holds the target URLs (WEBHOOK_TARGETS); the agent and the
browser only ever see target names.
"""

from __future__ import annotations

import logging
import random
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Protocol

import httpx

from .store import Store

log = logging.getLogger("tandem.outbox")


class SendError(Exception):
    pass


class Sender(Protocol):
    def send(self, url: str, payload: dict[str, Any], idempotency_key: str) -> None:
        """Deliver one message. Raises SendError on failure."""
        ...


class HttpSender:
    def __init__(self, timeout: float = 5.0) -> None:
        self.http = httpx.Client(timeout=timeout)

    def send(self, url: str, payload: dict[str, Any], idempotency_key: str) -> None:
        try:
            r = self.http.post(url, json=payload, headers={"Idempotency-Key": idempotency_key})
        except httpx.HTTPError as exc:
            raise SendError(f"{type(exc).__name__}: {exc}") from exc
        if r.status_code >= 300:
            raise SendError(f"HTTP {r.status_code}: {r.text[:200]}")


def parse_targets(raw: str | None) -> dict[str, str]:
    """WEBHOOK_TARGETS="team-chat=https://...,ops=https://..." -> {name: url}."""
    out: dict[str, str] = {}
    for part in (raw or "").split(","):
        name, _, url = part.strip().partition("=")
        if name and url:
            out[name.strip()] = url.strip()
    return out


def _now() -> datetime:
    return datetime.now(timezone.utc)


class OutboxWorker:
    def __init__(
        self,
        store: Store,
        targets: dict[str, str],
        sender: Sender,
        max_attempts: int = 5,
        base_delay: float = 2.0,
        max_delay: float = 300.0,
        poll_interval: float = 0.5,
        rng: Callable[[], float] = random.random,
    ) -> None:
        self.store = store
        self.targets = targets
        self.sender = sender
        self.max_attempts = max_attempts
        self.base_delay = base_delay
        self.max_delay = max_delay
        self.poll_interval = poll_interval
        self.rng = rng
        self.on_tick: Callable[[], None] | None = None  # e.g. finishing half-applied proposals
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def backoff(self, attempt: int) -> float:
        """Seconds to wait after the given failed attempt (1-based): exponential, capped, with jitter."""
        delay = min(self.max_delay, self.base_delay * 2 ** (attempt - 1))
        return delay * (0.5 + self.rng() / 2)

    def run_once(self, now: datetime | None = None) -> int:
        """Send every due item once. Returns how many were attempted."""
        now = now or _now()
        items = self.store.outbox_claim(now)
        for item in items:
            self._attempt(item, now)
        return len(items)

    def _attempt(self, item: dict[str, Any], now: datetime) -> None:
        # A message belongs to an applied proposal. Check right before sending,
        # so an undo that started after this item was claimed still stops it.
        proposal = self.store.get(item["proposal_id"])
        status = proposal["status"] if proposal else None
        # Queued just before the proposal is marked applied, or an undo is
        # running: wait for that to settle. Not counted as an attempt.
        if status in ("applying", "undoing"):
            self.store.outbox_update(item["id"], status="pending",
                                     next_attempt_at=now + timedelta(seconds=self.base_delay))
            return
        # A correction (posted after undo) only makes sense while the proposal
        # stays undone; every other message only while it stays applied.
        if status != ("undone" if item["kind"] == "correction" else "applied"):
            self.store.outbox_update(item["id"], status="cancelled")
            self.store.audit(item["board"], "outbox", "outbox.cancelled", item["proposal_id"],
                             item=item["id"], reason=f"proposal is {status}")
            return
        attempts = item["attempts"] + 1
        url = self.targets.get(item["target"])
        error: str | None = None
        if url is None:
            error = f"No webhook configured for {item['target']!r}."
        else:
            try:
                self.sender.send(url, item["payload"], item["idempotency_key"])
            except SendError as exc:
                error = str(exc)
            except Exception as exc:  # a bug in a sender must not kill the worker
                error = f"{type(exc).__name__}: {exc}"
        if error is None:
            self.store.outbox_update(item["id"], status="sent", attempts=attempts, sent_at=_now())
            self.store.audit(item["board"], "outbox", "outbox.sent", item["proposal_id"],
                             item=item["id"], target=item["target"], attempts=attempts)
            return
        errors = [*item["errors"], {"at": _now().isoformat(), "attempt": attempts, "error": error}][-20:]
        if attempts >= self.max_attempts or url is None:
            self.store.outbox_update(item["id"], status="dead", attempts=attempts, errors=errors)
            self.store.audit(item["board"], "outbox", "outbox.dead", item["proposal_id"],
                             item=item["id"], target=item["target"], attempts=attempts, error=error)
            log.warning("outbox item %s moved to the holding queue: %s", item["id"], error)
        else:
            retry_at = now + timedelta(seconds=self.backoff(attempts))
            self.store.outbox_update(item["id"], status="pending", attempts=attempts, errors=errors,
                                     next_attempt_at=retry_at)

    # ---- background thread ------------------------------------------------

    def wake(self) -> None:
        self._wake.set()

    def start(self) -> None:
        if self._thread:
            return
        stuck = self.store.outbox_reset_stuck()  # one worker per service: anything "sending" was interrupted
        if stuck:
            log.warning("re-queued %d outbox items interrupted mid-send", stuck)
        self._thread = threading.Thread(target=self._loop, name="outbox", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread:
            self._thread.join(timeout=5)
            self._thread = None

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                if self.on_tick:
                    self.on_tick()
                self.run_once()
            except Exception:
                log.exception("outbox tick failed")
            self._wake.wait(self.poll_interval)
            self._wake.clear()
