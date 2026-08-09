import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      "js/*/vitest.config.ts",
      "website/vitest.config.ts",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      reportsDirectory: "./coverage/js",
      include: [
        "js/core/src/**",
        "js/capacitor/src/**",
        "js/react-native/src/**",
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
