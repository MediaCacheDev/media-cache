import { defineConfig } from "vite";
import solidPlugin from "vite-plugin-solid";
import path from "path";

/**
 * Vite serves the e2e harness pages; `test-server` is the origin.
 *
 * The origin used to live here, as a ~640-line middleware plugin, which made two
 * test origins to keep in step — the same routes, spelled differently, drifting
 * apart (`?failUntil=N` here against `?fail=N&id=K` there, a namespaced request
 * log here against global counters there). It now lives in
 * `test-server/cdn-routes.js` and is proxied.
 *
 * Proxying rather than pointing the specs at :4567 directly is the whole trick.
 * Every CDN URL in a spec is built from `location.origin`, the test service
 * workers register at scope `/`, and their fetch handlers match on path prefixes
 * like `/cdn/media/`. A proxy keeps the browser on a same-origin URL, so
 * interception still happens and response bodies stay readable; asking :4567 for
 * them directly would be cross-origin and would quietly bypass the whole SW
 * pipeline the specs assert on — passing tests that prove nothing.
 *
 * `test-server` is started by Playwright's `webServer` (playwright.config.ts),
 * so `vite dev` on its own will 502 on `/cdn/*` until it is up.
 */
const TEST_SERVER = "http://localhost:4567";

const toTestServer = { target: TEST_SERVER, changeOrigin: false };

export default defineConfig({
  root: path.resolve(__dirname),
  plugins: [solidPlugin({ ssr: false })],
  server: {
    proxy: {
      "/cdn": toTestServer,
      // The origin's control plane: the request log the specs assert on, and
      // runtime token revocation.
      "/__test-request-log": toTestServer,
      "/__signed-revoke": toTestServer,
    },
  },
  resolve: {
    alias: {
      "media-cache/core": path.resolve(__dirname, "../src/media-cache.ts"),
      "media-cache/memory": path.resolve(
        __dirname,
        "../src/storage/memory-storage.ts",
      ),
      "media-cache/web": path.resolve(__dirname, "../src/web/index.ts"),
      "media-cache/sw": path.resolve(__dirname, "../src/sw/index.ts"),
      "media-cache/sw-register": path.resolve(
        __dirname,
        "../src/sw-register.ts",
      ),
      "media-cache/solid": path.resolve(__dirname, "../src/solid/index.ts"),
      "media-cache/state-store": path.resolve(__dirname, "../src/state-store.ts"),
      "media-cache/hls": path.resolve(__dirname, "../src/hls/index.ts"),
      "media-cache/dash": path.resolve(__dirname, "../src/dash/index.ts"),
      "media-cache/video": path.resolve(__dirname, "../src/video/index.ts"),
    },
  },
});
