import { defineConfig } from "vitest/config";

/**
 * Unit tests for the site's pure logic — the platform/version registry, the
 * API reference routing rules, and the README → docs parsing in scripts/.
 *
 * Nothing here renders a component or boots Docusaurus; those modules are
 * deliberately free of React and of the `@site` alias so they can be imported
 * directly. Anything needing the Docusaurus runtime is covered by the build
 * and by the Playwright suite instead.
 */
export default defineConfig({
  test: {
    globals: true,
    include: ["{src,scripts}/**/*.{test,spec}.{js,mjs,ts,jsx,tsx}"],
    exclude: ["**/node_modules/**", "**/build/**", "**/.docusaurus/**"],
  },
});
