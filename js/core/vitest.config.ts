import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    setupFiles: ["./vitest.setup.ts"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "e2e/**",
    ],
  },
  resolve: {
    alias: {
      // The real package is Flow-typed and vite cannot parse it.
      // See src/__mocks__/react-native.ts.
      "react-native": new URL("./src/__mocks__/react-native.ts", import.meta.url).pathname,
    },
  },
});
