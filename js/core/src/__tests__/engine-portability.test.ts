import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// React Native's JavaScriptCore on Android is a 2019 WebKit build. It has no
// BigInt, and Babel cannot lower a BigInt literal, so one anywhere in core
// fails the parse of the whole app bundle there - every screen, not just the
// code path that used it. It also has no `atob`/`btoa`; those fail only at the
// call, so they hide until a user reaches that path.
const SRC = join(__dirname, "..");
const BIGINT = /\b\d[\d_]*n\b|\b0[xob][\da-f_]+n\b|\bBigInt\s*\(|\b[gs]etBig(Ui|I)nt64\b/i;
const ATOB = /\b(atob|btoa)\s*\(/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sources(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

function hits(pattern: RegExp, skip: (rel: string) => boolean = () => false): string[] {
  return sources(SRC)
    .filter((path) => !skip(relative(SRC, path)))
    .flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .map((line, i) => ({ line, at: `${relative(SRC, path)}:${i + 1}` }))
        .filter(({ line }) => !/^\s*(\/\/|\*)/.test(line) && pattern.test(line))
        .map(({ at, line }) => `${at}  ${line.trim()}`),
    );
}

describe("shipped core source", () => {
  it("uses no BigInt", () => {
    expect(hits(BIGINT)).toEqual([]);
  });

  it("calls atob/btoa only in browser-only code", () => {
    // Service workers only run in browsers, which always have both.
    expect(hits(ATOB, (rel) => rel.startsWith("sw/"))).toEqual([]);
  });
});
