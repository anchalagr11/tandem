import { expect, test, type Browser, type Page } from "@playwright/test";

// The agent service runs with the deterministic demo planner here: it turns
// every task in "In progress" into part 1 and adds a part 2 right below it.

async function join(browser: Browser, board: string, name: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`/?board=${board}`);
  await page.getByTestId("name-input").fill(name);
  await page.getByRole("button", { name: "Join board" }).click();
  await expect(page.getByTestId("status")).toHaveText("Live");
  return page;
}

const uniqueBoard = (label: string) => `${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function titles(page: Page, column: string) {
  return page
    .getByTestId(`column-${column}`)
    .getByTestId("task-title")
    .evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
}

async function addTask(page: Page, column: string, title: string) {
  const input = page.getByTestId(`add-task-${column}`);
  await input.fill(title);
  await input.press("Enter");
}

async function setup(browser: Browser, label: string) {
  const board = uniqueBoard(label);
  const ana = await join(browser, board, "Ana");
  const ben = await join(browser, board, "Ben");
  await addTask(ana, "In progress", "Launch plan");
  await addTask(ana, "In progress", "Settings redesign");
  // Enough other tasks that the split is a normal-sized change.
  for (const t of ["Write docs", "Book venue", "Hire designer"]) await addTask(ana, "To do", t);
  await expect.poll(() => titles(ben, "In progress")).toHaveLength(2);
  return { ana, ben };
}

async function askAgent(page: Page, request = "Split the big tasks in In progress and share them out") {
  await page.getByTestId("agent-request").fill(request);
  await page.getByTestId("agent-ask").click();
  const proposal = page.getByTestId("proposal").first();
  await expect(proposal).toHaveAttribute("data-status", "pending");
  return proposal;
}

test("agent changes reach the board only after approval", async ({ browser }) => {
  const { ana, ben } = await setup(browser, "approve");
  const proposal = await askAgent(ana);

  // The preview is visible, but the board hasn't changed.
  await expect(proposal.locator(".change")).toHaveCount(4);
  expect(await titles(ana, "In progress")).toEqual(["Launch plan", "Settings redesign"]);

  // Ben sees the same proposal and approves it.
  const bensCopy = ben.getByTestId("proposal").first();
  await expect(bensCopy).toHaveAttribute("data-status", "pending");
  await bensCopy.getByTestId("approve").click();
  await expect(bensCopy).toHaveAttribute("data-status", "applied");

  const expected = [
    "Launch plan (part 1)",
    "Launch plan (part 2)",
    "Settings redesign (part 1)",
    "Settings redesign (part 2)",
  ];
  // Every step is in the activity log.
  await ana.getByTestId("activity-tab").click();
  for (const action of ["proposal.requested", "proposal.pending", "proposal.approved", "proposal.applied"]) {
    await expect(ana.locator(`[data-action="${action}"]`)).toHaveCount(1);
  }
  for (const page of [ana, ben]) {
    await expect.poll(() => titles(page, "In progress")).toEqual(expected);
  }
});

test("rejecting a proposal leaves the board alone", async ({ browser }) => {
  const { ana } = await setup(browser, "reject");
  const proposal = await askAgent(ana);
  await proposal.getByTestId("reject").click();
  await expect(proposal).toHaveAttribute("data-status", "rejected");
  expect(await titles(ana, "In progress")).toEqual(["Launch plan", "Settings redesign"]);
});

test("a proposal whose task was archived meanwhile is cancelled", async ({ browser }) => {
  const { ana, ben } = await setup(browser, "stale");
  const proposal = await askAgent(ana);

  // Ben archives one of the tasks the agent planned to split.
  await ben.getByTestId("column-In progress").getByRole("button", { name: "Archive" }).first().click();
  await expect.poll(() => titles(ana, "In progress")).toEqual(["Settings redesign"]);

  await proposal.getByTestId("approve").click();
  await expect(proposal).toHaveAttribute("data-status", "cancelled");
  await expect(proposal).toContainText("Nothing was applied");
  await expect(proposal.getByTestId("stale")).toContainText("archived changed");
  expect(await titles(ana, "In progress")).toEqual(["Settings redesign"]);
});

test("the off switch stops the agent on a board", async ({ browser }) => {
  const { ana, ben } = await setup(browser, "off");
  const proposal = await askAgent(ana);

  await ben.getByTestId("agent-switch").click();
  await expect(ben.getByTestId("agent-switch")).toHaveText("Off");
  await expect(ana.getByTestId("agent-switch")).toHaveText("Off");

  // No new requests and no approvals while it's off.
  await expect(ana.getByTestId("agent-ask")).toBeDisabled();
  await proposal.getByTestId("approve").click();
  await expect(ana.locator(".agent-error").first()).toContainText("switched off");
  await expect(proposal).toHaveAttribute("data-status", "pending");
  expect(await titles(ana, "In progress")).toEqual(["Launch plan", "Settings redesign"]);
});

async function rename(page: Page, column: string, from: string, to: string) {
  const index = (await titles(page, column)).indexOf(from);
  expect(index).toBeGreaterThanOrEqual(0);
  await page.getByTestId(`column-${column}`).getByTestId("task-title").nth(index).fill(to);
}

test("a task edited while the proposal waited sends it back for a fresh approval", async ({ browser }) => {
  const { ana, ben } = await setup(browser, "refresh");
  const proposal = await askAgent(ana);

  await rename(ben, "In progress", "Launch plan", "Launch plan v2");
  await expect.poll(() => titles(ana, "In progress")).toEqual(["Launch plan v2", "Settings redesign"]);

  await proposal.getByTestId("approve").click();
  // Not applied: the preview is rebuilt on the current board and needs a new OK.
  await expect(proposal.getByTestId("stale")).toContainText("“Launch plan v2”: title changed");
  await expect(proposal).toHaveAttribute("data-status", "pending");
  await expect(proposal.locator(".change-diff .was").first()).toHaveText("Launch plan v2");
  expect(await titles(ana, "In progress")).toEqual(["Launch plan v2", "Settings redesign"]);

  await expect(proposal.getByTestId("approve")).toContainText("changes again");
  await proposal.getByTestId("approve").click();
  await expect(proposal).toHaveAttribute("data-status", "applied");
  await expect.poll(() => titles(ben, "In progress")).toEqual([
    "Launch plan (part 1)",
    "Launch plan (part 2)",
    "Settings redesign (part 1)",
    "Settings redesign (part 2)",
  ]);
});

test("undo puts the board back but keeps what people changed since", async ({ browser }) => {
  const { ana, ben } = await setup(browser, "undo");
  const proposal = await askAgent(ana);
  await proposal.getByTestId("approve").click();
  await expect(proposal).toHaveAttribute("data-status", "applied");
  await expect.poll(() => titles(ben, "In progress")).toHaveLength(4);

  // Ben renames one of the agent's tasks after it was applied.
  await rename(ben, "In progress", "Launch plan (part 1)", "Launch plan: Ben's half");
  await expect.poll(() => titles(ana, "In progress")).toContain("Launch plan: Ben's half");

  await proposal.getByTestId("undo").click();
  const dialog = proposal.getByTestId("undo-dialog");
  await expect(dialog.getByTestId("undo-conflict")).toHaveCount(1);
  await expect(dialog.getByTestId("undo-conflict")).toContainText("Launch plan: Ben's half");
  await dialog.getByTestId("undo-confirm").click(); // default: keep Ben's version
  await expect(proposal).toHaveAttribute("data-status", "undone");

  for (const page of [ana, ben]) {
    await expect.poll(() => titles(page, "In progress")).toEqual(["Launch plan: Ben's half", "Settings redesign"]);
  }
  await ana.getByTestId("activity-tab").click();
  await expect(ana.locator('[data-action="proposal.undone"]')).toHaveCount(1);
});

test("an outside message is sent after approval, held after failures, and retried by a person", async ({
  browser,
  request,
}) => {
  const { ana } = await setup(browser, "outbox");
  const sink = "http://localhost:8000/dev/webhook/team-chat";
  const before = ((await (await request.get(sink)).json()) as unknown[]).length;
  // The receiver is down for the next two deliveries: both attempts fail.
  await request.post(`${sink}/fail`, { data: { times: 2 } });

  const proposal = await askAgent(ana, "Split the tasks in In progress and announce it to the team");
  await expect(proposal.getByTestId("outside-actions")).toContainText("team-chat");
  await expect(proposal.getByTestId("approve")).toContainText("Approve 5 changes");
  await proposal.getByTestId("approve").click();
  await expect(proposal).toHaveAttribute("data-status", "applied");

  // Board change landed; the message ends up in the holding queue.
  await expect(proposal.getByTestId("action-status")).toHaveAttribute("data-status", "dead");
  await expect(proposal.getByTestId("outside-progress")).toContainText("0 of 1 sent");
  await ana.getByTestId("queue-tab").click();
  const held = ana.getByTestId("held-item");
  await expect(held).toHaveCount(1);
  await expect(held).toContainText("503");

  await held.getByTestId("retry").click();
  await expect(held).toHaveCount(0);
  await ana.getByRole("button", { name: "Proposals" }).click();
  await expect(proposal.getByTestId("action-status")).toHaveAttribute("data-status", "sent");
  await expect(proposal.getByTestId("outside-progress")).toContainText("1 of 1 sent");
  // Delivered exactly once.
  await expect.poll(async () => ((await (await request.get(sink)).json()) as unknown[]).length).toBe(before + 1);
});

test("proposals with outside actions can't be approved while offline", async ({ browser }) => {
  const { ana } = await setup(browser, "offline");
  const proposal = await askAgent(ana, "Split the tasks in In progress and announce it");
  await ana.getByTestId("toggle-connection").click();
  await expect(ana.getByTestId("status")).toHaveText(/offline/i);
  await expect(proposal.getByTestId("approve")).toBeDisabled();
  await expect(proposal.getByTestId("offline-note")).toBeVisible();
  await ana.getByTestId("toggle-connection").click();
  await expect(proposal.getByTestId("approve")).toBeEnabled();
});

test("the demo: rename offline while the agent waits, approve only what still makes sense, undo", async ({
  browser,
}) => {
  const { ana, ben } = await setup(browser, "partial");
  const proposal = await askAgent(ana, "Split In progress");

  // Ben goes offline and renames a task the agent is about to split.
  await ben.getByTestId("toggle-connection").click();
  await expect(ben.getByTestId("status")).toHaveText(/offline/i);
  await rename(ben, "In progress", "Launch plan", "Launch plan (Ben owns this)");
  await ben.getByTestId("toggle-connection").click();
  await expect(ben.getByTestId("status")).toHaveText("Live");
  await expect.poll(() => titles(ana, "In progress")).toContain("Launch plan (Ben owns this)");

  // Approving now finds the proposal out of date and shows the updated preview.
  await proposal.getByTestId("approve").click();
  await expect(proposal.getByTestId("stale")).toContainText("“Launch plan (Ben owns this)”: title changed");
  await expect(proposal).toHaveAttribute("data-status", "pending");

  // Untick the two parts about Ben's task; keep the Settings split.
  const rows = proposal.locator(".change");
  await expect(rows).toHaveCount(4);
  await rows.filter({ hasText: "Launch plan" }).getByTestId("change-select").first().uncheck();
  await rows.filter({ hasText: "Launch plan" }).getByTestId("change-select").last().uncheck();
  await expect(proposal.getByTestId("approve")).toContainText("Approve 2 of 4 changes again");
  await proposal.getByTestId("approve").click();
  await expect(proposal).toHaveAttribute("data-status", "applied");
  await expect(proposal.getByTestId("skipped")).toContainText("Launch plan");
  for (const page of [ana, ben]) {
    await expect
      .poll(() => titles(page, "In progress"))
      .toEqual(["Launch plan (Ben owns this)", "Settings redesign (part 1)", "Settings redesign (part 2)"]);
  }

  // Undo takes back the agent's work; Ben's rename stays.
  await proposal.getByTestId("undo").click();
  await proposal.getByTestId("undo-confirm").click();
  await expect(proposal).toHaveAttribute("data-status", "undone");
  for (const page of [ana, ben]) {
    await expect.poll(() => titles(page, "In progress")).toEqual(["Launch plan (Ben owns this)", "Settings redesign"]);
  }
  await ana.getByTestId("activity-tab").click();
  await expect(ana.locator('[data-action="proposal.partially_approved"]')).toHaveCount(1);
});

test("undoing a proposal whose message was sent can post a correction", async ({ browser, request }) => {
  const { ana } = await setup(browser, "correction");
  const sink = "http://localhost:8000/dev/webhook/team-chat";
  const before = ((await (await request.get(sink)).json()) as unknown[]).length;
  const proposal = await askAgent(ana, "Split the tasks in In progress and announce it");
  await proposal.getByTestId("approve").click();
  await expect(proposal.getByTestId("action-status").first()).toHaveAttribute("data-status", "sent");

  await proposal.getByTestId("undo").click();
  const dialog = proposal.getByTestId("undo-dialog");
  await expect(dialog.getByTestId("undo-correction")).toBeChecked();
  await expect(dialog).toContainText("Post a correction to team-chat");
  await dialog.getByTestId("undo-confirm").click();
  await expect(proposal).toHaveAttribute("data-status", "undone");
  await expect(proposal.getByTestId("correction").getByTestId("action-status")).toHaveAttribute("data-status", "sent");
  const received = await (await request.get(sink)).json();
  expect(received).toHaveLength(before + 2);
  expect(received.at(-1).body.text).toMatch(/^Correction: .*undone by Ana/);
});

test("leaving out the outside message lets a proposal be approved offline", async ({ browser }) => {
  const { ana } = await setup(browser, "offline-partial");
  const proposal = await askAgent(ana, "Split the tasks in In progress and announce it");
  await ana.getByTestId("toggle-connection").click();
  await expect(proposal.getByTestId("approve")).toBeDisabled();
  await proposal.getByTestId("outside-actions").getByTestId("change-select").uncheck();
  await expect(proposal.getByTestId("approve")).toBeEnabled();
  await expect(proposal.getByTestId("approve")).toContainText("Approve 4 of 5 changes");
});
