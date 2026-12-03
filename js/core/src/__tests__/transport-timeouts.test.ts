/**
 * Transport timeouts: `connectMs` bounds the wait for response headers (with
 * `stallMs` on top), `stallMs` bounds every gap between body chunks, and a
 * timeout is a transport failure the retry lane can recover from.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { NetworkTimeoutError } from "../errors.js";
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_STALL_TIMEOUT_MS,
  resolveTimeouts,
  withTransportTimeouts,
} from "../transport-timeouts.js";
import type { Fetcher, FetcherInit } from "../types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Never answers; rejects with an AbortError once its signal fires. */
function silentFetcher(seen: { signal?: AbortSignal } = {}): Fetcher {
  return (_url, init) =>
    new Promise<Response>((_, reject) => {
      seen.signal = init?.signal ?? undefined;
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("aborted", "AbortError")),
      );
    });
}

/** Sends `chunks` with `gapMs` between them, then optionally hangs forever. */
function chunkedResponse(chunks: number, gapMs: number, hangAfter = false): Response {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(sink) {
      if (sent === chunks) {
        if (hangAfter) return new Promise<void>(() => {});
        sink.close();
        return;
      }
      if (sent > 0) await sleep(gapMs);
      sink.enqueue(new Uint8Array([sent++]));
    },
  });
  return new Response(body, { status: 200 });
}

describe("resolveTimeouts", () => {
  it("falls back to the defaults", () => {
    expect(resolveTimeouts()).toEqual({
      connectMs: DEFAULT_CONNECT_TIMEOUT_MS,
      stallMs: DEFAULT_STALL_TIMEOUT_MS,
    });
  });

  it("layers the request over the cache config field by field", () => {
    expect(resolveTimeouts({ stallMs: 3000 }, { connectMs: 1000, stallMs: 2000 })).toEqual({
      connectMs: 1000,
      stallMs: 3000,
    });
  });

  it("treats zero as unset", () => {
    expect(resolveTimeouts({ connectMs: 0 }, { connectMs: 1000 }).connectMs).toBe(1000);
  });
});

describe("withTransportTimeouts", () => {
  it("gives up on a server that never sends headers", async () => {
    const seen: { signal?: AbortSignal } = {};
    const fetcher = withTransportTimeouts(silentFetcher(seen), { connectMs: 20, stallMs: 20 });

    const started = Date.now();
    await expect(fetcher("https://cdn.test/a")).rejects.toBeInstanceOf(NetworkTimeoutError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
    expect(seen.signal?.aborted).toBe(true);
  });

  it("gives up on a body that stops arriving", async () => {
    const fetcher = withTransportTimeouts(async () => chunkedResponse(2, 5, true), {
      stallMs: 40,
    });

    const response = await fetcher("https://cdn.test/a");
    await expect(response.arrayBuffer()).rejects.toBeInstanceOf(NetworkTimeoutError);
  });

  it("lets a slow but steady body run longer than both timeouts", async () => {
    const fetcher = withTransportTimeouts(async () => chunkedResponse(8, 20), {
      connectMs: 30,
      stallMs: 60,
    });

    const response = await fetcher("https://cdn.test/a");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(Array.from(bytes)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("keeps the response status, headers and url", async () => {
    const inner: Fetcher = async () => {
      const r = new Response("ok", { status: 206, headers: { "Content-Range": "bytes 0-1/2" } });
      Object.defineProperty(r, "url", { value: "https://cdn.test/final" });
      return r;
    };
    const response = await withTransportTimeouts(inner)("https://cdn.test/a");

    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 0-1/2");
    expect(response.url).toBe("https://cdn.test/final");
    expect(await response.text()).toBe("ok");
  });

  it("lets a request override the cache config, and does not forward timeouts", async () => {
    let forwarded: FetcherInit | undefined;
    const inner: Fetcher = async (_url, init) => {
      forwarded = init;
      return chunkedResponse(1, 0, true);
    };
    const fetcher = withTransportTimeouts(inner, { connectMs: 5000, stallMs: 5000 });

    const response = await fetcher("https://cdn.test/a", { timeouts: { stallMs: 20 } });
    await expect(response.arrayBuffer()).rejects.toBeInstanceOf(NetworkTimeoutError);
    expect(forwarded && "timeouts" in forwarded).toBe(false);
  });

  it("counts progress reports as progress while waiting for a buffered response", async () => {
    const inner: Fetcher = async (_url, init) => {
      for (let i = 0; i < 6; i++) {
        await sleep(15);
        init?.onProgress?.({ bytesReceived: i + 1, totalBytes: 6 });
      }
      return new Response("done");
    };
    const onProgress = vi.fn();
    const fetcher = withTransportTimeouts(inner, { connectMs: 10, stallMs: 40 });

    const response = await fetcher("https://cdn.test/a", { onProgress });
    expect(await response.text()).toBe("done");
    expect(onProgress).toHaveBeenCalledTimes(6);
  });

  it("reports the caller's abort as an abort, not a timeout", async () => {
    const outer = new AbortController();
    const fetcher = withTransportTimeouts(silentFetcher(), { connectMs: 5000, stallMs: 5000 });

    const pending = fetcher("https://cdn.test/a", { signal: outer.signal });
    outer.abort();
    const err = await pending.catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(NetworkTimeoutError);
    expect((err as Error).name).toBe("AbortError");
  });

  it("passes a response without a body stream through untouched", async () => {
    const plain = { ok: true, status: 200, body: null } as unknown as Response;
    const response = await withTransportTimeouts(async () => plain)("https://cdn.test/a");
    expect(response).toBe(plain);
  });

  it("passes a 304 through even when it carries an empty body stream", async () => {
    // What Chrome hands the page for a 304 answered through a Service Worker.
    const notModified = new Response(null, { status: 304, headers: { ETag: '"v1"' } });
    Object.defineProperty(notModified, "body", { value: new ReadableStream() });
    const response = await withTransportTimeouts(async () => notModified)("https://cdn.test/a");
    expect(response.status).toBe(304);
    expect(response.headers.get("ETag")).toBe('"v1"');
  });
});

describe("MediaCache with transport timeouts", () => {
  let cache: MediaCache;
  afterEach(() => cache?.destroy());

  it("retries an attempt that never answered on the transport lane", async () => {
    let attempts = 0;
    const silent = silentFetcher();
    const request: Fetcher = (url, init) => {
      attempts++;
      return attempts === 1 ? silent(url, init) : Promise.resolve(new Response("fresh"));
    };
    cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request,
      timeouts: { connectMs: 10, stallMs: 10 },
      retry: { transport: { maxRetries: 2, backoffDelayMs: 1, waitForReconnect: false } },
    });

    const result = await cache.get("https://cdn.test/a", { strategy: "cache-first" });
    expect(result.status).toBe("downloaded");
    expect(attempts).toBe(2);
  });

  it("rejects with a timeout when the body stalls", async () => {
    cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: async () => chunkedResponse(1, 0, true),
      timeouts: { stallMs: 30 },
    });

    await expect(
      cache.get("https://cdn.test/a", { strategy: "cache-first" }),
    ).rejects.toBeInstanceOf(NetworkTimeoutError);
  });

  it("fails with a timeout once the retries run out", async () => {
    cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: silentFetcher(),
      timeouts: { connectMs: 10, stallMs: 10 },
      retry: { transport: { enabled: false } },
    });

    await expect(
      cache.get("https://cdn.test/a", { strategy: "network-only" }),
    ).rejects.toBeInstanceOf(NetworkTimeoutError);
  });
});
