/**
 * Reconnect-storm load test (week 8).
 *
 * N clients (default 50) join one board, go offline together, each make a
 * big batch of edits, then all reconnect at the same moment, like a team
 * coming back after a network outage. Two observer clients stay online the
 * whole time and ping each other through presence ("who's online"), which
 * is the small, latency-sensitive traffic that suffers first when the
 * server is jammed.
 *
 * It starts its own sync server (so it can sample that process's CPU and
 * memory) and reports:
 *   - convergence: time until each client holds every edit (p50/p95/max)
 *   - presence delay during the storm (p50/p95/p99/max) and lost pings
 *   - unexpected disconnects after the reconnect
 *   - peak server CPU and memory
 *
 *   npm run loadtest -w @tandem/loadtest -- --clients 50 --label before
 *
 * Options: --trim N (cut N descriptions in half offline, so deletions sync too)  --queue-fix off (replay every offline edit, as before the fix)  --clients N  --workers N (threads the clients run in, default 5)  --tasks N (new tasks per client)  --typing N (characters
 * typed per client, one keystroke per transaction)  --jitter MS (clients wait a
 * random 0..MS before reconnecting; 0 = all at once)  --label NAME  --port N
 * Results go to apps/loadtest/results/<label>.json and are printed as a table.
 * Linux only (reads /proc for the server's CPU and memory).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { HocuspocusProvider, WebSocketStatus } from "@hocuspocus/provider";
import * as Y from "yjs";
import { addTask, editTask, listColumns, listTasks, moveTask, setDescription, skipQueuedUpdatesWhileOffline, snapshot } from "@tandem/board";

// Worker threads don't see the parent's argv, so they get it through workerData.
const argv: string[] = isMainThread ? process.argv.slice(2) : (workerData as { argv: string[] }).argv;
const args = new Map<string, string>();
for (let i = 0; i < argv.length; i += 2) args.set(argv[i]!.replace(/^--/, ""), argv[i + 1] ?? "");
const num = (k: string, d: number) => (args.has(k) ? Number(args.get(k)) : d);

const CLIENTS = num("clients", 50);
const TASKS = num("tasks", 40);
const TYPING = num("typing", 1500);
const JITTER = num("jitter", 0);
// Descriptions per client cut back to half while offline, so the run also has deletions to sync.
const TRIM = num("trim", 0);
// "off" reproduces the provider before the fix: every offline edit is queued and replayed.
const QUEUE_FIX = (args.get("queue-fix") ?? "on") !== "off";
const PORT = num("port", 1299);
const LABEL = args.get("label") ?? `run-${Date.now()}`;
const TIMEOUT_MS = num("timeout", 120_000);
const WORKERS = num("workers", 5);
const URL_ = `ws://127.0.0.1:${PORT}`;
const BOARD = `load-${Date.now()}`;
const root = new URL("../../../", import.meta.url).pathname;

// ---- the sync server under test ---------------------------------------------

async function startServer(): Promise<ChildProcess> {
  const profile = args.has("profile") ? ["--cpu-prof", "--cpu-prof-dir", args.get("profile") || "/tmp/sync-prof"] : [];
  const child = spawn(process.execPath, [...profile, "--import", "tsx", "apps/sync/src/index.ts"], {
    cwd: root,
    env: { ...process.env, SYNC_PORT: String(PORT), STARTER_TASKS: "off" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (d) => process.stderr.write(`[server] ${d}`));
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (d: Buffer) => {
      if (String(d).includes("listening")) resolve();
    });
    child.on("exit", (code) => reject(new Error(`sync server exited with ${code}`)));
  });
  return child;
}

const TICK = 100; // ms between /proc samples (Linux clock ticks are usually 100/s)
function sampleServer(pid: number) {
  const samples: { t: number; cpu: number; rssMb: number }[] = [];
  let last: { t: number; ticks: number } | null = null;
  const read = () => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
      const ticks = Number(stat[11]) + Number(stat[12]); // utime + stime
      const rss = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) / 1024;
      const t = performance.now();
      if (last) samples.push({ t, cpu: ((ticks - last.ticks) / 100 / ((t - last.t) / 1000)) * 100, rssMb: rss });
      last = { t, ticks };
    } catch {
      /* process gone */
    }
  };
  const timer = setInterval(read, TICK);
  return { samples, stop: () => clearInterval(timer) };
}

// ---- clients ------------------------------------------------------------------

interface Client {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  disconnects: number;
  connectedAt: number;
}

function connect(name: string, url: string, board: string): Promise<Client> {
  const doc = new Y.Doc();
  const client: Client = {
    doc,
    provider: new HocuspocusProvider({ url, name: board, document: doc }),
    disconnects: 0,
    connectedAt: 0,
  };
  if (QUEUE_FIX) skipQueuedUpdatesWhileOffline(client.provider);
  client.provider.on("status", ({ status }: { status: WebSocketStatus }) => {
    if (status === WebSocketStatus.Disconnected) client.disconnects++;
    if (status === WebSocketStatus.Connected) client.connectedAt = performance.timeOrigin + performance.now();
  });
  client.provider.setAwarenessField("user", { name });
  return new Promise((resolve) => client.provider.on("synced", () => resolve(client)));
}

const words = "plan ship test review design fix write call book draft check send".split(" ");
const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)]!;

/** A big batch of offline work: new tasks, typing, renames and moves. */
function offlineWork(doc: Y.Doc, who: string) {
  const origin = `user:${who}`;
  const columns = listColumns(doc);
  const created: string[] = [];
  for (let i = 0; i < TASKS; i++) {
    created.push(addTask(doc, { columnId: pick(columns).id, title: `${who} ${pick(words)} ${i}` }, origin));
  }
  // Typing: one keystroke per transaction, like a person writing descriptions.
  let typed = 0;
  while (typed < TYPING) {
    const id = pick(created);
    let text = "";
    for (let k = 0; k < 150 && typed < TYPING; k++, typed++) {
      text += k % 6 === 5 ? " " : pick(words)[k % 4];
      setDescription(doc, id, text, origin);
    }
  }
  for (const id of created.slice(0, TRIM)) {
    const text = String(listTasks(doc).find((t) => t.id === id)?.description ?? "");
    setDescription(doc, id, text.slice(0, Math.floor(text.length / 2)), origin);
  }
  const all = listTasks(doc);
  for (let i = 0; i < 20 && all.length; i++) editTask(doc, pick(all).id, { title: `${pick(words)} by ${who}` }, origin);
  for (let i = 0; i < 20 && all.length; i++) moveTask(doc, pick(all).id, pick(columns).id, 0, origin);
}

const sv = (doc: Y.Doc) => Buffer.from(Y.encodeStateVector(doc)).toString("base64");

/** The board as people see it (every column and task, archived too), hashed. */
function contentKey(doc: Y.Doc): string {
  const { columns, tasks } = snapshot(doc);
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const json = JSON.stringify({ columns: [...columns].sort(byId), tasks: [...tasks].sort(byId) });
  return createHash("sha256").update(json).digest("hex");
}

/**
 * Converged = same state vector AND same board content. A state vector alone
 * says "has every insertion" but not "has every deletion" (deletes aren't in
 * it), so the content check catches a client that missed a deletion. The
 * cheap state-vector check runs first.
 */
const hasConverged = (doc: Y.Doc, target: { sv: string; content: string }) =>
  sv(doc) === target.sv && contentKey(doc) === target.content;

function pct(xs: number[], p: number) {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}
const r = (x: number) => (Number.isFinite(x) ? Math.round(x) : null);

// ---- worker threads: the clients ------------------------------------------------
// Real browsers each have their own CPU. Spreading the clients over worker
// threads keeps the harness from being the bottleneck, and keeps the two
// observers (main thread) responsive so presence delay measures the server.

const now = () => performance.timeOrigin + performance.now();

async function workerMain() {
  const { names, url, board } = workerData as { names: string[]; url: string; board: string };
  const clients: Client[] = await Promise.all(names.map((n) => connect(n, url, board)));
  parentPort!.postMessage({ type: "ready" });
  parentPort!.on("message", async (msg: { cmd: string; base?: Uint8Array; jitter?: number; target?: { sv: string; content: string } }) => {
    if (msg.cmd === "offline") {
      for (const c of clients) c.provider.disconnect();
      await sleep(100);
      const t0 = performance.now();
      clients.forEach((c, i) => offlineWork(c.doc, names[i]!));
      const ms = performance.now() - t0;
      parentPort!.postMessage({
        type: "offline-done",
        ms,
        states: clients.map((c) => Y.encodeStateAsUpdate(c.doc)),
        bytes: clients.map((c) => Y.encodeStateAsUpdate(c.doc, msg.base!).byteLength),
        disconnects: clients.map((c) => c.disconnects),
      });
    }
    if (msg.cmd === "reconnect") {
      const start = now();
      for (const c of clients) {
        const wait = msg.jitter! > 0 ? Math.random() * msg.jitter! : 0;
        if (wait) setTimeout(() => void c.provider.connect(), wait);
        else void c.provider.connect();
      }
      const pending = new Set(clients);
      while (pending.size) {
        // One timestamp per round, taken before any hashing, so the content
        // check's own cost doesn't count as sync time.
        const round = now();
        for (const c of pending)
          if (hasConverged(c.doc, msg.target!)) {
            pending.delete(c);
            parentPort!.postMessage({ type: "converged", ms: round - start, connectedMs: c.connectedAt - start });
          }
        await sleep(20);
      }
    }
    if (msg.cmd === "report") {
      parentPort!.postMessage({ type: "report", disconnects: clients.map((c) => c.disconnects) });
    }
  });
}

// ---- the run ------------------------------------------------------------------

function ask<T>(w: Worker, type: string): Promise<T> {
  return new Promise((resolve) => {
    const on = (m: { type: string }) => {
      if (m.type === type) {
        w.off("message", on);
        resolve(m as T);
      }
    };
    w.on("message", on);
  });
}

async function main() {
  console.log(`load test "${LABEL}": ${CLIENTS} clients, ${TASKS} tasks + ${TYPING} keystrokes each, jitter ${JITTER} ms`);
  const server = await startServer();
  const usage = sampleServer(server.pid!);
  const workers: Worker[] = [];
  try {
    // Two observers stay online and ping each other through presence.
    const [watchA, watchB] = await Promise.all([connect("observer-a", URL_, BOARD), connect("observer-b", URL_, BOARD)]);
    const groups: string[][] = Array.from({ length: WORKERS }, () => []);
    for (let i = 0; i < CLIENTS; i++) groups[i % WORKERS]!.push(`client-${i}`);
    for (const names of groups.filter((g) => g.length)) {
      const w = new Worker(new URL(import.meta.url), { workerData: { names, url: URL_, board: BOARD, argv }, execArgv: ["--import", "tsx"] });
      workers.push(w);
    }
    await Promise.all(workers.map((w) => ask(w, "ready")));
    await sleep(500);

    // Everyone goes offline and works.
    const base = Y.encodeStateVector(watchA.doc);
    const offline = await Promise.all(
      workers.map((w) => {
        const p = ask<{ ms: number; states: Uint8Array[]; bytes: number[]; disconnects: number[] }>(w, "offline-done");
        w.postMessage({ cmd: "offline", base });
        return p;
      }),
    );
    const updateBytes = offline.flatMap((o) => o.bytes);
    const disconnectsBefore = offline.flatMap((o) => o.disconnects).reduce((a, b) => a + b, 0);

    // The state everyone should end up with: every client's edits merged.
    const target = new Y.Doc();
    Y.applyUpdate(target, Y.encodeStateAsUpdate(watchA.doc));
    for (const o of offline) for (const st of o.states) Y.applyUpdate(target, st);
    const targetState = { sv: sv(target), content: contentKey(target) };
    const taskCount = listTasks(target).length;

    // Presence pings, observer A -> observer B, every 50 ms.
    const pings = new Map<number, number>();
    const delays: number[] = [];
    const arrivals: number[] = [];
    let seq = 0;
    watchB.provider.awareness!.on("change", () => {
      const state = watchB.provider.awareness!.getStates().get(watchA.doc.clientID) as { ping?: number } | undefined;
      const sent = state?.ping !== undefined ? pings.get(state.ping) : undefined;
      if (sent !== undefined) {
        delays.push(now() - sent);
        arrivals.push(now());
        pings.delete(state!.ping!);
      }
    });
    let lost = 0;
    const pinger = setInterval(() => {
      // A ping still unseen when the next one is sent was overtaken (presence keeps only the latest).
      lost += pings.size > 0 ? 1 : 0;
      pings.clear();
      pings.set(++seq, now());
      watchA.provider.setAwarenessField("ping", seq);
    }, 50);
    await sleep(1000);
    const calmDelays = delays.splice(0);
    const calmLost = lost;

    // The outage ends: everyone reconnects (at once, or spread by jitter).
    const start = now();
    const times: number[] = [];
    const connectTimes: number[] = [];
    let observersDone = 0;
    const converged = new Promise<void>((resolve) => {
      for (const w of workers)
        w.on("message", (m: { type: string; ms?: number; connectedMs?: number }) => {
          if (m.type === "converged") {
            times.push(m.ms!);
            connectTimes.push(m.connectedMs!);
            if (times.length === CLIENTS && observersDone === 2) resolve();
          }
        });
      const poll = setInterval(() => {
        observersDone = [watchA, watchB].filter((c) => hasConverged(c.doc, targetState)).length;
        if (times.length === CLIENTS && observersDone === 2) {
          clearInterval(poll);
          resolve();
        }
      }, 20);
    });
    for (const w of workers) w.postMessage({ cmd: "reconnect", jitter: JITTER, target: targetState });
    await Promise.race([converged, sleep(TIMEOUT_MS)]);
    const convergedMs = now() - start;
    await sleep(1000);
    clearInterval(pinger);
    await sleep(300);
    const stormDelays = delays.splice(0);
    // Longest stretch with no presence update getting through, during the storm.
    const stormArrivals = [start, ...arrivals.filter((t) => t >= start), now()];
    const longestGap = Math.max(...stormArrivals.slice(1).map((t, i) => t - stormArrivals[i]!));
    const stormPings = seq;
    usage.stop();
    const storm = usage.samples.filter((s) => s.t + performance.timeOrigin >= start);
    const reports = await Promise.all(
      workers.map((w) => {
        const p = ask<{ disconnects: number[] }>(w, "report");
        w.postMessage({ cmd: "report" });
        return p;
      }),
    );
    const disconnectsAfter = reports.flatMap((x) => x.disconnects).reduce((a, b) => a + b, 0);

    const result = {
      label: LABEL,
      at: new Date().toISOString(),
      clients: CLIENTS,
      tasksPerClient: TASKS,
      keystrokesPerClient: TYPING,
      jitterMs: JITTER,
      offlineQueueFix: QUEUE_FIX,
      serverFlushDelay: process.env.SYNC_FLUSH_DELAY ?? "default (0)",
      tasksOnBoard: taskCount,
      offlineUpdateKb: { median: r(pct(updateBytes, 50) / 1024), total: r(updateBytes.reduce((a, b) => a + b, 0) / 1024) },
      reconnectMs: { p50: r(pct(connectTimes, 50)), max: r(Math.max(...connectTimes)) },
      converged: `${times.length + observersDone}/${CLIENTS + 2}`,
      convergenceMs: { p50: r(pct(times, 50)), p95: r(pct(times, 95)), max: r(Math.max(...times)), all: r(convergedMs) },
      presenceDelayMs: {
        calmP50: r(pct(calmDelays, 50)),
        p50: r(pct(stormDelays, 50)),
        p95: r(pct(stormDelays, 95)),
        p99: r(pct(stormDelays, 99)),
        max: r(Math.max(...stormDelays)),
      },
      // Pings overtaken before they arrived, during the storm (presence keeps only the latest state).
      presencePingsLost: `${lost - calmLost}/${stormPings - Math.round(1000 / 50)}`,
      presenceLongestGapMs: r(longestGap),
      unexpectedDisconnects: disconnectsAfter - disconnectsBefore,
      serverPeakCpuPct: r(Math.max(...storm.map((s) => s.cpu))),
      serverPeakRssMb: r(Math.max(...storm.map((s) => s.rssMb))),
    };
    console.table(flatten(result));
    mkdirSync(new URL("../results/", import.meta.url), { recursive: true });
    writeFileSync(new URL(`../results/${LABEL}.json`, import.meta.url), JSON.stringify(result, null, 2) + "\n");
    watchA.provider.destroy();
    watchB.provider.destroy();
    if (times.length < CLIENTS || observersDone < 2) process.exitCode = 1;
  } finally {
    usage.stop();
    for (const w of workers) await w.terminate();
    server.kill("SIGINT");
    await new Promise((res) => server.once("exit", res));
  }
}

function flatten(o: Record<string, unknown>, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v && typeof v === "object") Object.assign(out, flatten(v as Record<string, unknown>, `${prefix}${k}.`));
    else out[`${prefix}${k}`] = v;
  }
  return out;
}

if (isMainThread) {
  await main();
  process.exit();
} else {
  await workerMain();
}
