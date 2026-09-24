/**
 * The native module graph must not reach `media-cache`.
 *
 * `media-cache-react-native` is the C++ core's package: an app that ships only
 * iOS and Android installs it alone and never runs a line of the JS engine
 * (docs/react-native-core-peer-dependency.md §10). That claim is easy to state
 * and easy to break - a convenience re-export, a `import type` from the core, a
 * deferred `await import()` that Metro resolves at build time anyway - so this
 * test walks the graph the way Metro does and fails on the first core
 * specifier it can reach from the native entry.
 *
 * Web is deliberately not covered: `index.web.ts` runs under react-native-web,
 * where `media-cache` is present and provides the engine.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const NATIVE_ENTRY = join(SRC, "index.ts");

/** Metro's platform-extension order for a native build. */
const EXTENSIONS = [
  ".native.tsx",
  ".native.ts",
  ".tsx",
  ".ts",
  "/index.native.tsx",
  "/index.native.ts",
  "/index.tsx",
  "/index.ts",
];

function resolveRelative(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  for (const ext of EXTENSIONS) {
    const candidate = base + ext;
    if (existsSync(candidate)) return candidate;
  }
  return existsSync(base) ? base : null;
}

/** Comments hold example imports; only real statements count. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function specifiersOf(source: string): string[] {
  const code = stripComments(source);
  const found: string[] = [];
  // `[^;'"]` spans newlines for multi-line import lists but stops at the
  // statement terminator, so the match can never run into the next import.
  const statement =
    /(?:^|\n)\s*(?:import|export)\s(?:[^;'"]|'[^']*'|"[^"]*")*?from\s*['"]([^'"]+)['"]/g;
  const sideEffect = /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g;
  const dynamic = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  // `require()` counts as much as `import` does. Metro resolves a literal
  // specifier at build time whether or not the call sits in a try/catch - the
  // components used to reach the core that way, and the omission here is why
  // nothing noticed (docs/react-native-core-peer-dependency.md §15).
  const cjs = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const re of [statement, sideEffect, dynamic, cjs]) {
    for (const match of code.matchAll(re)) found.push(match[1]);
  }
  return found;
}

/** Every file Metro would pull in for iOS/Android, with the path that got us there. */
function walkNativeGraph(): { files: Set<string>; violations: string[] } {
  const files = new Set<string>();
  const violations: string[] = [];
  const queue: Array<{ file: string; from: string[] }> = [
    { file: NATIVE_ENTRY, from: [] },
  ];

  while (queue.length) {
    const { file, from } = queue.shift()!;
    if (files.has(file)) continue;
    files.add(file);

    for (const specifier of specifiersOf(readFileSync(file, "utf8"))) {
      if (specifier === "media-cache" || specifier.startsWith("media-cache/")) {
        const trail = [...from, file].map((f) => f.slice(SRC.length + 1)).join(" → ");
        violations.push(`${trail}\n    imports "${specifier}"`);
        continue;
      }
      if (!specifier.startsWith(".")) continue; // react, react-native, node builtins
      const target = resolveRelative(file, specifier);
      if (target) queue.push({ file: target, from: [...from, file] });
    }
  }

  return { files, violations };
}

describe("native module graph", () => {
  const { files, violations } = walkNativeGraph();

  it("never reaches the JS core", () => {
    expect(
      violations,
      "media-cache is an optional peer. Anything reachable from the native entry " +
        "makes it mandatory for native-only apps:\n\n" +
        violations.join("\n\n") +
        "\n",
    ).toEqual([]);
  });

  it("reaches the native components and the no-op web helpers", () => {
    const names = [...files].map((f) => f.slice(SRC.length + 1));
    expect(names).toContain("CachedVideo.tsx");
    expect(names).toContain("StreamingVideo.tsx");
    expect(names).toContain("web-helpers.ts");
  });

  it("reaches the backend implementation, so the walk is not trivially empty", () => {
    const names = [...files].map((f) => f.slice(SRC.length + 1));
    expect(names).toContain("native-media-cache.ts");
    expect(names).toContain("backend-contract.ts");
    expect(files.size).toBeGreaterThan(8);
  });
});

/**
 * The scanner missed `require()` once, and the components reached the core
 * through the gap for as long as it was open - a try/catch that reads as
 * optional and is not, because Metro resolves the literal at build time. The
 * walk above cannot fail on a form it does not look for, so the forms are
 * checked here directly.
 */
describe("specifier scanner", () => {
  it("sees every form Metro resolves", () => {
    const found = specifiersOf(
      [
        `import { a } from "./static";`,
        `import "./side-effect";`,
        `export { b } from "./re-export";`,
        `const c = await import("./dynamic");`,
        `try { require("./cjs"); } catch {}`,
      ].join("\n"),
    );
    expect(found.sort()).toEqual([
      "./cjs",
      "./dynamic",
      "./re-export",
      "./side-effect",
      "./static",
    ]);
  });

  it("ignores the example imports in comments", () => {
    expect(specifiersOf(`// import { a } from "media-cache";`)).toEqual([]);
    expect(specifiersOf(`/** import { a } from "media-cache"; */`)).toEqual([]);
  });
});
