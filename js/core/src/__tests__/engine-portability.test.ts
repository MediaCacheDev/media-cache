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
// Its JavaScriptCore on iOS and Android also lacks TextEncoder and TextDecoder,
// which also fail only at the call; utf8.ts falls back when they're missing.
const TEXT_CODEC = /\bnew\s+Text(En|De)coder\b/;
// Metro tries to resolve every literal `import()` specifier, and Expo's release
// serializer fails the whole bundle on one it can't ("Chunk containing module
// not found"), so a Node built-in imported by name breaks every Expo app's
// release build. Code that needs one at runtime goes through an opaque import.
const NODE_BUILTIN_IMPORT =
  /\bimport\s*\(\s*(\/\*.*?\*\/\s*)?["'`](node:|(fs|path|os|crypto|stream|url|child_process)(\/|["'`]))/;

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

  it("constructs TextEncoder/TextDecoder only in utf8.ts and browser-only code", () => {
    expect(
      hits(TEXT_CODEC, (rel) => rel === "utf8.ts" || rel.startsWith("web/") || rel.startsWith("sw/")),
    ).toEqual([]);
  });

  it("imports no Node built-in by name with a dynamic import outside the Node entry", () => {
    expect(hits(NODE_BUILTIN_IMPORT, (rel) => rel.startsWith("node/"))).toEqual([]);
  });
});
