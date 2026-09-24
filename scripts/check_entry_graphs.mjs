#!/usr/bin/env node
/**
 * Asserts what each built entry of `media-cache` may and may not reach.
 *
 * Subpath entries are only worth having if their graphs really are separate,
 * and nothing in the source says so - `media-cache/react-native/hooks` stays
 * engine-free because of which modules its barrel happens to import, which one
 * stray `import` would undo silently. Metro does not tree-shake, so "silently"
 * means a C++-engine app quietly starts bundling the JavaScript engine again
 * (docs/react-native-core-peer-dependency.md §15.5-§15.7).
 *
 * So the check runs against `dist`, not against the sources: it walks the chunk
 * graph tsup emitted and looks at what is actually reachable, which is the
 * thing that ends up in an app's bundle.
 *
 *   make build-js && node scripts/check_entry_graphs.mjs
 *
 * Two properties per rule:
 *   forbidden - markers that must not appear anywhere in the entry's closure.
 *   sharedWith - a module that must sit in a chunk both entries import, so the
 *                two paths hand out one object rather than two (the store is
 *                stateful; two copies would be two answers from
 *                `useCacheState()`).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIST = join(REPO_ROOT, "js/core/dist");

/**
 * Markers are source-level names that survive into the unminified build. A name
 * rather than a file, because chunk names are content-hashed and change.
 */
const ENGINE_MARKERS = [
  ["function buildCache", "the JS engine"],
  ["class JsMediaCache", "the JS engine's MediaCache"],
  ["function createStreamingAdapter", "the streaming/MSE stack"],
  ["function createVideoSession", "the MSE session"],
  ["class BlobUtilStorageAdapter", "the JS engine's storage adapters"],
];

const RULES = [
  {
    entry: "react-native-hooks",
    why: "the reactive layer for an app running the C++ engine",
    forbidden: ENGINE_MARKERS,
    sharedWith: {
      entry: "react-native",
      marker: "function getOrCreateDefaultBackendStore",
      what: "the backend→store registry",
    },
  },
];

/** Both formats: an app resolves one condition or the other, never both. */
const FORMATS = [".js", ".cjs"];

const SPECIFIER =
  /(?:from|import|require\()\s*['"]\.\/([^'"]+)['"]/g;

function closureOf(entryFile) {
  const seen = new Set();
  const queue = [entryFile];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    const full = join(DIST, file);
    if (!existsSync(full)) continue;
    seen.add(file);
    for (const match of readFileSync(full, "utf8").matchAll(SPECIFIER)) {
      if (!seen.has(match[1])) queue.push(match[1]);
    }
  }
  return seen;
}

function findMarker(closure, marker) {
  for (const file of closure) {
    if (readFileSync(join(DIST, file), "utf8").includes(marker)) return file;
  }
  return null;
}

function sizeOf(closure) {
  let bytes = 0;
  for (const file of closure) bytes += statSync(join(DIST, file)).size;
  return bytes;
}

if (!existsSync(DIST)) {
  console.error(
    "js/core/dist is missing - this checks the built output.\n" +
      "Run `make build-js` (or `cd js/core && pnpm run build`) first.",
  );
  process.exit(1);
}

const failures = [];

for (const rule of RULES) {
  for (const format of FORMATS) {
    const entryFile = `${rule.entry}${format}`;
    if (!existsSync(join(DIST, entryFile))) {
      failures.push(`${entryFile} was not built - is it missing from tsup.config.ts?`);
      continue;
    }

    const closure = closureOf(entryFile);
    const before = failures.length;

    for (const [marker, what] of rule.forbidden) {
      const found = findMarker(closure, marker);
      if (found) {
        failures.push(
          `${entryFile} reaches ${what} (in ${found}).\n` +
            `    ${rule.entry} is ${rule.why}, so it must not.\n` +
            `    Something it imports now leads to "${marker}" - most likely a new\n` +
            `    import in src/react-native/hooks-entry.ts or in a module it pulls.`,
        );
      }
    }

    const share = rule.sharedWith;
    if (share) {
      const otherFile = `${share.entry}${format}`;
      const home = findMarker(closure, share.marker);
      if (!home) {
        failures.push(
          `${entryFile} no longer contains ${share.what} - the rule is stale, or the entry lost an export.`,
        );
      } else if (!closureOf(otherFile).has(home)) {
        failures.push(
          `${entryFile} and ${otherFile} each carry their own copy of ${share.what} (${home}).\n` +
            `    Two copies are two instances, and it holds state - an app importing\n` +
            `    from both paths would get two of it. tsup's chunk splitting normally\n` +
            `    shares such a module; check that "splitting" is still on.`,
        );
      }
    }

    const kb = (sizeOf(closure) / 1024).toFixed(0);
    const verdict = failures.length === before ? "clean" : "FAILED, see below";
    console.log(
      `  ${entryFile.padEnd(26)} ${String(closure.size).padStart(2)} files, ${kb.padStart(4)} KB unminified - ${verdict}`,
    );
  }
}

if (failures.length) {
  console.error("\nEntry graph check failed:\n");
  for (const failure of failures) console.error(`  ✗ ${failure}\n`);
  process.exit(1);
}

console.log("\nEntry graphs are as declared.");
