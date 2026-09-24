import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// React Native's JavaScriptCore on Android has no BigInt. Babel cannot lower a
// BigInt literal, so one anywhere in core fails the parse of the whole app
// bundle there - every screen, not just the code path that used it.
const SRC = join(__dirname, "..");
const BIGINT = /\b\d[\d_]*n\b|\b0[xob][\da-f_]+n\b|\bBigInt\s*\(|\b[gs]etBig(Ui|I)nt64\b/i;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sources(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

describe("shipped core source", () => {
  it("uses no BigInt", () => {
    const hits = sources(SRC).flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .map((line, i) => ({ line, at: `${relative(SRC, path)}:${i + 1}` }))
        .filter(({ line }) => !/^\s*(\/\/|\*)/.test(line) && BIGINT.test(line))
        .map(({ at, line }) => `${at}  ${line.trim()}`),
    );
    expect(hits).toEqual([]);
  });
});
