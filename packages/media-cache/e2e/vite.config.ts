import { defineConfig } from "vite";
import path from "path";

export default defineConfig({
  root: path.resolve(__dirname),
  resolve: {
    alias: {
      "media-cache/web": path.resolve(__dirname, "../src/web/index.ts"),
      "media-cache/sw": path.resolve(__dirname, "../src/sw/index.ts"),
      "media-cache/sw-register": path.resolve(
        __dirname,
        "../src/sw-register.ts",
      ),
    },
  },
});
