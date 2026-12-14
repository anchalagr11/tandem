import { defineConfig, devices } from "@playwright/test";

// Set PW_CHROME_PATH to use an already installed Chrome instead of
// `npx playwright install chromium` (handy on locked-down machines).
const executablePath = process.env.PW_CHROME_PATH;

export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  fullyParallel: false,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: "http://localhost:5173",
    ...devices["Desktop Chrome"],
    launchOptions: executablePath ? { executablePath } : {},
  },
  webServer: [
    {
      command: "npm run start -w @tandem/sync",
      env: { STARTER_TASKS: "off" },
      port: 1234,
      // Not reused: the tests need a server started with STARTER_TASKS=off.
      reuseExistingServer: false,
    },
    {
      // Agent service with the deterministic demo planner and in-memory store.
      command: `${process.env.AGENT_PYTHON ?? "python"} -m uvicorn app.main:app_from_env --factory --port 8000`,
      cwd: "services/agent",
      env: {
        AGENT_PLANNER: "demo",
        DATABASE_URL: "",
        // Outside messages go to the service's own dev sink, which the tests
        // can tell to fail. Short backoff and 2 attempts keep the tests fast.
        DEV_WEBHOOK_SINK: "1",
        WEBHOOK_TARGETS: "team-chat=http://localhost:8000/dev/webhook/team-chat",
        OUTBOX_BASE_DELAY: "0.2",
        OUTBOX_MAX_ATTEMPTS: "2",
      },
      url: "http://localhost:8000/health",
      reuseExistingServer: false,
    },
    {
      command: "npm run dev -w @tandem/web -- --strictPort",
      port: 5173,
      reuseExistingServer: !process.env.CI,
    },
  ],
});
