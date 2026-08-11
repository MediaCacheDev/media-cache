import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  retries: 0,
  // Serial execution: tests share a server-side request log via
  // /__test-request-log and assert on log.length. Parallel workers
  // contaminate each other's counts because all /cdn/* requests are
  // logged globally. The log is namespaced (`?ns=`) and would support
  // parallelism, but the revocation set and the flaky counters are not,
  // so raising this needs more than flipping the number.
  workers: 1,
  use: {
    baseURL: "http://localhost:4400",
    headless: true,
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  webServer: [
    {
      // The origin. Vite proxies /cdn/* and the control plane here, so the
      // pages see same-origin URLs (which is what lets the test service
      // workers intercept them) while one server does the work — the same one
      // the device suites use.
      command: "node ../../test-server/index.js",
      port: 4567,
      reuseExistingServer: !process.env.CI,
      stdout: "ignore",
      stderr: "pipe",
    },
    {
      command: "npx vite --config e2e/vite.config.ts --port 4400",
      port: 4400,
      reuseExistingServer: !process.env.CI,
    },
  ],
});
