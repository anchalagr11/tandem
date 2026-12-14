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

async function askAgent(page: Page) {
  await page.getByTestId("agent-request").fill("Split the big tasks in In progress and share them out");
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

test("a proposal whose task was archived meanwhile applies nothing", async ({ browser }) => {
  const { ana, ben } = await setup(browser, "stale");
  const proposal = await askAgent(ana);

  // Ben archives one of the tasks the agent planned to split.
  await ben.getByTestId("column-In progress").getByRole("button", { name: "Archive" }).first().click();
  await expect.poll(() => titles(ana, "In progress")).toEqual(["Settings redesign"]);

  await proposal.getByTestId("approve").click();
  await expect(proposal).toHaveAttribute("data-status", "failed");
  await expect(proposal).toContainText("Nothing was applied");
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
