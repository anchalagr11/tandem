"""Agent + rules service.

Stub for weeks 1-2. In weeks 3-5 this service will:
  * fork a board's Yjs doc (pycrdt) and let the agent edit the fork,
  * turn the agent's edits into a proposal (semantic ops + before/after preview),
  * run the deterministic rule checker,
  * manage proposal state in Postgres.
The agent never writes to the live board from here.
"""

from fastapi import FastAPI

app = FastAPI(title="Tandem agent service")


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
