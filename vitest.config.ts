import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      "packages/*/vitest.config.ts",
      "capacitor-media-cache/vitest.config.ts",
      "media-cache-react-native/vitest.config.ts",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      reportsDirectory: "./coverage/js",
      include: [
        "packages/media-cache/src/**",
        "capacitor-media-cache/src/**",
        "media-cache-react-native/src/**",
      ],
      exclude: [
        "**/__tests__/**",
        "**/__mocks__/**",
        "**/dist/**",
        "**/node_modules/**",
      ],
    },
  },
});
