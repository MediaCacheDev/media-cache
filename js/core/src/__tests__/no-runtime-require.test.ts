import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Nothing we ship may resolve a package by name at runtime.
 *
 * tsup turns a `require("x")` that survives into the build into its own
 * `__require("x")` helper. Metro rewrites `require("x")` and leaves
 * `__require("x")` alone, so the string reaches its runtime resolver, which
 * only knows the numeric ids it assigned at bundle time. Development builds
 * throw from a branch a `catch` can see; release builds route the miss through
 * `guardedLoadModule`, which reports it as **fatal** and never rethrows. The
 * app dies on launch with `Requiring unknown module "x"`, the surrounding
 * `try`/`catch` having had no say in it.
 *
 * That is invisible in review — the source reads as a guarded require — and
 * invisible in testing, because every development build takes the branch that
 * behaves. So it is asserted here, against the built output, where the helper
 * either appears or does not. Reach for a dynamic `import()` instead: Metro
 * resolves the specifier at bundle time and the fatal path is never involved.
 */
const DIST = join(__dirname, "..", "..", "dist");

/** Comments quote the pattern; only real calls count. */
function stripComments(source: string): string {
  return source
    .split("\n")
    .filter((line) => {
      const trimmed = line.trimStart();
      return !trimmed.startsWith("//") && !trimmed.startsWith("*") && !trimmed.startsWith("/*");
    })
    .join("\n");
}

const bundles = readdirSync(DIST).filter((f) => f.endsWith(".js") || f.endsWith(".cjs"));

describe("built output — no runtime resolution by name", () => {
  it("has bundles to check", () => {
    expect(bundles.length).toBeGreaterThan(0);
  });

  it.each(bundles)("%s calls no __require()", (file) => {
    const source = stripComments(readFileSync(join(DIST, file), "utf8"));
    const calls = [...source.matchAll(/__require\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
    expect(
      [...new Set(calls)],
      `${file} resolves these by name at runtime, which is fatal under Metro in ` +
        `release builds — use a dynamic import()`,
    ).toEqual([]);
  });
});
