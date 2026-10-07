/**
 * `maxInMemoryBodyBytes` crosses the bridge as a plain byte count: `0` on the
 * create config means the native default, and a get / session / player bundle
 * carries it only when the caller set one, so native inherits the cache level.
 */
import { describe, it, expect } from "vitest";
import {
  serializeConfig,
  serializeRequestOptions,
  serializeStreamOptions,
} from "../native-media-cache";

describe("maxInMemoryBodyBytes on the wire", () => {
  it("create config carries the cache-level cap, 0 when unset", () => {
    expect(serializeConfig({ name: "t", maxInMemoryBodyBytes: 4096 }).maxInMemoryBodyBytes).toBe(4096);
    expect(serializeConfig({ name: "t" }).maxInMemoryBodyBytes).toBe(0);
  });

  it("get options carry the per-request cap only when set", () => {
    expect(serializeRequestOptions({ maxInMemoryBodyBytes: 2048 }).maxInMemoryBodyBytes).toBe(2048);
    expect("maxInMemoryBodyBytes" in serializeRequestOptions({})).toBe(false);
  });

  it("the <StreamingVideo> options bundle carries it", () => {
    const { streamOptionsJson } = serializeStreamOptions(
      { maxInMemoryBodyBytes: 1024 },
      "network-only",
    );
    expect(JSON.parse(streamOptionsJson!).maxInMemoryBodyBytes).toBe(1024);
  });
});
