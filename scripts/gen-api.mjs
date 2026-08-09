#!/usr/bin/env node
/**
 * Generate API reference for every publishable module and stitch it into the
 * Docusaurus site.
 *
 * Five toolchains, one command. Each language keeps its native generator —
 * nobody has ever been well served by a universal doc tool — and the output
 * lands in one of two places depending on what that generator can emit:
 *
 *   Markdown  → website/api/**            (a second Docusaurus docs plugin,
 *               routeBasePath "api")       themed, in the sidebar, searchable
 *   HTML      → website/static/api/**     served verbatim, keeps its native look
 *
 * TypeDoc and Doxygen produce good Markdown, so TypeScript and C become
 * first-class site content. DocC, Dokka and dartdoc are HTML-first and their
 * Markdown modes are lossy, so those three ship as-is. Every package sits
 * directly under `/api` — `/api/media-cache`, `/api/c`, `/api/swift` — with the
 * plugin's routes and the static ones disjoint, so nothing collides in the
 * build output.
 *
 * Every generator is optional. A missing toolchain is reported and skipped, not
 * fatal — a contributor without Doxygen installed can still regenerate the
 * TypeScript reference. Only an explicitly requested generator (`--only`)
 * failing is an error.
 *
 * Usage:
 *   node scripts/gen-api.mjs                # everything available
 *   node scripts/gen-api.mjs --only js-core,c
 *   node scripts/gen-api.mjs --list         # what would run, and why not
 *   node scripts/gen-api.mjs --check        # entry-point drift only (cheap, for CI)
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = path.join(ROOT, "website");
const MD_OUT = path.join(SITE, "api");
const HTML_OUT = path.join(SITE, "static", "api");

const rel = (p) => path.relative(ROOT, p) || ".";

// ── tiny console helpers ─────────────────────────────────────────────────────
const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
};

function have(cmd) {
  return spawnSync("command", ["-v", cmd], { shell: true, stdio: "ignore" }).status === 0;
}

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function rmrf(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Move a generated tree into place as one step.
 *
 * Generators are given a scratch directory and their output is swapped in only
 * once they exit cleanly, so a failed run leaves the previous docs intact
 * instead of a half-written tree the site would then try to build.
 */
function swapIn(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  rmrf(to);
  fs.renameSync(from, to);
}

// ═══════════════════════════════════════════════════════════════════════════
// Package registry
//
// `subpaths` (TypeScript only) maps a TypeDoc module directory to the import
// specifier a reader would actually type. TypeDoc names modules after the entry
// FILE, so `src/react-native/hooks-entry.ts` shows up as "react-native/
// hooks-entry" when the published subpath is "media-cache/react-native/hooks".
// The map turns those into honest sidebar labels; `--check` also uses it to
// prove every published subpath has a documented entry point.
// ═══════════════════════════════════════════════════════════════════════════

// `position` drives the sidebar. Every entry gets an explicit one — Docusaurus
// falls back to alphabetical for unpositioned items, which buried the landing
// page in the middle of the package list.
const JS_PACKAGES = [
  {
    id: "js-core",
    name: "media-cache",
    dir: "js/core",
    registry: "npm",
    position: 1,
    blurb: "The engine, the framework adapters, the service worker, HLS/DASH.",
    subpaths: {
      index: "media-cache",
      web: "media-cache/web",
      react: "media-cache/react",
      node: "media-cache/node",
      video: "media-cache/video",
      hls: "media-cache/hls",
      dash: "media-cache/dash",
      shaka: "media-cache/shaka",
      testing: "media-cache/testing",
      vue: "media-cache/vue",
      svelte: "media-cache/svelte",
      preact: "media-cache/preact",
      angular: "media-cache/angular",
      solid: "media-cache/solid",
      "react-native": "media-cache/react-native",
      "react-native/hooks-entry": "media-cache/react-native/hooks",
      "react-native/adapters": "media-cache/react-native/adapters",
      sw: "media-cache/sw",
      "sw-register": "media-cache/sw-register",
    },
    // Present in `exports` but deliberately undocumented: prebuilt IIFE bundles
    // with no .d.ts, so there is no type surface for TypeDoc to read.
    undocumentedExports: ["./global", "./global/min"],
  },
  {
    id: "js-react-native",
    name: "media-cache-react-native",
    dir: "js/react-native",
    registry: "npm",
    position: 2,
    blurb: "React Native binding backed by the C++ core.",
    subpaths: { index: "media-cache-react-native" },
  },
  {
    id: "js-capacitor",
    name: "media-cache-capacitor",
    dir: "js/capacitor",
    registry: "npm",
    position: 3,
    blurb: "Capacitor plugin backed by the C++ core.",
    subpaths: { index: "media-cache-capacitor" },
  },
];

// ═══════════════════════════════════════════════════════════════════════════
// Generators
// ═══════════════════════════════════════════════════════════════════════════

const generators = [
  ...JS_PACKAGES.map((pkg) => ({
    id: pkg.id,
    label: `${pkg.name} (TypeDoc → Markdown)`,
    kind: "markdown",
    out: path.join(MD_OUT, pkg.name),
    detect: () =>
      fs.existsSync(path.join(ROOT, "node_modules", "typedoc"))
        ? null
        : "typedoc not installed — run `pnpm install`",
    run() {
      const cwd = path.join(ROOT, pkg.dir);
      // TypeDoc writes straight to `out` (declared in the package's
      // typedoc.config.mjs); it clears the directory itself.
      run("npx", ["typedoc", "--options", "typedoc.config.mjs"], cwd);
      labelTypeDocTree(this.out, pkg);
    },
  })),

  {
    id: "c",
    label: "libmediacache C API (Doxygen → Markdown)",
    kind: "markdown",
    out: path.join(MD_OUT, "c"),
    detect: () => {
      if (!have("doxygen")) return "doxygen not installed — `brew install doxygen`";
      if (!have("moxygen") && !fs.existsSync(path.join(ROOT, "node_modules", "moxygen")))
        return "moxygen not installed — `pnpm add -Dw moxygen`";
      return null;
    },
    run() {
      const scratch = path.join(ROOT, ".api-scratch", "c");
      rmrf(scratch);
      fs.mkdirSync(scratch, { recursive: true });
      // Doxygen emits XML, Moxygen turns that into Markdown. Doxygen has no
      // Markdown backend, and its HTML would be a third visual style on a site
      // that already carries DocC's and Dokka's.
      //
      // Doxygen will not create a nested output directory itself.
      const xml = path.join(ROOT, ".api-scratch", "doxygen-xml");
      fs.mkdirSync(xml, { recursive: true });
      // Run from the Doxyfile's own directory: its INPUT and XML_OUTPUT are
      // relative, so it behaves identically wherever the caller started.
      run("doxygen", ["Doxyfile"], path.join(ROOT, "native", "libmediacache"));
      run("npx", [
        "moxygen",
        // One file per class. Moxygen's default single document is a 600 KB,
        // 30k-line page — unnavigable to read and slow for Docusaurus to parse
        // and ship on every build.
        "--classes",
        // `<a id="…">` rather than moxygen's `{#…}`, which is a Doxygen/Kramdown
        // convention that CommonMark renders as literal braces on the page.
        "--html-anchors",
        "--quiet",
        "--output", path.join(scratch, "%s.md"),
        xml,
      ], ROOT);
      finishCApiTree(scratch);
      swapIn(scratch, this.out);
    },
  },

  {
    id: "swift",
    label: "MediaCacheKit (DocC → HTML)",
    kind: "html",
    out: path.join(HTML_OUT, "swift"),
    detect: () => (have("swift") ? null : "swift toolchain not found"),
    run() {
      const scratch = path.join(ROOT, ".api-scratch", "swift");
      rmrf(scratch);
      // --allow-writing-to-directory needs the path to exist before the plugin
      // sandbox is set up.
      fs.mkdirSync(scratch, { recursive: true });
      const pkg = path.join(ROOT, "apple", "MediaCacheKit");
      // Generated from the source tree, not the shipped binary xcframework:
      // consumers get the binary, but DocC has to read the /// comments.
      //
      // MEDIACACHE_BUILD_DOCS is what makes Package.swift declare
      // swift-docc-plugin — see the comment there.
      execFileSync("swift", [
        "package", "--allow-writing-to-directory", scratch,
        "generate-documentation",
        "--target", "MediaCacheKit",
        "--disable-indexing",
        "--transform-for-static-hosting",
        // DocC bakes the base path into its generated links, so it has to match
        // where the site serves the archive from.
        "--hosting-base-path", "api/swift",
        "--output-path", scratch,
      ], {
        cwd: pkg,
        stdio: "inherit",
        env: { ...process.env, MEDIACACHE_BUILD_DOCS: "1" },
      });
      swapIn(scratch, this.out);
    },
  },

  {
    id: "kotlin",
    label: "dev.mediacache:media-cache (Dokka → HTML)",
    kind: "html",
    out: path.join(HTML_OUT, "kotlin"),
    // The SDK-only Gradle root lives at the repo root (settings.gradle maps
    // :media-cache to android/media-cache); the test apps each have their own.
    detect: () =>
      fs.existsSync(path.join(ROOT, "gradlew")) ? null : "./gradlew not found",
    run() {
      run("./gradlew", ["--quiet", ":media-cache:dokkaHtml"], ROOT);
      swapIn(
        path.join(ROOT, "android", "media-cache", "build", "dokka", "html"),
        this.out,
      );
    },
  },

  {
    id: "dart",
    label: "media_cache (dartdoc → HTML)",
    kind: "html",
    out: path.join(HTML_OUT, "dart"),
    // `flutter`, not `dart`: media_cache depends on the Flutter SDK, so a plain
    // `dart pub get` cannot resolve it.
    detect: () => (have("flutter") ? null : "flutter sdk not found"),
    run() {
      const scratch = path.join(ROOT, ".api-scratch", "dart");
      rmrf(scratch);
      const pkg = path.join(ROOT, "dart", "media_cache");
      // Only the app-facing package. The three federated implementation
      // packages (media_cache_video_player{,_android,_avfoundation}) exist to
      // satisfy the plugin protocol and have almost no public Dart surface of
      // their own — documenting them would be three near-empty sites.
      run("flutter", ["pub", "get"], pkg);
      run("dart", ["doc", "--output", scratch], pkg);
      swapIn(scratch, this.out);
    },
  },
];

// ═══════════════════════════════════════════════════════════════════════════
// Docusaurus stitching
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Give a TypeDoc tree a readable sidebar.
 *
 * Without this the sidebar reads "index", "sw", "react-native/hooks-entry" —
 * TypeDoc's internal module names. `_category_.json` renames each module
 * directory to the import specifier a reader would type, and pushes the
 * kind-buckets TypeDoc creates (classes/, functions/, …) into a stable order so
 * the interesting things are not below the type aliases.
 */
const KIND_ORDER = ["functions", "classes", "interfaces", "type-aliases", "variables", "enumerations"];

function writeCategory(dir, label, position, extra = {}) {
  if (!fs.existsSync(dir)) return;
  fs.writeFileSync(
    path.join(dir, "_category_.json"),
    JSON.stringify({ label, position, ...extra }, null, 2) + "\n",
  );
}

function labelTypeDocTree(outDir, pkg) {
  if (!fs.existsSync(outDir)) return;

  writeCategory(outDir, pkg.name, pkg.position, {
    link: { type: "generated-index", title: `${pkg.name} API`, description: pkg.blurb },
  });

  const entries = Object.entries(pkg.subpaths);
  entries.forEach(([moduleDir, specifier], i) => {
    const dir = path.join(outDir, moduleDir);
    if (!fs.existsSync(dir)) return;
    // The root entry ("index") sorts first; the rest keep registry order.
    writeCategory(dir, specifier, i);

    // Retitle the module's own page. TypeDoc names it after the entry FILE, so
    // the root export renders as "# index" and the RN hooks entry as
    // "# react-native/hooks-entry" — neither is something a reader could type.
    const readme = path.join(dir, "README.md");
    if (fs.existsSync(readme)) {
      fs.writeFileSync(
        readme,
        fs.readFileSync(readme, "utf8").replace(/^# .*$/m, `# ${specifier}`),
      );
    }

    for (const kind of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!kind.isDirectory()) continue;
      const idx = KIND_ORDER.indexOf(kind.name);
      writeCategory(
        path.join(dir, kind.name),
        kind.name.replace(/-/g, " ").replace(/^\w/, (c) => c.toUpperCase()),
        idx === -1 ? 99 : idx,
      );
    }
  });
}

/**
 * Make a Moxygen tree behave like Docusaurus content.
 *
 * Two things need doing. Moxygen calls its index `api.md`, which would land at
 * `/api/c/api`; Docusaurus wants `index.md` for a directory's own page, so the
 * file is renamed and the handful of links pointing at it are rewritten.
 * Everything then gets a `_category_.json` so the section is labelled in the
 * sidebar rather than showing up as a bare "c".
 */
function finishCApiTree(dir) {
  const indexFrom = path.join(dir, "api.md");
  if (fs.existsSync(indexFrom)) {
    fs.renameSync(indexFrom, path.join(dir, "index.md"));
  }
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".md")) continue;
    const full = path.join(dir, file);
    const patched = fs
      .readFileSync(full, "utf8")
      .replace(/\]\(api\.md(#[^)]*)?\)/g, "](index.md$1)")
      // Moxygen sometimes emits a raw Doxygen ID it could not resolve —
      // `#index__adapter_8h_source` (a source listing, which GENERATE_HTML = NO
      // means does not exist) or `#classmediacache_1_1_mock_platform_http` (a
      // symbol EXCLUDE_SYMBOLS removed). Both render as links to nowhere, so
      // unwrap them back to plain text and keep the prose intact.
      .replace(
        /\[([^\]]+)\]\(#(?:(?:class|struct|namespace|union|interface)[a-z0-9_]+|[a-z0-9_]+_8[ch](?:_source)?)\)/g,
        "$1",
      );
    fs.writeFileSync(full, patched);
  }
  // After the three npm packages (positions 1–3).
  writeCategory(dir, "libmediacache (C / C++)", 4, {
    link: { type: "doc", id: "c/index" },
  });
}

/** The /api landing page: one row per publishable module. */
function writeLandingPage(results) {
  const ran = new Set(results.filter((r) => r.status === "ok").map((r) => r.id));

  // The two output kinds need different link syntax. Markdown pages are real
  // Docusaurus routes and take a plain relative link. The DocC/Dokka/dartdoc
  // archives are static files the router knows nothing about, so they need the
  // `pathname://` prefix — without it the build fails its own broken-link check
  // (onBrokenLinks is "throw") and, worse, a click would be handled as a
  // client-side route instead of loading the archive.
  const rows = [
    ["media-cache", "npm", "npm install media-cache", "media-cache/", "js-core"],
    ["media-cache-react-native", "npm", "npm install media-cache-react-native", "media-cache-react-native/", "js-react-native"],
    ["media-cache-capacitor", "npm", "npm install media-cache-capacitor", "media-cache-capacitor/", "js-capacitor"],
    ["libmediacache", "source / xcframework", "add_subdirectory(native/libmediacache)", "c/", "c"],
    ["MediaCacheKit", "SwiftPM / CocoaPods", '.package(url: "…/media-cache", from: "1.0.0")', "pathname:///api/swift/documentation/mediacachekit", "swift"],
    ["dev.mediacache:media-cache", "Maven Central", 'implementation("dev.mediacache:media-cache:1.0.0")', "pathname:///api/kotlin/index.html", "kotlin"],
    ["media_cache", "pub.dev", "flutter pub add media_cache", "pathname:///api/dart/index.html", "dart"],
  ];

  const body = rows
    .map(([name, registry, install, href, id]) => {
      // Never link to a reference that has not been generated — the page would
      // 404, and for the Markdown ones it would fail the build outright.
      const exists = ran.has(id) || fs.existsSync(generators.find((g) => g.id === id).out);
      const link = exists ? `[${name}](${href})` : `${name} _(not generated)_`;
      return `| ${link} | ${registry} | \`${install}\` |`;
    })
    .join("\n");

  const page = `---
title: API reference
description: Generated API reference for every published media-cache package.
sidebar_position: 0
---

# API reference

Generated from the source of each published module, in its own toolchain. These
pages track the latest release — for how things fit together, start with the
[guides](/introduction) instead.

| Package | Registry | Install |
| ------- | -------- | ------- |
${body}

:::note Two rendering styles
The TypeScript and C references are rendered as site pages, so they are themed
and searchable from the box above. The Swift, Kotlin and Dart references are the
native output of DocC, Dokka and dartdoc — they open in their own look, which is
the one their communities already read.
:::
`;

  fs.mkdirSync(MD_OUT, { recursive: true });
  fs.writeFileSync(path.join(MD_OUT, "index.md"), page);
}

// ═══════════════════════════════════════════════════════════════════════════
// Entry-point drift check
//
// The cheap half of "are the docs current?". Running every generator to compare
// output would take minutes; this catches the failure that actually happens —
// somebody adds a subpath to package.json and the reference silently omits it.
// ═══════════════════════════════════════════════════════════════════════════

function checkEntryPoints() {
  const problems = [];
  for (const pkg of JS_PACKAGES) {
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(ROOT, pkg.dir, "package.json"), "utf8"),
    );
    const exported = Object.keys(pkgJson.exports ?? { ".": {} })
      .filter((k) => !(pkg.undocumentedExports ?? []).includes(k));
    const documented = new Set(Object.values(pkg.subpaths));

    for (const key of exported) {
      const specifier = key === "." ? pkg.name : `${pkg.name}/${key.slice(2)}`;
      if (!documented.has(specifier)) {
        problems.push(
          `${pkg.name}: subpath "${key}" is published but has no documented entry point.\n` +
          `    Add it to entryPoints in ${pkg.dir}/typedoc.config.mjs and to` +
          ` subpaths in scripts/gen-api.mjs.`,
        );
      }
    }
    for (const specifier of documented) {
      const key = specifier === pkg.name ? "." : `./${specifier.slice(pkg.name.length + 1)}`;
      if (!exported.includes(key)) {
        problems.push(
          `${pkg.name}: "${specifier}" is documented but not in package.json exports.`,
        );
      }
    }
  }
  return problems;
}

// ═══════════════════════════════════════════════════════════════════════════
// CLI
// ═══════════════════════════════════════════════════════════════════════════

const argv = process.argv.slice(2);
const only = (argv.find((a) => a.startsWith("--only="))?.slice(7) ??
  (argv.includes("--only") ? argv[argv.indexOf("--only") + 1] : ""))
  .split(",").filter(Boolean);

if (argv.includes("--check")) {
  const problems = checkEntryPoints();
  if (problems.length) {
    console.error(C.red("gen-api --check: entry points are out of step with package.json:"));
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(C.green(`gen-api --check: all published subpaths are documented.`));
  process.exit(0);
}

if (argv.includes("--list")) {
  console.log(C.bold("\nAPI reference generators\n"));
  for (const g of generators) {
    const why = g.detect();
    const status = why ? C.yellow(`skip — ${why}`) : C.green("ready");
    console.log(`  ${g.id.padEnd(16)} ${status}`);
    console.log(`  ${" ".repeat(16)} ${C.dim(`${g.label} → ${rel(g.out)}`)}`);
  }
  console.log();
  process.exit(0);
}

const selected = only.length ? generators.filter((g) => only.includes(g.id)) : generators;
if (only.length) {
  const unknown = only.filter((id) => !generators.some((g) => g.id === id));
  if (unknown.length) {
    console.error(C.red(`Unknown generator(s): ${unknown.join(", ")}`));
    console.error(`Available: ${generators.map((g) => g.id).join(", ")}`);
    process.exit(1);
  }
}

const driftProblems = checkEntryPoints();
if (driftProblems.length) {
  console.log(C.yellow("\n⚠ entry-point drift (docs will be incomplete):"));
  for (const p of driftProblems) console.log(`  ${p}`);
  console.log();
}

const results = [];
for (const g of selected) {
  const why = g.detect();
  if (why) {
    // An explicit --only request for an unavailable toolchain is a real error;
    // a full run just reports and moves on.
    if (only.length) {
      console.error(C.red(`✗ ${g.id}: ${why}`));
      process.exit(1);
    }
    console.log(C.yellow(`⊘ ${g.id.padEnd(16)} ${why}`));
    results.push({ id: g.id, status: "skipped", why });
    continue;
  }
  console.log(C.bold(`\n▸ ${g.label}`));
  try {
    g.run();
    console.log(C.green(`✓ ${g.id} → ${rel(g.out)}`));
    results.push({ id: g.id, status: "ok" });
  } catch (err) {
    console.error(C.red(`✗ ${g.id} failed: ${err.message}`));
    results.push({ id: g.id, status: "failed" });
    if (only.length) process.exit(1);
  }
}

writeLandingPage(results);
rmrf(path.join(ROOT, ".api-scratch"));

const ok = results.filter((r) => r.status === "ok").length;
const skipped = results.filter((r) => r.status === "skipped").length;
const failed = results.filter((r) => r.status === "failed").length;
console.log(
  `\n${C.bold("gen-api:")} ${C.green(`${ok} generated`)}` +
  (skipped ? `, ${C.yellow(`${skipped} skipped`)}` : "") +
  (failed ? `, ${C.red(`${failed} failed`)}` : "") + "\n",
);
process.exit(failed ? 1 : 0);
