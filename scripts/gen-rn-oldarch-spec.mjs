#!/usr/bin/env node
/**
 * Generates the old-architecture base class for the React Native Android module
 * from the TurboModule spec.
 *
 * On new arch, codegen turns `src/NativeMediaCache.ts` into an abstract
 * `NativeMediaCacheSpec` and `MediaCacheModule` overrides it. Old arch gets no
 * codegen, so the same abstract surface has to exist by other means for the
 * module's `override fun`s to resolve - hence a hand-written twin, which drifted
 * the moment a method was added to the spec without being mirrored: a consuming
 * app on `newArchEnabled=false` failed with "'prefetchStream' overrides
 * nothing", while our own new-arch example app compiled clean. Generating the
 * twin removes the chance to forget.
 *
 *   node scripts/gen-rn-oldarch-spec.mjs            # write
 *   node scripts/gen-rn-oldarch-spec.mjs --check    # verify, exit 1 on drift
 *
 * Same contract as `scripts/gen-rn-shared.mjs` and
 * `website/scripts/sync-docs.mjs --check`.
 *
 * The TS → Kotlin mapping below is the one React Native's own codegen applies.
 * A type it does not name is an error rather than a guess, so a spec that
 * reaches for something new surfaces here instead of as a Kotlin compile error
 * in someone else's app.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = "scripts/gen-rn-oldarch-spec.mjs";
const CHECK = process.argv.includes("--check");

const SOURCE = "js/react-native/src/NativeMediaCache.ts";
const TARGET =
  "js/react-native/android/src/oldarch/java/dev/mediacache/reactnative/MediaCacheModuleSpec.kt";

// Argument types, as RN codegen maps them.
const PARAM_TYPES = {
  number: "Double",
  string: "String",
  "string | null": "String?",
  boolean: "Boolean",
  Object: "ReadableMap",
  "string[]": "ReadableArray",
};

// Return types. A promise becomes a trailing `promise: Promise` parameter and a
// Unit return; a synchronous method keeps its value.
const SYNC_RETURNS = {
  void: "",
  boolean: ": Boolean",
  string: ": String",
};

function fail(message) {
  console.error(`gen-rn-oldarch-spec: ${message}`);
  process.exit(1);
}

function parseSpec(source) {
  const marker = "export interface Spec";
  const at = source.indexOf(marker);
  if (at < 0) fail(`no \`${marker}\` in ${SOURCE}.`);

  // Methods are the two-space-indented `name(...): Ret;` members of the
  // interface. Doc comments in between are indented further or start with `*`,
  // so they cannot match.
  const methods = [];
  const re = /^ {2}(\w+)\s*\(([^)]*)\)\s*:\s*([^;]+);/gm;
  let m;
  while ((m = re.exec(source.slice(at))) !== null) {
    methods.push({ name: m[1], params: m[2], returns: m[3].trim() });
  }
  if (methods.length === 0) fail(`parsed no methods out of ${SOURCE}.`);
  return methods;
}

function kotlinParams(method) {
  return (method.params.split(",") ?? [])
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const [name, type] = p.split(":").map((s) => s.trim());
      const kotlin = PARAM_TYPES[type];
      if (!kotlin) {
        fail(
          `${method.name}(${name}: ${type}) uses a type this script does not ` +
            `know. Add it to PARAM_TYPES in ${SCRIPT}.`,
        );
      }
      return `${name}: ${kotlin}`;
    });
}

function kotlinSignature(method) {
  const params = kotlinParams(method);
  if (method.returns.startsWith("Promise<")) {
    params.push("promise: Promise");
    return `    abstract fun ${method.name}(${params.join(", ")})`;
  }
  const ret = SYNC_RETURNS[method.returns];
  if (ret === undefined) {
    fail(
      `${method.name}() returns \`${method.returns}\`, which this script does ` +
        `not know. Add it to SYNC_RETURNS in ${SCRIPT}.`,
    );
  }
  return `    abstract fun ${method.name}(${params.join(", ")})${ret}`;
}

function generate() {
  const source = readFileSync(join(REPO_ROOT, SOURCE), "utf8");
  const methods = parseSpec(source);
  return `// ─────────────────────────────────────────────────────────────────────────────
// GENERATED FILE - do not edit.
//
//   source:     ${SOURCE}
//   regenerate: make gen-rn-oldarch-spec
//
// Mirrors the abstract surface codegen generates for new arch
// (NativeMediaCacheSpec), which old arch does not get. Identical signatures are
// what let MediaCacheModule say \`override\` regardless of architecture.
// ─────────────────────────────────────────────────────────────────────────────

package dev.mediacache.reactnative

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap

abstract class MediaCacheModuleSpec(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
${methods.map(kotlinSignature).join("\n")}
}
`;
}

const generated = generate();
const path = join(REPO_ROOT, TARGET);

if (!CHECK) {
  writeFileSync(path, generated);
  console.log(`gen-rn-oldarch-spec: wrote ${TARGET}`);
} else {
  let current = null;
  try {
    current = readFileSync(path, "utf8");
  } catch {
    fail(`${TARGET} is missing - run \`make gen-rn-oldarch-spec\`.`);
  }
  if (current !== generated) {
    console.error(`gen-rn-oldarch-spec: ${TARGET} is out of date with ${SOURCE}.`);
    fail("run `make gen-rn-oldarch-spec` and commit the result.");
  }
  console.log("gen-rn-oldarch-spec: old-arch spec up to date.");
}
