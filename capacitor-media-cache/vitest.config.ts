import { defineConfig } from "vitest/config";
import path from "path";

const mediaCacheSrc = path.resolve(__dirname, "../packages/media-cache/src");

export default defineConfig({
  test: {
    globals: true,
    // Only scan sources — never pick up stale compiled `.test.js` files left
    // behind in `dist/esm/__tests__/` by older builds.
    include: ["src/**/*.{test,spec}.{js,ts,jsx,tsx}"],
    exclude: ["**/node_modules/**", "**/dist/**"],
  },
  resolve: {
    alias: {
      "media-cache": path.join(mediaCacheSrc, "index.ts"),
      "media-cache/web": path.join(mediaCacheSrc, "web/index.ts"),
    },
  },
});
