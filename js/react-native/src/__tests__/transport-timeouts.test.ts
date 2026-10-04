/**
 * Transport timeouts cross the bridge as a nested `timeouts: {connectMs,
 * stallMs}` object on every path, and are omitted when unset so the native
 * side inherits the cache-level value (or its own defaults).
 */
import { describe, it, expect } from "vitest";
import {
  mergePrefetchOptions,
  serializeConfig,
  serializeRequestOptions,
  serializeStreamOptions,
  serializeVideoMemberStoreConfig,
} from "../native-media-cache";
import type { GetOptions } from "../types";

describe("transport timeouts on the wire", () => {
  it("create config carries the nested object the config parser reads", () => {
    const result = serializeConfig({ name: "t", timeouts: { stallMs: 45_000 } });
    expect(result.timeouts).toEqual({ stallMs: 45_000 });
  });

  it("create config omits timeouts when none are configured", () => {
    expect("timeouts" in serializeConfig({ name: "t" })).toBe(false);
  });

  it("get options carry only the fields the caller set", () => {
    const opts: GetOptions = { timeouts: { connectMs: 2_000 } };
    const wire = serializeRequestOptions(opts);
    expect(wire.timeouts).toEqual({ connectMs: 2_000 });
  });

  it("get options omit timeouts when unset", () => {
    expect("timeouts" in serializeRequestOptions({})).toBe(false);
  });

  it("the <StreamingVideo> options bundle carries them", () => {
    const { streamOptionsJson } = serializeStreamOptions(
      { timeouts: { stallMs: 5_000 } },
      "cache-first",
    );
    expect(JSON.parse(streamOptionsJson!).timeouts).toEqual({ stallMs: 5_000 });
  });

  it("video member store config carries them", () => {
    const wire = serializeVideoMemberStoreConfig({ timeouts: { connectMs: 1_000 } }, false);
    expect(wire.timeouts).toEqual({ connectMs: 1_000 });
  });

  it("prefetch merges item timeouts over shared ones field by field", () => {
    const merged = mergePrefetchOptions(
      { timeouts: { connectMs: 1_000, stallMs: 2_000 } },
      { timeouts: { stallMs: 3_000 } },
    );
    expect(merged.timeouts).toEqual({ connectMs: 1_000, stallMs: 3_000 });
  });
});
