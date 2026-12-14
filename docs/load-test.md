# Load test: everyone reconnects at once (week 8)

**Result:** with 50 people coming back online together, everyone now has every edit in **1.3 s** instead of **7.1 s**, and presence ("who's online") stalls for **0.4 s** instead of **6.9 s**. The fix is one change in the browser: offline edits are no longer queued and replayed one keystroke at a time.

## The test

[`apps/loadtest`](../apps/loadtest/src/run.ts) starts its own sync server (with Postgres) and runs:

1. 50 clients join one board. Two extra observer clients stay online the whole time.
2. All 50 go offline together, and each makes a big batch of edits: 40 new tasks, 1,500 characters typed into descriptions (one keystroke per change, like a person typing), 20 renames and 20 moves. That is 2,000 new tasks across the board.
3. All 50 reconnect at the same instant, as after a network outage or a server restart.

Throughout, observer A updates its presence every 50 ms and observer B times how long each update takes to arrive. Presence is the small, latency-sensitive traffic that suffers first when a server is jammed.

The clients are Yjs documents with the same Hocuspocus provider the web app uses, spread over 5 worker threads, so the test harness isn't the bottleneck. They are not full browsers: there is no rendering and no IndexedDB.

```sh
DATABASE_URL=postgres://... npm run loadtest -w @tandem/loadtest -- --label after
npm run loadtest -w @tandem/loadtest -- --queue-fix off --label before   # the old behaviour
```

Options: `--clients`, `--tasks`, `--typing`, `--jitter MS` (random wait before reconnecting), `--workers`, `--profile DIR` (CPU profile of the sync server). Results are written to [`apps/loadtest/results/`](../apps/loadtest/results/). CI runs a 10-client version on every push, with `--trim 5` so that deletions have to sync too.

A client counts as converged when its state vector matches the merged target *and* its board content (every column and task, archived ones included) hashes the same. A state vector alone covers insertions but not deletions.

## Numbers

Medians of 3 runs each, 50 clients, on one 4-core machine ([raw results](../apps/loadtest/results/)).

| | Before | After |
|---|---|---|
| Time until every client has every edit (p50 / max) | 7.1 s / 7.1 s | **1.3 s / 1.4 s** |
| Time to get the socket reconnected (p50 / max) | 3.4 s / 6.9 s | **0.28 s / 0.95 s** |
| Longest stretch with no presence update getting through | 6.9 s | **0.39 s** |
| Presence updates overtaken before arriving | 86% | 22% |
| Peak sync-server CPU | 220% | 130% |
| Peak sync-server memory | 172 MB | 134 MB |
| Clients that didn't converge, or were disconnected | 0 | 0 |

The three "before" runs ranged from 6.7 s to 11.1 s to converge; the "after" runs from 1.19 s to 1.32 s. These runs checked convergence by state vector only. Re-run with the stricter check (state vector plus board content), two "after" runs took 1.39 s and 1.42 s; the small difference is the harness hashing board content.

At 100 clients the gap widens: 21.0 s before against 3.7 s after, with presence stalls of 8.7 s against 1.0 s.

Presence delay for the updates that *did* arrive stayed under ~50 ms both before and after. The stall shows up as updates that never arrive, because presence keeps only the latest state, and as the long gaps measured above.

## The bottleneck

A CPU profile of the sync server during the storm (`--profile`) showed 36% of its time in Hocuspocus's broadcast `flush` → Yjs `mergeUpdates`, and another 13% applying updates. Logging each flush showed why: when a client reconnected, the server received **~1,580 separate updates from it**, one per offline keystroke or edit.

The cause is in the Hocuspocus provider (the browser side). While the socket is closed, it queues every local change as its own message, without any limit, and replays the whole queue when the socket opens again. That replay is redundant. On reconnect the provider and the server run the Yjs sync handshake: they swap state vectors, and each sends the other everything it is missing **as one diff**. So the server got every offline change twice: once as ~1,600 tiny updates, each applied in its own transaction and merged again for the broadcast, and once more in the handshake. Across 50 clients that's ~80,000 updates. The event loop was busy for seconds, so new connections and presence messages waited behind them.

## The fix

[`skipQueuedUpdatesWhileOffline`](../packages/board/src/offline.ts) keeps document updates out of the provider's offline queue. Presence, auth and the handshake's own messages still queue as before. The web app ([`useBoard.ts`](../apps/web/src/useBoard.ts)) applies it to its provider. Offline edits are still kept: they live in the Y.Doc (and in IndexedDB in the browser), and the handshake sends them as one diff. The load test checks exactly that: every client must end up with the same state as the merge of all 50 clients' edits, or the run fails.

This also stops a browser that's offline for hours from building an unbounded queue in memory, which is the "limit how much each board can queue" item from the plan, done on the side that was actually queueing.

The queue isn't public API in the provider, so the patch checks that it exists and does nothing otherwise. A provider upgrade could silently undo the fix, which is why CI runs the load test.

## What else was tried, and why it wasn't kept

| Change | Result (one exploratory run, 50 clients) | Kept? |
|---|---|---|
| Turn off the server's broadcast batching (`SYNC_FLUSH_DELAY=off`) to skip the merge | Worse: 24.7 s to converge. Each tiny update went out separately to every connection | No. The setting stays available for experiments |
| Clients wait a random 0–3 s before reconnecting (before the fix) | Much worse: 38 s. Spread-out arrivals meant many more, smaller flush windows, each paying the merge cost | No |
| Clients wait a random 0–1 s before reconnecting (after the fix) | About the same: 1.36 s to converge, presence stall 0.34 s, peak CPU 78% instead of 130% | Not needed at this scale. Worth adding with a server that runs hotter |

The remaining server-side items from the plan were heavy merging on worker threads and letting small messages go first. After the fix, the server is idle about 75% of the time during the storm, so neither is needed at 50 clients. The 100-client run (3.7 s to converge, 1 s presence stall) is where they would start to matter.

## Limits of this test

- The clients are not browsers. Real browsers also pay for rendering and IndexedDB writes. That happens on each person's own machine, so it doesn't add to the server's load.
- Everything ran on one machine with no network latency or packet loss. Real networks would add round-trip time to the handshake.
- It is one board. Many busy boards would share one Node process, so a heavy board could still slow the others down. Running the sync server per shard of boards would contain that.
- Edits are synthetic: random columns, typing, renames and moves. A real team's edits would conflict more on the same tasks, which Yjs handles, but that isn't measured here.
