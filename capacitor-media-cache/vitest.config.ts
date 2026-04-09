import { defineConfig } from "vitest/config";
import path from "path";

const mediaCacheSrc = path.resolve(__dirname, "../packages/media-cache/src");

export default defineConfig({
  test: {
    globals: true,
  },
  resolve: {
    alias: {
      "media-cache": path.join(mediaCacheSrc, "index.ts"),
      "media-cache/web": path.join(mediaCacheSrc, "web/index.ts"),
    },
  },
});
