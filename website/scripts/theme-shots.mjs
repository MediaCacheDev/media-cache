#!/usr/bin/env node
/**
 * Screenshots a handful of real pages in both colour variants, so a theme
 * change can be looked at rather than reasoned about.
 *
 * Not a test — it asserts nothing. `docs-smoke.mjs` is the one with
 * assertions in it. This exists because a stylesheet that builds cleanly and
 * passes every contrast check can still look wrong, and the only way to find
 * that out is to look.
 *
 *   node scripts/theme-shots.mjs [baseUrl] [outDir]
 *
 * Pages are chosen for surface coverage rather than importance: prose with
 * admonitions and code, the configurator (the densest custom UI), the
 * playground (video, controls, live regions), and the API reference (long
 * tables, deep headings).
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const BASE = process.argv[2] ?? "http://localhost:3877";
const OUT = process.argv[3] ?? "/tmp/theme-shots";

const PAGES = [
  // `/` is the configurator (docs/configurator.mdx has slug `/`), which is
  // also the densest custom UI on the site — so it is both the landing shot
  // and the one that tells you whether the theme reached the components.
  ["configurator", "/"],
  ["landing", "/landing"],
  ["docs-prose", "/introduction"],
  ["docs-long", "/anatomy-of-mediacache"],
  ["docs-code", "/core-concepts/cache-strategies"],
  ["playground", "/playground"],
  ["api", "/api"],
];

await mkdir(OUT, { recursive: true });

// System Chrome: Playwright's own download is not always present, and this is
// a look-at-it script rather than something CI runs.
const browser = await chromium.launch({ channel: "chrome" });

/**
 * Desktop and a phone. The configurator and the playground are both built to
 * work on a narrow screen, and both rearrange substantially to do it, so a
 * theme that looks right at 1440 has only been half looked at.
 */
const VIEWPORTS = [
  ["", { width: 1440, height: 1000 }],
  ["-phone", { width: 390, height: 844 }],
];

for (const [suffix, viewport] of VIEWPORTS)
for (const variant of ["light", "dark"]) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    // Docusaurus reads this on first paint, before its own toggle applies, so
    // setting it here avoids a flash of the other variant in the capture.
    colorScheme: variant,
  });

  for (const [name, route] of PAGES) {
    const page = await context.newPage();
    const url = `${BASE}${route}`;
    try {
      await page.goto(url, { waitUntil: "networkidle", timeout: 30_000 });
      // The webfonts are what the theme mostly *is*; capturing before they
      // land photographs the fallback stack instead.
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(400);
      const file = path.join(OUT, `${name}${suffix}-${variant}.png`);
      await page.screenshot({ path: file });
      console.log(`  ${file}`);

      // Close-ups of the two surfaces a full-page shot is too coarse to
      // judge: syntax highlighting, which is most of what this site looks
      // like, and an admonition, whose four types are four colours.
      // `:has(.token.keyword)` rather than the first code block on the page:
      // several pages open with an ASCII diagram, which is a code block with
      // no tokens in it and so says nothing about the syntax palette.
      //
      // `:visible` matters as much. Platform-gated blocks stay in the DOM
      // under a `hidden` ancestor, so the first match is often one that
      // cannot be scrolled to — which hangs rather than fails.
      for (const [label, selector] of [
        ["code", ".theme-code-block:has(.token.keyword):visible"],
        ["admonition", ".theme-admonition:visible"],
        // The framework marks, which are drawn in `currentColor` rather than
        // their brand colours. Worth a close-up on every theme change: it is
        // the one place a stray colour would come back from a library
        // default rather than from this repo's CSS.
        ["pills", ".cfg-platform-group:visible"],
      ]) {
        const shot = path.join(OUT, `${name}-${label}${suffix}-${variant}.png`);
        try {
          const element = page.locator(selector).first();
          if ((await element.count()) === 0) continue;
          await element.scrollIntoViewIfNeeded({ timeout: 5_000 });
          await page.waitForTimeout(150);
          await element.screenshot({ path: shot, timeout: 5_000 });
          console.log(`  ${shot}`);
        } catch (error) {
          // One awkward element should not cost the rest of the page.
          console.log(`  ${name}-${label}${suffix}-${variant}: ${error.message.split("\n")[0]}`);
        }
      }
    } catch (error) {
      console.log(`  ${name}-${variant}: ${error.message.split("\n")[0]}`);
    }
    await page.close();
  }

  await context.close();
}

await browser.close();
console.log(`\n${PAGES.length * 2 * VIEWPORTS.length} page shots (plus close-ups) in ${OUT}`);
