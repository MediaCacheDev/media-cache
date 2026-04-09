import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
  },
  resolve: {
    alias: {
      "react-native": new URL("./src/__mocks__/react-native.ts", import.meta.url).pathname,
    },
  },
});
