# Tandem

A shared, offline-friendly task board where AI agents work alongside people, but can never act without permission.

The agent never edits the live board. It works on a copy, submits a proposal with a before/after preview, a rule checker written in plain code vets it, a person approves it, and it is re-checked if the board changed in the meantime. Every agent change can be undone without touching what people did.

> **Status: weeks 3-4.** The shared board works live and offline. An agent can be asked for help; it works on a private copy of the board and its changes reach the board only when a person approves them. The rule checker (week 5) and re-checking stale proposals (week 6) come next.

## Layout

| Path | What |
|---|---|
| `packages/board` | Yjs board schema and the typed helpers that every mutation goes through |
| `apps/sync` | Hocuspocus sync server, persists boards to Postgres |
| `apps/web` | React board UI with an IndexedDB offline copy, presence, and the disconnect button |
| `services/agent` | FastAPI agent service: forks the board, runs the agent, stores proposals |
| `e2e` | Playwright tests: two browsers, offline edits, convergence, agent approval |

## Board model

One Y.Doc per board. `columns` and `tasks` are Y.Maps keyed by stable ID. Each task is a Y.Map with `title`, `description` (Y.Text), `columnId`, `order`, `assignee` and `archived`. Ordering uses fractional-index strings instead of a Y.Array, because Yjs has no native move, and concurrent array moves duplicate items.

Every mutation takes an `origin` (`user:<name>`, later `agent:<proposalId>`) so changes can be attributed. New boards are seeded on the server, never in the browser, so two offline browsers can't each create their own set of columns.

## How an agent proposal works

1. Someone asks the agent for help in the side panel.
2. The agent service gets a snapshot of the live board from the sync server and gives the agent a private copy (`services/agent/app/fork.py`). The agent can read the board and propose creates, moves, edits and archives. Each edit is recorded as a semantic op (`packages/board/src/proposal.ts`), with a before/after preview.
3. The proposal waits for a person. Approve or reject; the database accepts only the first decision.
4. On approval, the sync server applies the ops to the live board in one transaction. If a task the proposal touches was archived or deleted meanwhile, nothing is applied and the proposal says why.

Hard limits on agent steps and changes per proposal are enforced in code. Task text is treated as data, never as instructions.

The agent has two planners. `AGENT_PLANNER=claude` uses Claude (`claude-opus-5-5`) through the Anthropic SDK. `AGENT_PLANNER=demo`, the default, is a deterministic stand-in that splits each task in "In progress" in two and shares the parts out. It needs no API key and is what the e2e tests use.

## Running it

```sh
docker compose up -d          # Postgres and Redis
cp .env.example .env
npm install
DATABASE_URL=postgres://tandem:tandem@localhost:5432/tandem npm run start -w @tandem/sync
npm run dev -w @tandem/web    # http://localhost:5173/?board=demo

# Agent service (another terminal)
cd services/agent
python -m venv .venv && . .venv/bin/activate && pip install -e '.[dev]'
uvicorn app.main:app_from_env --factory --port 8000
# To use Claude instead of the demo planner:
#   ant auth login   # or set ANTHROPIC_API_KEY
#   AGENT_PLANNER=claude uvicorn app.main:app_from_env --factory --port 8000
```

Set `DATABASE_URL` for the agent service too if you want proposals kept in Postgres; without it they live in memory.

Without `DATABASE_URL` the sync server keeps boards in memory, which is fine for quick hacking. New boards start with a few example tasks; set `STARTER_TASKS=off` for empty ones.

Open the board in two browser profiles, press **Disconnect** in one, edit in both, then **Reconnect**.

## Tests

```sh
npm test                                  # board unit tests (vitest)
npx playwright install chromium && npm run e2e   # starts its own servers (needs the agent deps installed); stop yours first
cd services/agent && pip install -e '.[dev]' && pytest
```

If Playwright can't download its browser, point it at an installed Chrome with `PW_CHROME_PATH=/usr/bin/google-chrome npm run e2e`. If the agent's Python isn't `python` on your PATH, set `AGENT_PYTHON=services/agent/.venv/bin/python` (or similar).
