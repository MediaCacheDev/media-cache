import { describe, it, expect, vi } from "vitest";
import { createStreamingSession } from "../streaming-cache.js";
import { RangeStore } from "../../range-store.js";
import { TeeBuffer } from "../../tee-buffer.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { CacheEventEmitter } from "../../event-emitter.js";
import { resolveRetryOptions } from "../../retry.js";

const FILE_SIZE = 64 * 1024;

function makeData(size: number): ArrayBuffer {
  const buf = new ArrayBuffer(size);
  const view = new Uint8Array(buf);
  for (let i = 0; i < size; i++) view[i] = i & 0xff;
  return buf;
}

/**
 * Range fetcher that fails the first `failTimes` GET requests with `failStatus`
 * (a transient server error), then serves real 206 slices. HEAD always 200.
 * Honors `init.signal` so abort propagation can be exercised.
 */
function makeFetcher(opts: { failTimes?: number; failStatus?: number } = {}) {
  const { failTimes = 0, failStatus = 503 } = opts;
  const data = makeData(FILE_SIZE);
  const state = { getCalls: 0, headCalls: 0 };

  const fn = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "HEAD") {
      state.headCalls++;
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(data.byteLength),
          "Accept-Ranges": "bytes",
        },
      });
    }

    state.getCalls++;
    if (state.getCalls <= failTimes) {
      return new Response(null, { status: failStatus });
    }

    const h = (init?.headers as Record<string, string> | undefined) ?? {};
    const m = h["Range"]?.match(/bytes=(\d+)-(\d*)/);
    const start = m ? parseInt(m[1], 10) : 0;
    const end = m && m[2] ? parseInt(m[2], 10) + 1 : data.byteLength;
    const slice = data.slice(start, end);
    return new Response(new Uint8Array(slice) as unknown as BodyInit, {
      status: 206,
      headers: {
        "Content-Range": `bytes ${start}-${end - 1}/${data.byteLength}`,
        "Content-Length": String(slice.byteLength),
        "Accept-Ranges": "bytes",
      },
    });
  });

  return { fn, state };
}

function makeSession(
  fetcher: ReturnType<typeof makeFetcher>["fn"],
  config: Parameters<typeof createStreamingSession>[5] = {},
) {
  const storage = new MemoryStorageAdapter();
  const tee = new TeeBuffer({ defaultCapacity: 1 * 1024 * 1024 });
  const rangeStore = new RangeStore(storage, tee, { mode: "chunked" });
  const emitter = new CacheEventEmitter();
  return createStreamingSession("vid:retry", "https://cdn.example.com/v.mp4", rangeStore, fetcher, emitter, config);
}

// Fast retry policy so the test doesn't sleep on real backoff curves.
const FAST_RETRY = resolveRetryOptions(
  {
    http: { enabled: true, maxRetries: 3, backoff: "fixed", backoffDelayMs: 1, backoffJitter: 0 },
    transport: { backoff: "fixed", backoffDelayMs: 1, backoffJitter: 0 },
  },
  undefined,
)!;

describe("streaming-cache — retry + signal parity", () => {
  it("retries a transient 5xx range fetch when a retry policy is configured", async () => {
    const { fn, state } = makeFetcher({ failTimes: 2, failStatus: 503 });
    const session = makeSession(fn, { retryOptions: FAST_RETRY });

    await session.requestRange(0, 100);

    // 2 failed GETs (503) + 1 success during probe — proves the gap fetch was retried.
    expect(state.getCalls).toBe(3);
    expect(await session.hasRange(0, 100)).toBe(true);
  });

  it("fails fast on a 5xx when no retry policy is configured (single attempt)", async () => {
    const { fn, state } = makeFetcher({ failTimes: 99, failStatus: 503 });
    const session = makeSession(fn /* no retryOptions */);

    await expect(session.requestRange(0, 100)).rejects.toBeTruthy();
    expect(state.getCalls).toBe(1);
  });

  it("does NOT retry a non-retryable 4xx even with a retry policy", async () => {
    const { fn, state } = makeFetcher({ failTimes: 99, failStatus: 404 });
    const session = makeSession(fn, { retryOptions: FAST_RETRY });

    await expect(session.requestRange(0, 100)).rejects.toBeTruthy();
    // 404 is not retryable → single GET attempt despite maxRetries: 3.
    expect(state.getCalls).toBe(1);
  });

  it("an external abort signal cancels fetches", async () => {
    const { fn } = makeFetcher({ failTimes: 0 });
    const ac = new AbortController();
    ac.abort();
    const session = makeSession(fn, { retryOptions: FAST_RETRY, signal: ac.signal });

    await expect(session.requestRange(0, 100)).rejects.toBeTruthy();
  });
});
