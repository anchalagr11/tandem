# Tandem

A shared, offline-friendly task board where AI agents work alongside people, but can never act without permission.

The agent never edits the live board. It works on a copy, submits a proposal with a before/after preview, a rule checker written in plain code vets it, a person approves it, and it is re-checked if the board changed in the meantime. Every agent change can be undone without touching what people did.

> **Status: weeks 1-2.** The shared board works live and offline, with presence and a disconnect button. The agent comes next.

## Layout

| Path | What |
|---|---|
| `packages/board` | Yjs board schema and the typed helpers that every mutation goes through |
| `apps/sync` | Hocuspocus sync server, persists boards to Postgres |
| `apps/web` | React board UI with an IndexedDB offline copy, presence, and the disconnect button |
| `services/agent` | FastAPI agent and rules service (stub for now) |
| `e2e` | Playwright tests: two browsers, offline edits, convergence |

## Board model

One Y.Doc per board. `columns` and `tasks` are Y.Maps keyed by stable ID. Each task is a Y.Map with `title`, `description` (Y.Text), `columnId`, `order`, `assignee` and `archived`. Ordering uses fractional-index strings instead of a Y.Array, because Yjs has no native move, and concurrent array moves duplicate items.

Every mutation takes an `origin` (`user:<name>`, later `agent:<proposalId>`) so changes can be attributed. New boards are seeded on the server, never in the browser, so two offline browsers can't each create their own set of columns.

## Running it

```sh
docker compose up -d          # Postgres and Redis
cp .env.example .env
npm install
DATABASE_URL=postgres://tandem:tandem@localhost:5432/tandem npm run start -w @tandem/sync
npm run dev -w @tandem/web    # http://localhost:5173/?board=demo
```

Without `DATABASE_URL` the sync server keeps boards in memory, which is fine for quick hacking. New boards start with a few example tasks; set `STARTER_TASKS=off` for empty ones.

Open the board in two browser profiles, press **Disconnect** in one, edit in both, then **Reconnect**.

## Tests

```sh
npm test                                  # board unit tests (vitest)
npx playwright install chromium && npm run e2e   # starts its own servers; stop yours first
cd services/agent && pip install -e '.[dev]' && pytest
```

If Playwright can't download its browser, point it at an installed Chrome with `PW_CHROME_PATH=/usr/bin/google-chrome npm run e2e`.
