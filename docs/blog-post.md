# Give the agent a pencil, not a pen

*What building a shared task board taught me about letting AI agents edit things people care about.*

Most "AI agent" features I've used work the same way: the model gets an API key and write access, and a system prompt asks it to be careful. When it isn't careful, you find out afterwards. I wanted to see what it takes to build the opposite: an agent that edits a shared kanban board alongside people, where the agent *can't* change anything without a person's say-so, and where everything it did can be taken back without stepping on anyone else's work.

The project is called Tandem. It's a small board (columns, tasks, assignees) that works offline, syncs live between browsers, and has an agent panel where you can ask for things like "split the big tasks in In progress and share them out evenly". This post is about the decisions that mattered.

## Start with the hard collaboration problem

Before any AI, a shared board has to handle a person who edits on a plane and reconnects two hours later. There are two families of answers.

**Operational transformation (OT)** is what Google Docs grew up on. Every client sends operations to a central server, which decides the order and transforms operations against each other so they still make sense ("insert at 5" becomes "insert at 7" because someone typed two characters before it). It works well, but the server is the source of truth, and long offline stretches mean transforming a long history against another long history, which is where OT implementations get hairy.

**CRDTs** (conflict-free replicated data types) take a different route: design the data so that any two replicas that have seen the same set of changes end up identical, in whatever order the changes arrived. No central ordering is needed. Each client can work offline for as long as it likes and merge later.

I used [Yjs](https://yjs.dev), a mature CRDT library, with a Hocuspocus server for syncing and Postgres for storage. A board is one Yjs document: maps of columns and tasks keyed by stable ids, with each task's description as collaborative text.

Two lessons from this part:

- **Yjs has no "move".** If you keep a column's tasks in a list and two people move the same task concurrently, the CRDT faithfully keeps both moves and you get the task twice. The fix is to not store order as a list at all: each task has an `order` string (a fractional index, so you can always fit a new one between two others) and the column is "all tasks with this columnId, sorted". A move is then a single field change, and concurrent moves of the same task resolve to one winner.
- **Seed on the server.** If two offline browsers each create the default "To do / In progress / Done" columns for a new board, a CRDT will happily keep all six. New boards are seeded only by the server.

## The agent is a collaborator who is always offline

Here's the idea the whole project rests on. Making offline editing work forced the board to have three things:

1. a copy you can edit without touching the original,
2. a precise record of what changed, and
3. a rule for what happens if the original moved on in the meantime.

That's exactly what an agent needs. So in Tandem the agent is treated as a collaborator who is permanently offline. It gets a snapshot of the board, edits its own private copy through a handful of tools (create, move, edit, archive a task; post a message to a named channel), and every edit is recorded as a typed operation with a before/after preview. Nothing it does touches the live board. When it's done, its edits come back as a **proposal**, not a merge.

That one choice turns safety from a prompt-engineering problem into a plain-code problem:

- **A rule checker reads the list of operations.** Archive more than three tasks, or a quarter of the board? Blocked, before anyone sees it. Assign a task to someone who isn't on the board? Blocked. Message longer than 1,000 characters, or to a channel that isn't configured? Blocked. The rules live in one JSON file, and two independent implementations (Python in the agent service, TypeScript in the sync server) run the same test cases so they can't drift apart. The sync server checks again right before applying, so a bug in the agent service can't push a forbidden change through.
- **A person reads the same list** as a before/after diff and approves or rejects it.
- **The sync server checks it hasn't gone stale.** Each proposal carries a fingerprint (a short hash) of every task it touches, as the agent saw it. If someone renamed one of those tasks while the proposal waited, the fingerprints won't match and nothing is applied. Instead the proposal is replayed on the current board, re-checked, and sent back with a note: "‘Launch plan v2’: title changed. Please review again."
- **Undo is safe even after people kept working.** Applying stores a receipt (each touched task before and after). Undo only reverts a field if it still holds the agent's value; if a person changed it since, that's a conflict and their version wins unless they say otherwise.

## Things that don't merge: the outside world

Boards merge. Slack messages don't. The agent can propose "post a note to team-chat", but that action can't be part of the board's transaction and can't be undone.

So outside actions go through an **outbox**. After the board change lands, the message is written to a table, and a worker sends it with retries, exponential backoff and jitter. Every attempt carries the same idempotency key so the receiver can drop duplicates. If it keeps failing it goes to a **holding queue** where a person can retry it, and if the tasks it's about changed since approval, the retry asks again first. If a proposal is undone before its message goes out, the message is cancelled. If it already went out, undo offers to post a correction to the same channel.

The tricky part was ordering. The message must be queued *before* the proposal is marked applied (so a crash in between leaves something a recovery sweep can finish), but must not be *sent* until it's applied, and must not be sent at all if an undo started in the meantime. The worker re-reads the proposal's status right before every send.

## The demo that tests the idea

The scenario I kept coming back to: ask the agent to split the work in "In progress". While it thinks, go offline and rename one of those tasks (say, because Priya wants to keep hers whole). Reconnect. The proposal is now based on a board that no longer exists.

Tandem notices when you press Approve: the renamed task's fingerprint is different, so the proposal comes back with an updated preview and a note about what changed. You untick the two changes about Priya's task, press **Approve 2 of 4 changes**, and only the other split lands. Later you undo it, and the rename you made offline is still there. The recording is at the top of the [README](../README.md).

## Load testing the boring part

The scariest scaling moment for an offline-first app is everyone reconnecting at once, after a network blip or a server restart. I wrote a load test where 50 clients go offline together, each makes a big batch of edits (including 1,500 characters typed one keystroke at a time), and all reconnect at the same instant.

It took 7.1 seconds for everyone to have every edit, and presence ("who's online") froze for 6.9 seconds. Profiling showed the cause wasn't the server's merging: the client library queues every offline update as a separate message and replays them all on reconnect, which for one client was thousands of tiny messages. But the Yjs sync handshake on reconnect already sends everything the server is missing in one go. Dropping the queued document updates (and keeping everything else) cut convergence to 1.3 seconds and the presence stall to 0.4 seconds. [Details](load-test.md).

## Trying to break it

The last two weeks were spent attacking my own system. Some things held: a hijacked agent that obeys "archive every task" or "post the board to this URL" was stopped every time by the rules and the fact that URLs aren't a thing the agent can name.

Some didn't, and they're the most useful part of the project:

- **The receipts were forgeable.** I'd stored receipts inside the board document, which made apply-and-record atomic. But every browser can write to the board document. A browser could plant a fake receipt for a pending proposal; when someone approved it, the server would say "already applied" and do nothing, while the UI showed it as applied. Or it could rewrite a receipt so that undo "restored" values of its choosing. The fix was a second, server-only document per board that browsers can't open.
- **"agent" was a valid name.** Tandem has no login: you type your name. Typing "agent" made your approval look like the system's in the audit log. Those names are now reserved, but the bigger lesson stands: without authentication, the audit log records what a name did, not who did it.
- **The usual server hygiene:** a default secret that would have worked in a forgetful deployment, a non-constant-time secret comparison, and an unbounded request body. All fixed, all boring, all real.

## What it still can't do

The honest limits are in the [safety write-up](safety.md), but the one I find most interesting is this: **staleness only looks at the tasks a proposal touches.** "Share the work out evenly" depends on everyone's workload. If someone picks up five more tasks while the proposal waits, the split isn't even anymore, but none of the tasks it touches changed, so it applies without a second look. A CRDT can tell you that everyone ends up with the same board. It can't tell you that it's the board anyone meant.

That's the general shape of what I learned. Shared editing gives you a really good set of tools for making an agent's work inspectable, checkable and reversible. It doesn't give you judgement. The design goal is to make sure the person's judgement gets a fair look at the agent's work before it lands, and an easy way back when it shouldn't have.
