import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Capacitor dispatches a JS call only to methods the iOS plugin lists in
// `pluginMethods`; anything implemented but unlisted rejects as unimplemented.
// Under SwiftPM that list is the only registration there is.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const swift = read("../../ios/Sources/MediaCachePlugin/MediaCachePlugin.swift");
const kotlin = read("../../android/src/main/java/dev/mediacache/capacitor/MediaCachePlugin.kt");

const names = (source: string, pattern: RegExp) =>
  [...source.matchAll(pattern)].map((m) => m[1]).sort();

const iosListed = names(swift, /CAPPluginMethod\(name: "(\w+)"/g);
const iosImplemented = names(swift, /@objc func (\w+)\(_ call: CAPPluginCall\)/g);
const androidImplemented = names(kotlin, /@PluginMethod[^\n]*\n\s*fun (\w+)/g);

describe("native plugin methods", () => {
  it("iOS lists every method it implements, once", () => {
    expect(iosImplemented.length).toBeGreaterThan(0);
    expect(iosListed).toEqual(iosImplemented);
  });

  it("iOS and Android implement the same methods", () => {
    expect(androidImplemented).toEqual(iosImplemented);
  });
});
