#!/usr/bin/env node
/**
 * Checks the theme's colour pairs against WCAG 2.1 contrast minima.
 *
 * The style guide sets itself a 4.5:1 bar ("gold darkens to #8a5f14 so links
 * clear 4.5:1 on parchment"), and nothing enforced it. Two pairs did not
 * clear it when this was first run - see the notes on `code-keyword` and
 * `code-comment` below - so it is a guard rather than a formality.
 *
 * Run with `npm run check:contrast`. Exits non-zero on a failure, so it can
 * gate a release if that is ever wanted.
 *
 * Colours are duplicated here from the stylesheets rather than parsed out of
 * them: the point is to state independently what the pair is *supposed* to be,
 * so an edit to one shows up as a disagreement instead of quietly redefining
 * the thing being checked.
 */

/** sRGB relative luminance, per WCAG 2.1. */
const channel = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Flatten a translucent colour onto its backdrop. The tints are rgba over a
 * ground, and checking the declared colour rather than the composite would
 * measure something no reader ever sees.
 */
function over(fg, alpha, bg) {
  const mix = (i) =>
    Math.round(
      parseInt(fg.slice(i, i + 2), 16) * alpha + parseInt(bg.slice(i, i + 2), 16) * (1 - alpha),
    );
  return `#${[1, 3, 5].map((i) => mix(i).toString(16).padStart(2, "0")).join("")}`;
}

// ── Grounds ───────────────────────────────────────────────────────────────
const DARK = { bg: "#0c0906", sunk: "#070504", surface: "#14100a" };
const LIGHT = { bg: "#f2e9d8", sunk: "#e6dac4", surface: "#fbf5e9" };

// Inline code sits on --otoe-tint, which is translucent gold over the ground.
const DARK_INLINE = over("#cfa95c", 0.08, DARK.bg);
const LIGHT_INLINE = over("#8a5f14", 0.07, LIGHT.bg);

/**
 * Every pair a reader actually reads. `min` is 4.5 for anything at body size
 * and 3.0 only where WCAG's large-text allowance genuinely applies - display
 * headings, and decoration that carries no information on its own.
 */
const PAIRS = [
  // Prose and chrome
  ["dark  body on page", "#bfb188", DARK.bg, 4.5],
  ["dark  heading on page", "#e9dcb0", DARK.bg, 4.5],
  ["dark  label on page", "#8a7a55", DARK.bg, 4.5],
  ["dark  link on page", "#cfa95c", DARK.bg, 4.5],
  ["dark  body on surface", "#bfb188", DARK.surface, 4.5],
  ["light body on page", "#3d3120", LIGHT.bg, 4.5],
  ["light heading on page", "#211a10", LIGHT.bg, 4.5],
  ["light label on page", "#6b5837", LIGHT.bg, 4.5],
  ["light link on page", "#8a5f14", LIGHT.bg, 4.5],
  ["light body on surface", "#3d3120", LIGHT.surface, 4.5],

  // Inline code
  ["dark  code on tint", "#e9dcb0", DARK_INLINE, 4.5],
  ["light code on tint", "#211a10", LIGHT_INLINE, 4.5],

  // Syntax highlighting, on the sunk ground `--ifm-pre-background` uses.
  // Every one of these is body-size text in a docs site that is mostly code.
  ["dark  code-plain", "#bfb188", DARK.sunk, 4.5],
  ["dark  code-comment", "#8a7a55", DARK.sunk, 4.5],
  ["dark  code-keyword", "#cfa95c", DARK.sunk, 4.5],
  ["dark  code-string", "#8ba05a", DARK.sunk, 4.5],
  ["dark  code-number", "#c47f47", DARK.sunk, 4.5],
  ["dark  code-name", "#e9dcb0", DARK.sunk, 4.5],
  ["dark  code-property", "#7d97a8", DARK.sunk, 4.5],
  ["dark  code-regex", "#c9634a", DARK.sunk, 4.5],
  ["light code-plain", "#3d3120", LIGHT.sunk, 4.5],
  ["light code-comment", "#6b5837", LIGHT.sunk, 4.5],
  // Not `--otoe-gold`: on the sunk ground that is 4.08:1. In the light
  // variant `--otoe-gold-bright` is the *deeper* gold, which is the one the
  // house rules say to reach for, and it clears the bar comfortably.
  ["light code-keyword", "#5e3f0b", LIGHT.sunk, 4.5],
  ["light code-string", "#4d6122", LIGHT.sunk, 4.5],
  ["light code-number", "#8a4a1e", LIGHT.sunk, 4.5],
  ["light code-name", "#211a10", LIGHT.sunk, 4.5],
  ["light code-property", "#3f5a6b", LIGHT.sunk, 4.5],
  ["light code-regex", "#8f321f", LIGHT.sunk, 4.5],

  // Control boundaries - what WCAG 1.4.11 actually covers. An input's border
  // is the only thing saying where the field is, so it needs 3:1 against what
  // surrounds it.
  //
  // The theme's own `--otoe-line-strong` does not get there: as a composite it
  // is 2.22:1 on the dark surface and 2.53:1 on the light one. `--otoe-ink-4`
  // does, in both, and stays a warm hairline rather than becoming a rule -
  // which is why controls here use an ink edge while decorative card borders
  // keep the fainter gold line. (Card edges carry no information and are
  // exempt; a field's edge is the only thing saying where the field is.)
  ["dark  control edge on surface", "#6f6244", DARK.surface, 3.0],
  ["dark  control edge on sunk", "#6f6244", DARK.sunk, 3.0],
  ["light control edge on surface", "#8a7550", LIGHT.surface, 3.0],
  ["light control edge on sunk", "#8a7550", LIGHT.sunk, 3.0],
];

/**
 * Reported but not gating: `--otoe-gold-deep` is documented "decorative rules
 * only, not text", and WCAG exempts purely decorative graphics from 1.4.11 -
 * the ornamental diamond-and-rule divider carries no information that is lost
 * if it goes unseen. Printed anyway because the light variant is thin at
 * 2.5:1, which is a legibility judgement worth making deliberately rather
 * than discovering.
 */
const DECORATIVE = [
  ["dark  ornament rule", "#8a6a30", DARK.bg],
  ["light ornament rule", "#b3903f", LIGHT.bg],
];

let failed = 0;
console.log(`${"pair".padEnd(26)} fg       bg       ratio   min   result`);
for (const [label, fg, bg, min] of PAIRS) {
  const r = contrast(fg, bg);
  const pass = r >= min;
  if (!pass) failed++;
  console.log(
    `${label.padEnd(26)} ${fg}  ${bg}  ${r.toFixed(2).padStart(5)}:1  ${min.toFixed(1)}   ${pass ? "pass" : "FAIL"}`,
  );
}

console.log("\ndecorative (reported, not gating - see the note in this script)");
for (const [label, fg, bg] of DECORATIVE) {
  console.log(`${label.padEnd(26)} ${fg}  ${bg}  ${contrast(fg, bg).toFixed(2).padStart(5)}:1`);
}

console.log(
  failed === 0
    ? `\nall ${PAIRS.length} gating pairs clear their minimum`
    : `\n${failed} of ${PAIRS.length} gating pairs below minimum`,
);
process.exit(failed === 0 ? 0 : 1);
