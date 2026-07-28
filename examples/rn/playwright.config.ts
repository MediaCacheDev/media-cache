/**
 * Playwright config for `test-app-rn` Web — exercises the **RN Web**
 * (Expo Web / `react-native-web`) runtime in a real Chromium browser.
 *
 * Detox covers the iOS / Android RN runtimes against the same
 * `testRegistry` op table; this Playwright suite covers Web —
 * specifically the `media-cache-react-native` package's `index.web.ts`
 * stub (so `createNativeBackend` is never bundled), plus the JS
 * `createJSBackend` driving `media-cache`'s Cache API storage adapter.
 *
 * Three `webServer` entries:
 *
 *   1. The deterministic test HTTP server at port 4567 (shared with
 *      every other test app's e2e runs).
 *
 *   2. A small CORS proxy at :3999 (exists already — used for video
 *      streaming demos against `download.blender.org`). Only needed
 *      if a test exercises the streaming/range-serving path; harmless
 *      otherwise.
 *
 *   3. `npx serve` serving the static Expo Web export at `dist/`
 *      (built by `npm run web:export` ahead of this run).
 */
import { defineConfig } from '@playwright/test';

const STATIC_PORT = 4174;
const TEST_SERVER_PORT = 4567;
const CORS_PROXY_PORT = 3999;

export default defineConfig({
  testDir: './e2e',
  // The `e2e/` dir also contains Detox suites (`cache-integration.test.ts`)
  // which use Jest's `describe` / `beforeAll` globals — scope Playwright
  // strictly to `*.spec.ts` so it ignores them.
  testMatch: '**/*.spec.ts',
  timeout: 30_000,
  retries: 0,
  // Serial: shared test server + shared cache instance per page.
  workers: 1,
  use: {
    baseURL: `http://localhost:${STATIC_PORT}`,
    headless: true,
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: [
    {
      command: 'node ../../test-server/index.js',
      port: TEST_SERVER_PORT,
      reuseExistingServer: !process.env.CI,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: 'node cors-proxy.js',
      port: CORS_PROXY_PORT,
      reuseExistingServer: !process.env.CI,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      // `npx serve` serves the static Expo Web export from `dist/`
      // (must exist — the Makefile `e2e-rn-web` target runs
      // `expo export -p web` first, which writes to `dist/`).
      // `--single` makes it SPA-friendly (returns index.html for any
      // unknown path), matching how Expo's dev server behaves.
      command: `npx serve dist --single --listen ${STATIC_PORT} --no-clipboard`,
      port: STATIC_PORT,
      reuseExistingServer: !process.env.CI,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
