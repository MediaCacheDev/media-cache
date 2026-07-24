import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  retries: 0,
  // Serial execution: tests share a server-side request log via
  // /__test-request-log and assert on log.length. Parallel workers
  // contaminate each other's counts because all /cdn/* requests are
  // logged globally. The full suite runs in ~8s with 1 worker.
  workers: 1,
  use: {
    baseURL: "http://localhost:4400",
    headless: true,
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  webServer: {
    command: "npx vite --config e2e/vite.config.ts --port 4400",
    port: 4400,
    reuseExistingServer: !process.env.CI,
  },
});
