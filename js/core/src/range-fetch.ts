import { asError } from "./errors.js";
import { silentLog, type Log } from "./logging/index.js";
import type { Fetcher, ByteRange, TransportTimeouts } from "./types.js";

/**
 * Header added to all MSE session fetches so that the SW handler
 * can recognise them and pass them straight through to the network.
 * The MSE session manages its own caching via the storage adapter.
 */
export const MSE_BYPASS_HEADER = "X-MediaCache-MSE";

/**
 * Thrown by {@link fetchRange} / {@link probeRangeSupport} on a non-2xx range
 * response. Carries the HTTP `status` so callers can branch - e.g. re-resolve a
 * signed URL on `401`/`403` rather than retrying the dead one.
 */
export class RangeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    message?: string,
  ) {
    super(
      message ?? `[MediaCache] Range fetch failed: HTTP ${status} for "${url}"`,
    );
    this.name = "RangeHttpError";
  }
}

export interface RangeFetchResult {
  data: ArrayBuffer;
  fromBytes: number;
  toBytes: number;
  totalSize: number | null;
  supportsRanges: boolean;
  /** The response `Content-Type`, if the server provided one. */
  contentType: string | null;
}

/**
 * Probe whether a server supports HTTP range requests for a given URL.
 * Sends a HEAD request and checks Accept-Ranges and Content-Length.
 */
export async function probeRangeSupport(
  url: string,
  fetcher: Fetcher,
  signal?: AbortSignal,
  opts?: {
    headers?: Record<string, string>;
    credentials?: RequestCredentials;
    timeouts?: TransportTimeouts;
    log?: Log;
  }
): Promise<{ supportsRanges: boolean; totalSize: number | null }> {
  const log = opts?.log ?? silentLog;
  try {
    const response = await fetcher(url, {
      method: "HEAD",
      headers: { ...opts?.headers, [MSE_BYPASS_HEADER]: "1" },
      signal,
      credentials: opts?.credentials,
      timeouts: opts?.timeouts,
    });

    if (!response.ok) {
      log.debug("http.range_unsupported", {
        url,
        httpStatus: response.status,
        reason: "probe-rejected",
      });
      return { supportsRanges: false, totalSize: null };
    }

    const acceptRanges = response.headers.get("Accept-Ranges");
    const contentLength = response.headers.get("Content-Length");

    // The consequential case, and the one that was previously silent: the probe
    // succeeded and the server simply doesn't do ranges, so every plan built on
    // ranged reads - windowed video, resumable downloads - degrades to whole-file
    // downloads. Worth being able to see when playback behaves unexpectedly.
    if (acceptRanges !== "bytes") {
      log.debug("http.range_unsupported", {
        url,
        reason: acceptRanges === null ? "no-accept-ranges-header" : `accept-ranges:${acceptRanges}`,
      });
    }

    return {
      supportsRanges: acceptRanges === "bytes",
      totalSize: contentLength ? parseInt(contentLength, 10) : null,
    };
  } catch (err) {
    // Recovered: we report no range support and the caller falls back. The error
    // is kept because "the probe threw" and "the server said no" lead to very
    // different investigations.
    log.debug("http.range_unsupported", { url, reason: "probe-failed", error: asError(err) });
    return { supportsRanges: false, totalSize: null };
  }
}

/**
 * Fetch a specific byte range from a URL.
 * Sends `Range: bytes=fromBytes-toBytes` and expects a 206 Partial Content response.
 * Falls back to full download if server doesn't support ranges.
 */
export async function fetchRange(
  url: string,
  fromBytes: number,
  toBytes: number,
  fetcher: Fetcher,
  options: {
    headers?: Record<string, string>;
    credentials?: RequestCredentials;
    signal?: AbortSignal;
    timeouts?: TransportTimeouts;
  } = {}
): Promise<RangeFetchResult> {
  if (toBytes <= fromBytes) {
    throw new Error(
      `[MediaCache] Invalid range: fromBytes=${fromBytes} toBytes=${toBytes} for "${url}"`
    );
  }

  const headers: Record<string, string> = {
    ...options.headers,
    Range: `bytes=${fromBytes}-${toBytes - 1}`,
    [MSE_BYPASS_HEADER]: "1",
  };

  const response = await fetcher(url, {
    method: "GET",
    headers,
    signal: options.signal,
    credentials: options.credentials,
    timeouts: options.timeouts,
  });

  if (response.status === 206) {
    const data = await response.arrayBuffer();
    const contentRange = response.headers.get("Content-Range");
    let totalSize: number | null = null;

    if (contentRange) {
      // Content-Range: bytes 0-999/10000
      const match = contentRange.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/);
      if (match) {
        totalSize = match[3] === "*" ? null : parseInt(match[3], 10);
      }
    }

    return {
      data,
      fromBytes,
      toBytes: fromBytes + data.byteLength,
      totalSize,
      supportsRanges: true,
      contentType: response.headers.get("Content-Type"),
    };
  }

  if (response.status === 200) {
    // Server ignored Range header - returned full file
    const data = await response.arrayBuffer();
    const contentLength = response.headers.get("Content-Length");

    return {
      data,
      fromBytes: 0,
      toBytes: data.byteLength,
      totalSize: contentLength ? parseInt(contentLength, 10) : data.byteLength,
      supportsRanges: false,
      contentType: response.headers.get("Content-Type"),
    };
  }

  throw new RangeHttpError(
    response.status,
    url,
    `[MediaCache] Range fetch failed: HTTP ${response.status} for "${url}" Range: bytes=${fromBytes}-${toBytes - 1}`,
  );
}

/**
 * Fetch multiple byte ranges sequentially, yielding each result.
 * Used to fill gaps identified by RangeMap.getMissing().
 */
export async function fetchRanges(
  url: string,
  ranges: ByteRange[],
  fetcher: Fetcher,
  options: {
    headers?: Record<string, string>;
    credentials?: RequestCredentials;
    signal?: AbortSignal;
    timeouts?: TransportTimeouts;
    onRangeFetched?: (result: RangeFetchResult) => void;
  } = {}
): Promise<RangeFetchResult[]> {
  const results: RangeFetchResult[] = [];

  for (const range of ranges) {
    if (options.signal?.aborted) {
      throw new Error("Aborted");
    }

    const result = await fetchRange(
      url,
      range.fromBytes,
      range.toBytes,
      fetcher,
      options
    );

    results.push(result);
    options.onRangeFetched?.(result);

    // If server doesn't support ranges, we got the full file - stop
    if (!result.supportsRanges) break;
  }

  return results;
}
