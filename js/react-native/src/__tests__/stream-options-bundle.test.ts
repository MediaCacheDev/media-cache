/**
 * The `<StreamingVideo>` options bundle is read by Kotlin
 * `GetOptions.fromJsonString` and iOS `MCKitCache.parseOptions`, and both feed
 * the HLS member store as well as the progressive request. These are the wire
 * keys they read - renaming one silently drops the option on adaptive video.
 */
import { describe, it, expect } from "vitest";
import { serializeStreamOptions } from "../native-media-cache";

describe("<StreamingVideo> options bundle", () => {
  it("carries every request field the native player parsers read", () => {
    const { streamOptionsJson } = serializeStreamOptions(
      {
        ttl: 120,
        ignoreServerHeaders: true,
        tags: ["a"],
        pinned: true,
        priority: "high",
        retry: { transport: { maxRetries: 2 } },
        timeouts: { stallMs: 45_000 },
      },
      "cache-first",
    );
    const bundle = JSON.parse(streamOptionsJson!);

    expect(bundle.ttl).toBe(120);
    expect(bundle.ignoreServerHeaders).toBe(1);
    expect(bundle.tags).toEqual(["a"]);
    expect(bundle.pinned).toBe(true);
    expect(bundle.priority).toBe(0);
    expect(JSON.parse(bundle.retryConfigJson)).toEqual({ transport: { maxRetries: 2 } });
    expect(bundle.timeouts).toEqual({ stallMs: 45_000 });
  });

  it("sends the unset sentinels the parsers treat as inherit", () => {
    const bundle = JSON.parse(serializeStreamOptions({}, "cache-first").streamOptionsJson!);

    expect(bundle.ttl).toBe(-1);
    expect(bundle.ignoreServerHeaders).toBe(0);
    expect(bundle.priority).toBe(1);
    expect("retryConfigJson" in bundle).toBe(false);
    expect("timeouts" in bundle).toBe(false);
  });
});
