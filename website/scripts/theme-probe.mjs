#!/usr/bin/env node
/**
 * Reads back the colours the browser actually computed, so the contrast
 * checker can be confirmed against the rendered page rather than against what
 * the stylesheets were meant to produce.
 *
 * Worth having because the two can differ for reasons that are invisible in
 * the CSS: Infima redefining a variable on an element (which is how the
 * footer kept its slate blue), or Docusaurus writing an inline style from a
 * Prism theme object.
 *
 *   node scripts/theme-probe.mjs [baseUrl]
 */
import { chromium } from "playwright";

const BASE = process.argv[2] ?? "http://localhost:3877";

const browser = await chromium.launch({ channel: "chrome" });

for (const variant of ["light", "dark"]) {
  const context = await browser.newContext({ colorScheme: variant });
  const page = await context.newPage();
  await page.goto(`${BASE}/core-concepts/cache-strategies`, { waitUntil: "networkidle" });

  const probed = await page.evaluate(() => {
    const rgb = (value) => {
      const m = /rgba?\(([^)]+)\)/.exec(value);
      if (!m) return value;
      const [r, g, b, a] = m[1].split(",").map((n) => parseFloat(n));
      const hex = `#${[r, g, b].map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}`;
      return a !== undefined && a < 1 ? `${hex} @${a}` : hex;
    };

    /**
     * The colour a reader actually sees behind an element. Neither `<pre>` nor
     * `<body>` paints its own background here - Infima puts the page colour on
     * `<html>`, and Docusaurus puts the code block's on a container above the
     * `<pre>` - so asking the element itself returns `transparent` and tells
     * you nothing about what the text sits on.
     */
    const effectiveBackground = (el) => {
      for (let node = el; node; node = node.parentElement) {
        const colour = getComputedStyle(node).backgroundColor;
        const m = /rgba?\(([^)]+)\)/.exec(colour);
        const alpha = m ? parseFloat(m[1].split(",")[3] ?? "1") : 1;
        if (alpha > 0) return { colour: rgb(colour), from: node.tagName.toLowerCase() + (node.className ? `.${String(node.className).split(" ")[0]}` : "") };
      }
      return { colour: "(nothing opaque)", from: "-" };
    };

    const out = {};
    const pre = document.querySelector(".theme-code-block pre");
    if (pre) {
      const bg = effectiveBackground(pre);
      out["code background"] = `${bg.colour}  (from ${bg.from})`;
      out["code inline style"] = pre.getAttribute("style") || "(none)";
    }
    for (const [label, selector] of [
      ["keyword", ".token.keyword"],
      ["string", ".token.string"],
      ["comment", ".token.comment"],
    ]) {
      const el = document.querySelector(selector);
      if (el) out[`token ${label}`] = rgb(getComputedStyle(el).color);
    }
    const body = document.querySelector(".theme-doc-markdown p");
    if (body) {
      out["body text"] = rgb(getComputedStyle(body).color);
      out["body font"] = getComputedStyle(body).fontFamily.split(",")[0];
    }
    const pageBg = effectiveBackground(document.body);
    out["page background"] = `${pageBg.colour}  (from ${pageBg.from})`;
    const footer = document.querySelector("footer");
    if (footer) out["footer background"] = rgb(getComputedStyle(footer).backgroundColor);
    const navbar = document.querySelector(".navbar");
    if (navbar) out["navbar background"] = rgb(getComputedStyle(navbar).backgroundColor);
    return out;
  });

  console.log(`\n${variant}`);
  for (const [k, v] of Object.entries(probed)) console.log(`  ${k.padEnd(20)} ${v}`);

  await context.close();
}

await browser.close();
