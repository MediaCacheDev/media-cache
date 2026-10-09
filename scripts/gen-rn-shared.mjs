#!/usr/bin/env node
/**
 * Copies the sources that both React Native packages need, in both directions.
 *
 * `media-cache` and `media-cache-react-native` are one engine each
 * (docs/react-native-core-peer-dependency.md §11), and neither may import the
 * other: a native-only app installs the binding alone, and a react-native-web
 * app installs the core alone. A handful of things are still needed on both
 * sides, so they are copied - and generated rather than hand-copied, because
 * the copies have to stay identical and nothing else would make sure of it.
 *
 *   node scripts/gen-rn-shared.mjs            # write
 *   node scripts/gen-rn-shared.mjs --check    # verify, exit 1 on drift
 *
 * Same contract as `scripts/gen-log-vocabulary.mjs` and
 * `website/scripts/sync-docs.mjs --check`.
 *
 * Each entry names its module-specifier rewrites in full. An import the table
 * does not mention is an error rather than a guess, so a new dependency in a
 * source file surfaces here instead of as a broken generated file.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = "scripts/gen-rn-shared.mjs";
const CHECK = process.argv.includes("--check");

const SOURCES = [
  {
    source: "js/core/src/react-native/backend.ts",
    target: "js/react-native/src/backend-contract.ts",
    note:
      "The binding implements this contract and deliberately does not import\n" +
      "// it, so that a native-only app can install media-cache-react-native\n" +
      "// without the JS core. See docs/react-native-core-peer-dependency.md §10.",
    // The binding defines every one of these itself, some under another name.
    // Keyed by the specifier they arrive on, because three of the imports
    // land on the binding's single `types` module.
    names: {
      "../types.js": {
        "ByteRange as BackendByteRange": "ByteRange as BackendByteRange",
        "CacheMetrics as BackendCacheMetrics": "CacheMetrics as BackendCacheMetrics",
        DownloadMode: "DownloadMode",
        FailureRecord: "FailureRecord",
        InvalidationMode: "InvalidationMode",
        NegativeCacheConfig: "NegativeCacheConfig",
        Priority: "DownloadPriority as Priority",
        PutData: "PutData",
        RequestDefaults: "RequestDefaults",
        RetryConfig: "RetryConfig",
        SignedUrlResolver: "SignedUrlResolver",
        StrategyOption: "StrategyOption",
        VideoShape: "VideoShape",
        "WarmVideoSectionResult as BackendWarmVideoSectionResult":
          "WarmVideoSectionResult as BackendWarmVideoSectionResult",
      },
      "../facade-entry.js": {
        "FacadeCacheEntry as BackendCacheEntry": "CacheEntry as BackendCacheEntry",
      },
      "../facade-types.js": {
        "FacadeCacheStats as BackendCacheStats": "CacheStats as BackendCacheStats",
        "FacadeRevalidateResult as BackendRevalidateResult":
          "RevalidateResult as BackendRevalidateResult",
        "FacadeSyncResult as BackendSyncResult": "SyncResult as BackendSyncResult",
        "FacadeVideoSource as BackendVideoSource": "VideoSource as BackendVideoSource",
      },
    },
    specifiers: {
      "../types.js": "./types",
      "../facade-entry.js": "./types",
      "../facade-types.js": "./types",
      "../logging/index.js": "./logging",
    },
  },
  {
    source: "js/core/src/react-native/backend-context.ts",
    target: "js/react-native/src/backend-context.ts",
    note:
      "The provider both packages' components read. Copied rather than\n" +
      "// imported - the context itself is shared through a global, see the file\n" +
      "// and docs/react-native-core-peer-dependency.md §15.",
    specifiers: { "./backend.js": "./backend-contract" },
  },
  {
    source: "js/core/src/react-native/choose-media-cache.ts",
    target: "js/react-native/src/choose-media-cache.ts",
    note:
      "`MediaCache.create` holds no engine, so a native-only app gets the same\n" +
      "// call without installing the JS core. Detection reads the tag both of\n" +
      "// this package's entries set, see ./detect-platform.ts.",
    specifiers: {
      "./backend.js": "./backend-contract",
      "./platform-storage.js": "./detect-platform",
    },
  },
  {
    source: "js/react-native/src/buffer-timeline.ts",
    target: "js/core/src/react-native/buffer-timeline.ts",
    note:
      "Pure functions over byte ranges - no engine, wanted by both packages.\n" +
      "// The binding owns the original; see docs/react-native-core-peer-dependency.md §11.3.",
    specifiers: { "./types": "../types.js" },
  },
  {
    source: "js/react-native/src/CacheBufferBar.tsx",
    target: "js/core/src/react-native/CacheBufferBar.tsx",
    note:
      "A view over props with no cache in it - no engine, wanted by both\n" +
      "// packages. The binding owns the original; see\n" +
      "// docs/react-native-core-peer-dependency.md §11.3.",
    specifiers: { "./buffer-timeline": "./buffer-timeline.js" },
    // The doc example names the package it is being read from.
    text: [["'media-cache-react-native'", "'media-cache/react-native'"]],
  },
];

function fail(message) {
  console.error(`gen-rn-shared: ${message}`);
  process.exit(1);
}

function banner(entry) {
  return `// ─────────────────────────────────────────────────────────────────────────────
// GENERATED FILE - do not edit.
//
//   source:     ${entry.source}
//   regenerate: make gen-rn-shared
//
// ${entry.note}
// ─────────────────────────────────────────────────────────────────────────────

`;
}

/** Rewrite the module specifier in every static, side-effect and inline import. */
function rewriteSpecifiers(source, entry) {
  const seen = new Set();
  const swap = (whole, specifier) => {
    if (!specifier.startsWith(".")) return whole; // react, react-native, node builtins
    seen.add(specifier);
    const local = entry.specifiers?.[specifier];
    if (!local) {
      fail(
        `${entry.source}: no mapping for "${specifier}".\n` +
          `Add it to the entry's \`specifiers\` in ${SCRIPT} once ` +
          `${dirname(entry.target)} has an equivalent.`,
      );
    }
    return whole.replace(specifier, local);
  };

  const out = source
    .replace(/from\s*(['"])([^'"]+)\1/g, (whole, _q, spec) => swap(whole, spec))
    .replace(/import\s*\(\s*(['"])([^'"]+)\1\s*\)/g, (whole, _q, spec) => swap(whole, spec));

  for (const declared of Object.keys(entry.specifiers ?? {})) {
    if (!seen.has(declared)) {
      fail(`${entry.source}: \`specifiers\` maps "${declared}", which the file no longer imports.`);
    }
  }
  return out;
}

/** Rename the imported identifiers, per import, where the table says to. */
function rewriteNames(source, entry) {
  if (!entry.names) return source;
  const used = new Set();
  const out = source.replace(
    /import type \{([^}]+)\} from\s*(['"])([^'"]+)\2/g,
    (whole, list, _q, specifier) => {
      const map = entry.names[specifier];
      if (!map) return whole; // an import whose names need no translation
      used.add(specifier);
      const names = list.split(",").map((n) => n.trim()).filter(Boolean);
      const unknown = names.filter((n) => !(n in map));
      if (unknown.length) {
        fail(
          `${entry.source}: no local equivalent known for ${unknown.join(", ")} ` +
            `from "${specifier}".\nAdd it to the entry's \`names\` in ${SCRIPT}.`,
        );
      }
      return `import type { ${names.map((n) => map[n]).join(", ")} } from ${_q}${specifier}${_q}`;
    },
  );

  for (const declared of Object.keys(entry.names)) {
    if (!used.has(declared)) {
      fail(`${entry.source}: \`names\` maps "${declared}", which the file no longer imports.`);
    }
  }
  return out;
}

function generate(entry) {
  let out = readFileSync(join(REPO_ROOT, entry.source), "utf8");
  out = rewriteNames(out, entry);
  out = rewriteSpecifiers(out, entry);
  for (const [from, to] of entry.text ?? []) out = out.split(from).join(to);
  return banner(entry) + out;
}

let drift = false;

for (const entry of SOURCES) {
  const generated = generate(entry);
  const path = join(REPO_ROOT, entry.target);

  if (!CHECK) {
    writeFileSync(path, generated);
    console.log(`gen-rn-shared: wrote ${entry.target}`);
    continue;
  }

  let current = null;
  try {
    current = readFileSync(path, "utf8");
  } catch {
    console.error(`gen-rn-shared: ${entry.target} is missing.`);
    drift = true;
    continue;
  }
  if (current !== generated) {
    console.error(`gen-rn-shared: ${entry.target} is out of date with ${entry.source}.`);
    drift = true;
  }
}

if (CHECK) {
  if (drift) fail("run `make gen-rn-shared` and commit the result.");
  console.log(`gen-rn-shared: ${SOURCES.length} generated files up to date.`);
}
