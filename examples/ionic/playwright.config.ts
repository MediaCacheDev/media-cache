/**
 * Playwright config for `examples/ionic` Web - exercises the Capacitor
 * MediaCache plugin against `vite preview` in a real Chromium browser.
 *
 * Maestro covers the **iOS / Android** WebView paths against the same
 * `TestRunnerPage` op registry; this Playwright suite covers the
 * **Web** runtime (`Capacitor.getPlatform() === 'web'`) which Maestro
 * cannot drive. Together they close the cross-platform parity gap for
 * the JS engine (`JsMediaCache`), which is the only engine in a browser.
 *
 * Two `webServer` entries:
 *
 *   1. The deterministic test HTTP server at port 4567 (shared with
 *      every other test app's e2e runs). Idempotent - `reuseExisting`
 *      means a `make start-test-server` from another suite does not
 *      conflict.
 *
 *   2. A `vite preview` server serving `dist/` (built by `npm run build`
 *      via the `globalSetup` step). Port 4173 is Vite's default preview
 *      port.
 *
 * The Capacitor app's `vite.config.ts` aliases `media-cache/*` to the
 * local `js/core/dist`, so this suite always pins to the
 * just-built JS core - same model the Maestro flows use after `cap sync`.
 */
import { defineConfig } from '@playwright/test';

const VITE_PORT = 4173;
const TEST_SERVER_PORT = 4567;

export default defineConfig({
  testDir: './e2e',
  // Scope strictly to `*.spec.ts` so any future Jest-style suites
  // colocated under `e2e/` (e.g. Maestro helpers) don't get picked up.
  testMatch: '**/*.spec.ts',
  timeout: 30_000,
  retries: 0,
  // Serial: shared test server + shared MediaCache instance per page (a
  // page reload re-`MediaCache.create()`s, so parallel pages would
  // contend on the underlying Cache API namespace).
  workers: 1,
  use: {
    baseURL: `http://localhost:${VITE_PORT}`,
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
      // `vite preview` serves the prebuilt `dist/` (must exist - the
      // Makefile `e2e-ionic-web` target runs `npm run build` first).
      command: `npx vite preview --port ${VITE_PORT}`,
      port: VITE_PORT,
      reuseExistingServer: !process.env.CI,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
