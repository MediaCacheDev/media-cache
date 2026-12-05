#!/usr/bin/env node
/**
 * Generate API reference for every publishable module and stitch it into the
 * Docusaurus site.
 *
 * Five toolchains, one command. Each language keeps its native generator -
 * nobody has ever been well served by a universal doc tool - and the output
 * lands in one of two places depending on what that generator can emit:
 *
 *   Markdown  → website/api/**            (a second Docusaurus docs plugin,
 *               routeBasePath "api")       themed, in the sidebar, searchable
 *   HTML      → website/static/api/**     served verbatim, keeps its native look
 *
 * TypeDoc and Doxygen produce good Markdown, so TypeScript and C become
 * first-class site content. DocC, Dokka and dartdoc are HTML-first and their
 * Markdown modes are lossy, so those three ship as-is. Every package sits
 * directly under `/api` - `/api/media-cache`, `/api/c`, `/api/swift` - with the
 * plugin's routes and the static ones disjoint, so nothing collides in the
 * build output.
 *
 * Every generator is optional. A missing toolchain is reported and skipped, not
 * fatal - a contributor without Doxygen installed can still regenerate the
 * TypeScript reference. Only an explicitly requested generator (`--only`)
 * failing is an error, or any generator under `--all`, which a website publish
 * uses so the site never ships without a language's reference.
 *
 * Generators are selected by PACKAGE NAME - the same names `platforms.ts` and
 * the Version dropdown use, so there is one vocabulary rather than a set of
 * internal generator ids to look up. Aliases cover the obvious alternatives
 * (`swift` for MediaCacheKit, `kotlin` or `android` for the AAR), matched
 * case-insensitively. With no selection, everything available runs.
 *
 * Usage:
 *   node scripts/gen-api.mjs                       # everything available
 *   node scripts/gen-api.mjs --only media-cache    # one package
 *   node scripts/gen-api.mjs --only swift,libmediacache
 *   node scripts/gen-api.mjs --all                 # everything, or fail
 *   node scripts/gen-api.mjs --list                # names, aliases, availability
 *   node scripts/gen-api.mjs --check               # entry-point drift (cheap, for CI)
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  API_PACKAGES,
  apiEntryPath,
  resolveApiPackage,
} from "../website/src/api-packages.mjs";
import { currentPackageVersions } from "./lib/versions.mjs";
import { anchorRelativeArchive } from "./lib/anchor-archive.mjs";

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
// Generator configuration
//
// What each package's generator needs, keyed by the registry id in
// website/src/api-packages.mjs. Everything the SITE also needs - labels,
// routes, install snippets, sidebar position - lives in that registry instead,
// so adding a package is one edit there plus one runner here. `--check`
// asserts the two cover the same set.
//
// `subpaths` (TypeScript only) maps a TypeDoc module directory to the import
// specifier a reader would actually type. TypeDoc names modules after the entry
// FILE, so `src/react-native/hooks-entry.ts` shows up as "react-native/
// hooks-entry" when the published subpath is "media-cache/react-native/hooks".
// The map turns those into honest sidebar labels; `--check` also uses it to
// prove every published subpath has a documented entry point.
// ═══════════════════════════════════════════════════════════════════════════

const JS_PACKAGES = [
  {
    id: "media-cache",
    dir: "js/core",
    subpaths: {
      index: "media-cache",
      web: "media-cache/web",
      react: "media-cache/react",
      node: "media-cache/node",
      video: "media-cache/video",
      hls: "media-cache/hls",
      dash: "media-cache/dash",
      shaka: "media-cache/shaka",
      "range-source": "media-cache/range-source",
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
    id: "media-cache-react-native",
    dir: "js/react-native",
    subpaths: { index: "media-cache-react-native" },
  },
  {
    id: "media-cache-capacitor",
    dir: "js/capacitor",
    subpaths: { index: "media-cache-capacitor" },
  },
];

// ═══════════════════════════════════════════════════════════════════════════
// Generators
// ═══════════════════════════════════════════════════════════════════════════

/**
 * How to produce each package's reference, keyed by registry id.
 *
 * `tool` is only for the `--list` label. `out` is derived from the registry's
 * route and kind, so the CLI, the sidebar and the generator can never disagree
 * about where a package's docs live.
 */
const RUNNERS = {
  ...Object.fromEntries(JS_PACKAGES.map((cfg) => [cfg.id, {
    tool: "TypeDoc → Markdown",
    detect: () =>
      fs.existsSync(path.join(ROOT, "node_modules", "typedoc"))
        ? null
        : "typedoc not installed - run `pnpm install`",
    run(pkg) {
      const cwd = path.join(ROOT, cfg.dir);
      // TypeDoc writes straight to `out` (declared in the package's
      // typedoc.config.mjs); it clears the directory itself.
      run("npx", ["typedoc", "--options", "typedoc.config.mjs"], cwd);
      labelTypeDocTree(this.out, pkg, cfg);
    },
  }])),

  libmediacache: {
    tool: "Doxygen → Markdown",
    detect: () => {
      if (!have("doxygen")) return "doxygen not installed - `brew install doxygen`";
      if (!have("moxygen") && !fs.existsSync(path.join(ROOT, "node_modules", "moxygen")))
        return "moxygen not installed - `pnpm add -Dw moxygen`";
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
      run("doxygen", ["Doxyfile"], path.join(ROOT, "cpp", "libmediacache"));
      run("npx", [
        "moxygen",
        // One file per class. Moxygen's default single document is a 600 KB,
        // 30k-line page - unnavigable to read and slow for Docusaurus to parse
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

  MediaCacheKit: {
    tool: "DocC → HTML",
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
      // swift-docc-plugin - see the comment there.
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

  "media-cache-android": {
    tool: "Dokka → HTML",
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

  media_cache: {
    tool: "dartdoc → HTML",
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
      // their own - documenting them would be three near-empty sites.
      run("flutter", ["pub", "get"], pkg);
      run("dart", ["doc", "--output", scratch], pkg);
      swapIn(scratch, this.out);
    },
  },
};

/**
 * One generator per registry entry, in registry order.
 *
 * Building the list from the registry rather than hand-writing it is what makes
 * `--only media-cache` and the sidebar and the landing page agree: a package the
 * registry does not know about cannot be generated, and one it does know about
 * but has no runner for fails `--check` rather than silently going missing.
 */
const generators = API_PACKAGES.map((pkg) => {
  const runner = RUNNERS[pkg.id];
  if (!runner) {
    throw new Error(
      `gen-api: "${pkg.id}" is in the API package registry but has no runner.\n` +
      `  Add one to RUNNERS in scripts/gen-api.mjs, or remove it from ` +
      `website/src/api-packages.mjs.`,
    );
  }
  return {
    id: pkg.id,
    pkg,
    label: `${pkg.label} (${runner.tool})`,
    kind: pkg.kind === "docs" ? "markdown" : "html",
    // Markdown becomes Docusaurus content; HTML archives are served verbatim
    // from static/. Both are keyed by the registry's route segment, so
    // `/api/<route>` is true of the URL and the directory alike.
    out: path.join(pkg.kind === "docs" ? MD_OUT : HTML_OUT, pkg.route),
    detect: runner.detect,
    run() {
      runner.run.call(this, pkg);
      // Dokka and dartdoc emit relative links, which break when the archive is
      // opened without a trailing slash. See lib/anchor-archive.mjs.
      if (pkg.relativeAssets) anchorRelativeArchive(this.out, `/api/${pkg.route}`);
    },
  };
});

// The other direction: a runner whose package was removed from the registry
// would otherwise sit here dead, still passing every check, until someone
// wondered why `--only` no longer accepted it.
for (const id of Object.keys(RUNNERS)) {
  if (!API_PACKAGES.some((pkg) => pkg.id === id)) {
    throw new Error(
      `gen-api: RUNNERS has "${id}", which is not in the API package registry ` +
      `(website/src/api-packages.mjs).`,
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Docusaurus stitching
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Give a TypeDoc tree a readable sidebar.
 *
 * Without this the sidebar reads "index", "sw", "react-native/hooks-entry" -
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

function labelTypeDocTree(outDir, pkg, cfg) {
  if (!fs.existsSync(outDir)) return;

  writeCategory(outDir, pkg.label, pkg.position, {
    link: { type: "generated-index", title: `${pkg.label} API`, description: pkg.blurb },
  });

  const entries = Object.entries(cfg.subpaths);
  entries.forEach(([moduleDir, specifier], i) => {
    const dir = path.join(outDir, moduleDir);
    if (!fs.existsSync(dir)) return;
    // The root entry ("index") sorts first; the rest keep registry order.
    writeCategory(dir, specifier, i);

    // Retitle the module's own page. TypeDoc names it after the entry FILE, so
    // the root export renders as "# index" and the RN hooks entry as
    // "# react-native/hooks-entry" - neither is something a reader could type.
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
      // Moxygen sometimes emits a raw Doxygen ID it could not resolve -
      // `#index__adapter_8h_source` (a source listing, which GENERATE_HTML = NO
      // means does not exist) or `#classmediacache_1_1_mock_platform_http` (a
      // symbol EXCLUDE_SYMBOLS removed). Both render as links to nowhere, so
      // unwrap them back to plain text and keep the prose intact.
      .replace(
        /\[([^\]]+)\]\(#(?:(?:class|struct|namespace|union|interface)[a-z0-9_]+|[a-z0-9_]+_8[ch](?:_source)?)\)/g,
        "$1",
      )
      // Doxygen autolinks names inside code spans, and Moxygen then wraps the
      // whole link in backticks - `[name](#id)` - which renders as literal
      // Markdown. Put the code span inside the link instead.
      .replace(/`\[([^\]`]+)\]\((#[^)`]+)\)`/g, "[`$1`]($2)");
    fs.writeFileSync(full, patched);
  }
  const pkg = resolveApiPackage("libmediacache");
  writeCategory(dir, `${pkg.label} (C / C++)`, pkg.position, {
    link: { type: "doc", id: `${pkg.route}/index` },
  });
}

/** The /api landing page: one row per publishable module. */
function writeLandingPage(results) {
  const ran = new Set(results.filter((r) => r.status === "ok").map((r) => r.id));

  // Install snippets quote the real current version, so the SwiftPM and Gradle
  // lines cannot rot into advertising a release that never existed.
  const versions = currentPackageVersions();

  const body = API_PACKAGES
    .map((pkg) => {
      // Never link to a reference that has not been generated - the page would
      // 404, and for the Markdown ones it would fail the build outright.
      const generator = generators.find((g) => g.id === pkg.id);
      const exists = ran.has(pkg.id) || fs.existsSync(generator.out);

      // The two output kinds need different link syntax. Markdown pages are
      // real Docusaurus routes and take a plain path. The DocC/Dokka/dartdoc
      // archives are static files the router knows nothing about, so they need
      // the `pathname://` prefix - without it the build fails its own
      // broken-link check (onBrokenLinks is "throw") and, worse, a click would
      // be handled as a client-side route instead of loading the archive.
      const target = apiEntryPath(pkg, versions[pkg.id], versions[pkg.id]);
      const href = pkg.kind === "archive" ? `pathname://${target}` : target;

      const link = exists ? `[${pkg.label}](${href})` : `${pkg.label} _(not generated)_`;
      return `| ${link} | ${pkg.registry} | \`${pkg.install(versions[pkg.id])}\` |`;
    })
    .join("\n");

  // The admonition below puts its title in brackets. MDX v3 parses admonitions
  // as remark directives, and the Docusaurus v2 form (`:::note Some title`) is
  // not one it recognises - it renders as literal text, colons and all, which
  // is how this page shipped its note.
  const page = `---
title: API reference
description: Generated API reference for every published media-cache package.
sidebar_position: 0
---

# API reference

Generated from the source of each published module, in its own toolchain. These
pages track the latest release - for how things fit together, start with the
[guides](/introduction) instead.

| Package | Registry | Install |
| ------- | -------- | ------- |
${body}

:::note[Two rendering styles]
The TypeScript and C references are rendered as site pages, so they are themed
and searchable from the box above. The Swift, Kotlin and Dart references are the
native output of DocC, Dokka and dartdoc - they open in their own look, which is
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
// output would take minutes; this catches the failure that actually happens -
// somebody adds a subpath to package.json and the reference silently omits it.
// ═══════════════════════════════════════════════════════════════════════════

function checkEntryPoints() {
  const problems = [];
  for (const cfg of JS_PACKAGES) {
    const name = resolveApiPackage(cfg.id).label;
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(ROOT, cfg.dir, "package.json"), "utf8"),
    );
    const exported = Object.keys(pkgJson.exports ?? { ".": {} })
      .filter((k) => !(cfg.undocumentedExports ?? []).includes(k));
    const documented = new Set(Object.values(cfg.subpaths));

    for (const key of exported) {
      const specifier = key === "." ? name : `${name}/${key.slice(2)}`;
      if (!documented.has(specifier)) {
        problems.push(
          `${name}: subpath "${key}" is published but has no documented entry point.\n` +
          `    Add it to entryPoints in ${cfg.dir}/typedoc.config.mjs and to` +
          ` subpaths in scripts/gen-api.mjs.`,
        );
      }
    }
    for (const specifier of documented) {
      const key = specifier === name ? "." : `./${specifier.slice(name.length + 1)}`;
      if (!exported.includes(key)) {
        problems.push(
          `${name}: "${specifier}" is documented but not in package.json exports.`,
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
const requireAll = argv.includes("--all");
if (requireAll && only.length) {
  console.error(C.red("--all and --only can't be combined"));
  process.exit(2);
}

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
  const width = Math.max(...generators.map((g) => g.id.length));
  console.log(C.bold("\nAPI reference generators"));
  console.log(C.dim("  Pass any name or alias to --only; omit --only to run all.\n"));
  for (const g of generators) {
    const why = g.detect();
    const status = why ? C.yellow(`skip - ${why}`) : C.green("ready");
    console.log(`  ${g.id.padEnd(width)}  ${status}`);
    console.log(`  ${" ".repeat(width)}  ${C.dim(`${g.label} → ${rel(g.out)}`)}`);
    console.log(`  ${" ".repeat(width)}  ${C.dim(`aliases: ${g.pkg.aliases.join(", ")}`)}`);
  }
  console.log();
  process.exit(0);
}

// Accept any spelling the registry knows - the package name, its route segment,
// or an alias - so `--only swift`, `--only MediaCacheKit` and `--only ios` all
// mean the same generator.
const selectedIds = new Set();
const unknown = [];
for (const name of only) {
  const pkg = resolveApiPackage(name);
  if (pkg) selectedIds.add(pkg.id);
  else unknown.push(name);
}
if (unknown.length) {
  console.error(C.red(`Unknown package(s): ${unknown.join(", ")}`));
  console.error(`Available: ${API_PACKAGES.map((p) => p.id).join(", ")}`);
  console.error(C.dim("Run with --list to see the aliases for each."));
  process.exit(1);
}

const selected = only.length
  ? generators.filter((g) => selectedIds.has(g.id))
  : generators;

const driftProblems = checkEntryPoints();
if (driftProblems.length) {
  console.log(C.yellow("\n⚠ entry-point drift (docs will be incomplete):"));
  for (const p of driftProblems) console.log(`  ${p}`);
  console.log();
  if (requireAll) process.exit(1);
}

const results = [];
for (const g of selected) {
  const why = g.detect();
  if (why) {
    // An explicit --only request for an unavailable toolchain is a real error,
    // as is any under --all; a plain full run just reports and moves on.
    if (only.length || requireAll) {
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
