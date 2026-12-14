// Records the 60-second demo at the top of the README (docs/demo.gif).
//
// Needs the three services running with the demo planner and a short
// "thinking" delay, and a fresh board name:
//
//   npm run dev -w @tandem/sync                       # starter tasks on
//   cd services/agent && AGENT_PLANNER=demo AGENT_DEMO_DELAY=6 \
//     uvicorn app.main:app_from_env --factory --port 8000
//   npm run dev -w @tandem/web
//   node scripts/record-demo.mjs                      # frames in docs/.frames
//   scripts/demo-to-gif.sh                            # frames -> docs/demo.gif (needs ffmpeg)
//
// The flow (spec section 9): ask the agent to split "In progress"; go
// offline while it thinks and rename a task; reconnect; the proposal is out
// of date and shows an updated preview; approve only the parts that still
// make sense; undo the agent's changes and the rename stays.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";

const BASE = process.env.WEB_URL ?? "http://localhost:5173";
const board = `demo-${Date.now()}`;
const size = { width: 1280, height: 760 };
// Screenshots on a timer rather than Playwright's video recorder, which
// needs its own ffmpeg download. Frames + their real duration go to ffmpeg.
const FRAMES = "docs/.frames";
rmSync(FRAMES, { recursive: true, force: true });
mkdirSync(FRAMES, { recursive: true });

const browser = await chromium.launch(
  process.env.PW_CHROME_PATH ? { executablePath: process.env.PW_CHROME_PATH } : {},
);
const context = await browser.newContext({ viewport: size });
const page = await context.newPage();
const frames = [];
let recording = true;
const recorder = (async () => {
  let last = Date.now();
  while (recording) {
    try {
      const shot = await page.screenshot({ type: "png" });
      const now = Date.now();
      if (frames.length) frames.at(-1).duration = (now - last) / 1000;
      last = now;
      const file = `${String(frames.length).padStart(5, "0")}.png`;
      writeFileSync(`${FRAMES}/${file}`, shot);
      frames.push({ file, duration: 0.1 });
    } catch (err) {
      if (process.env.DEBUG) console.error(String(err).slice(0, 200));
    }
    await new Promise((r) => setTimeout(r, 60));
  }
})();
const pause = (ms) => page.waitForTimeout(ms);

/** A caption bar at the bottom of the page, so the GIF explains itself. */
async function caption(text) {
  await page.evaluate((t) => {
    let el = document.getElementById("demo-caption");
    if (!el) {
      el = document.createElement("div");
      el.id = "demo-caption";
      Object.assign(el.style, {
        position: "fixed", left: "50%", bottom: "18px", transform: "translateX(-50%)", zIndex: "9999",
        background: "rgba(20,24,33,0.92)", color: "#fff", padding: "10px 18px", borderRadius: "8px",
        font: "600 17px system-ui, sans-serif", maxWidth: "90%", textAlign: "center",
        boxShadow: "0 4px 18px rgba(0,0,0,0.25)",
      });
      document.body.appendChild(el);
    }
    el.textContent = t;
  }, text);
}

const inProgress = () => page.getByTestId("column-In progress").getByTestId("task-title");
const proposal = page.getByTestId("proposal").first();

await page.goto(`${BASE}/?board=${board}`);
await page.getByTestId("name-input").fill("Ana");
await page.getByRole("button", { name: "Join board" }).click();
await page.getByTestId("status").getByText("Live").waitFor();
await caption("A shared board. The agent never edits it directly.");
await pause(3000);

await caption("1. Ask the agent to split the work in In progress");
await page.getByTestId("agent-request").pressSequentially("Split the big tasks in In progress and share them out", {
  delay: 25,
});
await pause(600);
await page.getByTestId("agent-ask").click();
await pause(1500);

await caption("2. While it thinks, go offline and rename a task");
await page.getByTestId("toggle-connection").click();
await pause(1200);
const login = inProgress().nth(1);
await login.click();
await login.press("End");
await login.pressSequentially(" (Priya: keep whole)", { delay: 40 });
await login.press("Tab");
await pause(1500);

await caption("3. Back online: the rename syncs");
await page.getByTestId("toggle-connection").click();
await page.getByTestId("status").getByText("Live").waitFor();
await proposal.and(page.locator('[data-status="pending"]')).waitFor({ timeout: 20000 });
await pause(1500);

await caption("The agent planned on the old board. Approving re-checks it first…");
await pause(2200);
await proposal.getByTestId("approve").click();
await proposal.getByTestId("stale").waitFor();
await proposal.getByTestId("stale").scrollIntoViewIfNeeded();
await caption("…so the proposal comes back out of date, with an updated preview");
await pause(4000);

await caption("4. Approve only the parts that still make sense");
const rows = proposal.locator(".change").filter({ hasText: "Fix login" });
await rows.getByTestId("change-select").first().uncheck();
await pause(700);
await rows.getByTestId("change-select").last().uncheck();
await pause(1800);
await proposal.getByTestId("approve").click();
await proposal.and(page.locator('[data-status="applied"]')).waitFor();
await caption("Applied in one step. Priya's task was left alone.");
await pause(3500);

await caption("5. Undo the agent's changes");
await proposal.getByTestId("undo").scrollIntoViewIfNeeded();
await proposal.getByTestId("undo").click();
await proposal.getByTestId("undo-dialog").waitFor();
await pause(2000);
await proposal.getByTestId("undo-confirm").click();
await proposal.and(page.locator('[data-status="undone"]')).waitFor();
await caption("The agent's work is gone. The rename made offline stays.");
await pause(3500);

await page.getByTestId("activity-tab").click();
await caption("Every step is in the audit log.");
await pause(3500);

recording = false;
await recorder;
await context.close();
await browser.close();
// ffmpeg concat list: each frame shown for as long as it really was on screen.
const list = frames.map((f) => `file '${f.file}'\nduration ${f.duration.toFixed(3)}`).join("\n");
writeFileSync(`${FRAMES}/frames.txt`, `${list}\nfile '${frames.at(-1).file}'\n`);
const total = frames.reduce((n, f) => n + f.duration, 0);
console.log(`${frames.length} frames, ${total.toFixed(1)} s, in ${FRAMES}`);
