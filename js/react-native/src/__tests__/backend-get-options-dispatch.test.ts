/**
 * Dispatch tests for per-request `headers` and `retry` on the UNIFIED backend
 * path (the shared `MediaCache.get`), as opposed to the direct `MediaCache.get`
 * path already covered by `get-dispatch.test.ts`.
 *
 * The distinction matters because these are two different call paths to the
 * same native core, and only the direct one used to carry these fields.
 * `NativeMediaCache.get` hand-copies an allowlist of options into
 * `MediaCache.get` (it has to: `onProgress` is a JS closure and cannot
 * cross), and `headers` / `retry` were simply missing from that list. So the
 * hooks and the class HOCs - which all reach native through this seam -
 * accepted an auth header and silently dropped it.
 *
 * Native has supported both fields the whole time (C++ `GetOptions.headers`
 * and `.retry`, reached via `serializeRequestOptions`' `headers` and
 * `retryConfigJson` keys), which is why these assertions read the wire dict:
 * anything less would not prove the field survives the crossing.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> })
  .__mockNm;

import { NativeMediaCache } from "../native-media-cache";
import type { RetryConfig } from "../types";

describe("NativeMediaCache.get - headers and retry dispatch", () => {
  let backend: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    // Force the bridge path (the mock never installs the JSI host fns) so the
    // serialised opts object is observable on `nm.get`.
    delete (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes;
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    backend = await NativeMediaCache.create({ name: "backend-get-dispatch" });
  });

  function nativeGetOpts(): Record<string, unknown> {
    const getMock = __mockNm.get as ReturnType<typeof vi.fn>;
    expect(getMock).toHaveBeenCalledTimes(1);
    return getMock.mock.calls[0][2] as Record<string, unknown>;
  }

  it("forwards headers through the unified backend to the native bridge", async () => {
    await backend.get("https://cdn.test/authed.jpg", {
      headers: { Authorization: "Bearer t0ken" },
    });
    expect(nativeGetOpts().headers).toEqual({ Authorization: "Bearer t0ken" });
  });

  it("forwards retry as retryConfigJson", async () => {
    const retry: RetryConfig = { http: { enabled: true, maxRetries: 5 } };
    await backend.get("https://cdn.test/flaky.jpg", { retry });
    // Native parses this with `parseRetryPolicyJson`, so the wire value is a
    // JSON string rather than a dict.
    expect(JSON.parse(nativeGetOpts().retryConfigJson as string)).toEqual(retry);
  });

  it("omits both from the wire when the caller supplies neither", async () => {
    await backend.get("https://cdn.test/plain.jpg");
    const opts = nativeGetOpts();
    expect(opts).not.toHaveProperty("headers");
    expect(opts).not.toHaveProperty("retryConfigJson");
  });

  it("carries headers alongside the rest of the allowlist", async () => {
    // Guards the allowlist as a whole: a future field added to
    // BackendGetOptions without a copy line in `NativeMediaCache.get` is the
    // exact bug this file exists for.
    await backend.get("https://cdn.test/all.jpg", {
      headers: { "X-Tenant": "acme" },
      retry: { transport: { maxRetries: 2 } },
      strategy: "network-first",
      priority: "high",
      ttl: 60,
      tags: ["hero"],
      cacheKey: "all",
      pinned: true,
      version: "v2",
    });
    const opts = nativeGetOpts();
    expect(opts.headers).toEqual({ "X-Tenant": "acme" });
    expect(JSON.parse(opts.retryConfigJson as string)).toEqual({
      transport: { maxRetries: 2 },
    });
    expect(opts.cacheKey).toBe("all");
    expect(opts.ttl).toBe(60);
    expect(opts.tags).toEqual(["hero"]);
    expect(opts.pinned).toBe(true);
    expect(opts.version).toBe("v2");
  });
});
