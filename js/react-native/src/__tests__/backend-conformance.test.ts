/**
 * `src/backend-contract.ts` is a generated copy of the JS core's
 * `MediaCacheBackend` (see scripts/gen-rn-shared.mjs). The binding
 * implements the copy so that a native-only app never needs `media-cache`
 * installed - which means nothing at build time would notice if the two
 * drifted apart, and a cache built with `createReactNativeCache` would then
 * reject a backend it should accept.
 *
 * Here in the monorepo both packages exist, so this file asserts the two are
 * mutually assignable. The type assertions below are checked by
 * `make build-bridges-web` (tsc over `src/`); the runtime test catches the
 * likelier failure - someone hand-edits the generated file, or regenerates
 * only one half.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type * as Core from "media-cache/react-native";
import type * as Copy from "../backend-contract";

// ── Compile-time: the copy and the original describe the same shapes ────────
//
// Mutual assignability rather than exact identity: the two files are
// byte-identical apart from the import lines, so what is actually under test
// is that the names the copy resolves locally still mean the same thing in
// both packages - the vocabulary ones (CacheStrategy,
// DownloadPriority-as-Priority, PutData, SignedUrlResolver, VideoShape) and
// the five shapes the contract no longer declares at all, which the copy
// resolves from this package's `types.ts` and the core from its
// `facade-types.ts` / `facade-entry.ts`. For those five this is the whole
// check: nothing else compares the two declarations.

type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;

/**
 * `_log` is the one field that legitimately differs: each package types it as
 * its own `Log` facade, and the two are near-copies rather than the same type
 * - the core's has `at()` for per-call levels, the binding's has `deliver()`
 * for records forwarded up from native. The field is `@internal` and optional,
 * so the difference never reaches a caller. Everything else must match.
 */
type _Backend = Assert<
  Mutual<Omit<Core.MediaCacheBackend, "_log">, Omit<Copy.MediaCacheBackend, "_log">>
>;
type _Get = Assert<Mutual<Core.BackendGetOptions, Copy.BackendGetOptions>>;
type _Put = Assert<Mutual<Core.BackendPutOptions, Copy.BackendPutOptions>>;
type _Prefetch = Assert<Mutual<Core.BackendPrefetchItem, Copy.BackendPrefetchItem>>;
type _Entry = Assert<Mutual<Core.BackendCacheEntry, Copy.BackendCacheEntry>>;
type _Event = Assert<Mutual<Core.BackendCacheEvent, Copy.BackendCacheEvent>>;
type _Media = Assert<Mutual<Core.BackendCachedMedia, Copy.BackendCachedMedia>>;
type _Stats = Assert<Mutual<Core.BackendCacheStats, Copy.BackendCacheStats>>;
type _Metrics = Assert<Mutual<Core.BackendCacheMetrics, Copy.BackendCacheMetrics>>;
type _Source = Assert<Mutual<Core.BackendVideoSource, Copy.BackendVideoSource>>;
type _Store = Assert<Mutual<Core.BackendVideoMemberStore, Copy.BackendVideoMemberStore>>;

// ── Runtime: the copy is still a copy ───────────────────────────────────────

const HERE = dirname(fileURLToPath(import.meta.url));
const COPY = join(HERE, "..", "backend-contract.ts");
const ORIGINAL = join(HERE, "../../../core/src/react-native/backend.ts");

/**
 * Drop the generated banner and neutralise the rewritten module specifiers.
 * The import block is matched across lines because the two files wrap it
 * differently once the alias rewrite changes its width.
 */
function body(source: string): string {
  return source
    .replace(/^import type \{[\s\S]*?\} from "[^"]+";\n/gm, "")
    .split("\n")
    .filter((line) => !line.startsWith("//"))
    .join("\n")
    .replace(/import\("[^"]+"\)/g, 'import("…")')
    .trim();
}

describe("backend contract copy", () => {
  it("is byte-identical to the core's, apart from the module specifiers", () => {
    expect(body(readFileSync(COPY, "utf8"))).toBe(body(readFileSync(ORIGINAL, "utf8")));
  });

  it("carries the generated banner, so nobody edits it by hand", () => {
    expect(readFileSync(COPY, "utf8")).toContain("GENERATED FILE - do not edit");
  });
});
