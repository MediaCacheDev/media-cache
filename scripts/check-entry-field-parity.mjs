/**
 * Fail when a facade stops surfacing a field its siblings surface.
 *
 *   node scripts/check-entry-field-parity.mjs
 *   node scripts/check-entry-field-parity.mjs --list   # print the matrix
 *
 * Covers the entry, its `requestDefaults` envelope, and `CacheMetrics`. The
 * metrics type was added to the check after it lost the same argument twice:
 * Capacitor's `CacheMetrics` had been missing `totalRetries` and
 * `queuedDownloads` on the type and in all three of its implementations, and
 * Dart's was missing exactly those two while both of its native halves were
 * sending them and its Dart parse threw them away. Neither failed anything,
 * for the reason below, and this check reading one type over and not the
 * other is the whole of why they lasted.
 *
 * Why this exists: the C ABI has populated `retry_config_json`, `tags_json`
 * and `version` on every entry for every platform since they were added, and
 * each of the six facades independently dropped a different subset on the way
 * out - `retry` reached two of them, `tags` reached one, `version` four. None
 * of it failed anywhere, because a field a facade never declares is not a type
 * error, it is just absent. The same silence let two hand-written JS→facade
 * mappers disagree about six fields (see docs/js-facade-entry-mapping.md).
 *
 * So the check is deliberately dumb: it reads the declarations as text and
 * compares name sets. It cannot tell whether a declared field is *populated* -
 * `retry` was declared and left null in two places - but a missing name is
 * the failure mode that actually recurred, and this catches that.
 *
 * An intentional absence goes in that binding's `absent` map with a reason,
 * which is then also checked: a field listed as absent that has since been
 * added fails too, so the list cannot rot into a lie.
 *
 * Same contract as `scripts/gen-rn-shared.mjs --check`.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LIST = process.argv.includes("--list");

/**
 * What an entry carries, in the facades' shared vocabulary. Derived from
 * `mc_entry_t` (native/libmediacache/include/mediacache/mediacache.h), which
 * is what every native binding is handed.
 */
const ENTRY_FIELDS = [
  "cacheKey",
  "url",
  "totalSize",
  "cachedBytes",
  "complete",
  "createdAt",
  "lastAccessedAt",
  "expiresAt",
  "pinned",
  "tags",
  "chunkIndex",
  "chunkCount",
  "cachedChunkCount",
  "videoEvictionMode",
  "filename",
  "requestDefaults",
];

/**
 * What `metrics()` reports, from `mc_metrics_t` / C++ `CacheMetrics`
 * (native/libmediacache/include/mediacache/metrics_collector.h). Counters
 * accumulate and reset; `activeDownloads`, `queuedDownloads` and
 * `activeFailures` are gauges re-derived on every read.
 */
const METRICS_FIELDS = [
  "totalRequests",
  "cacheHits",
  "cacheMisses",
  "hitRate",
  "totalBytesDownloaded",
  "totalBytesServedFromCache",
  "bandwidthSaved",
  "bandwidthSavedPercent",
  "avgCacheLatencyMs",
  "avgNetworkLatencyMs",
  "totalErrors",
  "totalRetries",
  "failedDownloads",
  "activeDownloads",
  "queuedDownloads",
  "completedDownloads",
  "suppressedRequests",
  "activeFailures",
];

/** The persisted request-defaults envelope, nested under `requestDefaults`. */
const DEFAULTS_FIELDS = [
  "strategy",
  "priority",
  "ignoreServerHeaders",
  "includeQueryString",
  "credentials",
  "naming",
  "version",
  "headers",
  "retry",
  "refetchable",
];

// ── Extractors ──────────────────────────────────────────────────────────────
//
// Text, not a parser. Each one takes the source and a declaration line and
// returns the field names inside the block that follows.

/** Body between the first `open` after `from` and its matching `close`. */
function balanced(source, from, open, close) {
  const start = source.indexOf(open, from);
  if (start < 0) throw new Error(`no ${open} after offset ${from}`);
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    if (source[i] === open) depth++;
    else if (source[i] === close) {
      depth--;
      if (depth === 0) return source.slice(start + 1, i);
    }
  }
  throw new Error(`unbalanced ${open} from offset ${start}`);
}

function block(source, declaration, open, close) {
  const at = source.indexOf(declaration);
  if (at < 0) throw new Error(`declaration not found: ${declaration}`);
  return balanced(source, at, open, close);
}

const EXTRACT = {
  // `  name?: Type;` / `  readonly name: Type;`
  ts: (body) =>
    names(body, /^[ \t]*(?:readonly[ \t]+)?([A-Za-z_]\w*)\??[ \t]*:/gm),
  // `  val name: Type = default,`
  kotlin: (body) => names(body, /^[ \t]*val[ \t]+([A-Za-z_]\w*)[ \t]*:/gm),
  // `  public let name: Type`
  swift: (body) =>
    names(body, /^[ \t]*public[ \t]+(?:let|var)[ \t]+([A-Za-z_]\w*)[ \t]*:/gm),
  // `  final Type name;` - the type may itself be generic, so take the last
  // identifier before the semicolon.
  dart: (body) => names(body, /^[ \t]*final[ \t]+[^;]*?([A-Za-z_]\w*)[ \t]*;/gm),
};

function names(body, re) {
  const out = [];
  for (const m of body.matchAll(re)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

// ── The facades ─────────────────────────────────────────────────────────────

const FACADES = [
  {
    name: "JS core",
    file: "js/core/src/types.ts",
    lang: "ts",
    // The core keeps the defaults flat on its own `CacheEntry` - the nesting
    // is a facade shape, and `toFacadeEntry` is what applies it. So only the
    // envelope type is comparable here.
    entry: null,
    defaults: { declaration: "export interface RequestDefaults {", open: "{", close: "}" },
    metrics: { declaration: "export interface CacheMetrics {", open: "{", close: "}" },
  },
  {
    name: "React Native",
    file: "js/react-native/src/types.ts",
    lang: "ts",
    entry: { declaration: "export interface CacheEntry {", open: "{", close: "}" },
    defaults: { declaration: "export interface RequestDefaults {", open: "{", close: "}" },
    metrics: { declaration: "export interface CacheMetrics {", open: "{", close: "}" },
  },
  {
    name: "Capacitor",
    file: "js/capacitor/src/definitions.ts",
    lang: "ts",
    entry: { declaration: "export interface CacheEntry {", open: "{", close: "}" },
    defaults: { declaration: "export interface RequestDefaults {", open: "{", close: "}" },
    metrics: { declaration: "export interface CacheMetrics {", open: "{", close: "}" },
  },
  {
    name: "Kotlin",
    file: "android/media-cache/src/main/java/dev/mediacache/MediaCache.kt",
    lang: "kotlin",
    entry: { declaration: "data class CacheEntry(", open: "(", close: ")" },
    defaults: { declaration: "data class RequestDefaults(", open: "(", close: ")" },
    metrics: { declaration: "data class CacheMetrics(", open: "(", close: ")" },
    absent: {
      // Kotlin's `retry` is `RetryConfig?`; the others differ in encoding but
      // all carry it.
    },
  },
  {
    name: "Swift",
    file: "apple/MediaCacheKit/Sources/MediaCacheKit/MediaCache.swift",
    lang: "swift",
    entry: {
      declaration: "public struct CacheEntry: Sendable, Identifiable {",
      open: "{",
      close: "}",
    },
    defaults: { declaration: "public struct RequestDefaults: Sendable {", open: "{", close: "}" },
    metrics: { declaration: "public struct CacheMetrics: Sendable {", open: "{", close: "}" },
    absent: {
      retry:
        "carried as `retryConfigJson`, the raw C-ABI string, rather than a decoded type",
    },
  },
  {
    name: "Dart",
    file: "dart/media_cache/lib/src/types.dart",
    lang: "dart",
    entry: { declaration: "class CacheEntry {", open: "{", close: "}" },
    defaults: { declaration: "class RequestDefaults {", open: "{", close: "}" },
    metrics: { declaration: "class CacheMetrics {", open: "{", close: "}" },
  },
];

// ── Run ─────────────────────────────────────────────────────────────────────

const problems = [];
const matrix = [];

for (const facade of FACADES) {
  const source = readFileSync(join(REPO_ROOT, facade.file), "utf8");
  const extract = EXTRACT[facade.lang];
  const absent = facade.absent ?? {};

  for (const [kind, expected, spec] of [
    ["entry", ENTRY_FIELDS, facade.entry],
    ["requestDefaults", DEFAULTS_FIELDS, facade.defaults],
    ["metrics", METRICS_FIELDS, facade.metrics],
  ]) {
    if (!spec) continue;
    let found;
    try {
      found = extract(block(source, spec.declaration, spec.open, spec.close));
    } catch (err) {
      problems.push(`${facade.name}: could not read ${kind} - ${err.message}`);
      continue;
    }
    if (found.length === 0) {
      problems.push(
        `${facade.name}: ${kind} parsed to zero fields - the extractor for ` +
          `${facade.lang} no longer matches ${facade.file}`,
      );
      continue;
    }
    matrix.push({ facade: facade.name, kind, found });

    for (const field of expected) {
      if (found.includes(field)) {
        if (absent[field]) {
          problems.push(
            `${facade.name}: \`${field}\` is listed as absent ("${absent[field]}") ` +
              `but ${facade.file} declares it - drop it from the \`absent\` map`,
          );
        }
        continue;
      }
      if (absent[field]) continue;
      problems.push(
        `${facade.name}: ${kind} is missing \`${field}\`, which the other ` +
          `facades surface. Add it to ${facade.file}, or record it in this ` +
          `script's \`absent\` map with the reason.`,
      );
    }
  }
}

if (LIST) {
  for (const row of matrix) {
    console.log(`${row.facade} - ${row.kind} (${row.found.length})`);
    console.log(`  ${row.found.join(", ")}`);
  }
}

if (problems.length > 0) {
  console.error("facade field parity: %d problem(s)\n", problems.length);
  for (const p of problems) console.error(`  • ${p}`);
  console.error(
    "\nSee docs/js-facade-entry-mapping.md for why this check exists.",
  );
  process.exit(1);
}

console.log(
  `facade field parity: ok - ${ENTRY_FIELDS.length} entry + ` +
    `${DEFAULTS_FIELDS.length} requestDefaults + ${METRICS_FIELDS.length} ` +
    `metrics fields across ${FACADES.length} facades`,
);
