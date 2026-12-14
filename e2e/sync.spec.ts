import { expect, test, type Browser, type Page } from "@playwright/test";

/** Open the board as a named user in a fresh browser profile. */
async function join(browser: Browser, board: string, name: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`/?board=${board}`);
  await page.getByTestId("name-input").fill(name);
  await page.getByRole("button", { name: "Join board" }).click();
  await expect(page.getByTestId("status")).toHaveText("Live");
  await expect(page.getByTestId("column-To do")).toBeVisible();
  return page;
}

const uniqueBoard = (label: string) => `${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

const titles = (page: Page, column: string) =>
  page.getByTestId(`column-${column}`).getByTestId("task-title");

/** Wait until the task titles in a column equal `expected`, in order. */
async function expectTitles(page: Page, column: string, expected: string[]) {
  await expect
    .poll(() => titles(page, column).evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value)))
    .toEqual(expected);
}

async function addTask(page: Page, column: string, title: string) {
  const input = page.getByTestId(`add-task-${column}`);
  await input.fill(title);
  await input.press("Enter");
}

test("live edits and presence reach the other browser", async ({ browser }) => {
  const board = uniqueBoard("live");
  const ana = await join(browser, board, "Ana");
  const ben = await join(browser, board, "Ben");

  await expect(ana.getByTestId("presence-avatar")).toHaveCount(2);
  await addTask(ana, "To do", "Write the spec");
  await expectTitles(ben, "To do", ["Write the spec"]);
});

test("offline edits merge with concurrent online edits on reconnect", async ({ browser }) => {
  const board = uniqueBoard("offline");
  const ana = await join(browser, board, "Ana");
  const ben = await join(browser, board, "Ben");

  await addTask(ana, "In progress", "Big task");
  await addTask(ana, "In progress", "Other task");
  await expect(titles(ben, "In progress")).toHaveCount(2);

  // Ana goes offline and renames a task.
  await ana.getByTestId("toggle-connection").click();
  await expect(ana.getByTestId("status")).toHaveText("Offline");
  await titles(ana, "In progress").first().fill("Big task (renamed offline)");

  // Meanwhile Ben, still online, adds a task and edits the other one.
  await addTask(ben, "To do", "Added while Ana was away");
  await titles(ben, "In progress").nth(1).fill("Other task (edited by Ben)");

  // Nothing crosses while Ana is offline.
  await expect(titles(ben, "In progress").first()).toHaveValue("Big task");
  await expect(titles(ana, "To do")).toHaveCount(0);

  // Reconnect: both sides converge on all three edits.
  await ana.getByTestId("toggle-connection").click();
  await expect(ana.getByTestId("status")).toHaveText("Live");
  for (const page of [ana, ben]) {
    await expectTitles(page, "In progress", [
      "Big task (renamed offline)",
      "Other task (edited by Ben)",
    ]);
    await expectTitles(page, "To do", ["Added while Ana was away"]);
  }
});

test("offline edits survive a reload and sync afterwards", async ({ browser }) => {
  const board = uniqueBoard("reload");
  const ana = await join(browser, board, "Ana");
  const ben = await join(browser, board, "Ben");

  await ana.getByTestId("toggle-connection").click();
  await addTask(ana, "Done", "Made offline, then reloaded");
  // Give IndexedDB a moment to persist before the page goes away.
  await ana.waitForTimeout(300);
  await ana.reload();

  // After reload the provider connects again and pushes the stored edit.
  await expectTitles(ana, "Done", ["Made offline, then reloaded"]);
  await expectTitles(ben, "Done", ["Made offline, then reloaded"]);
});
