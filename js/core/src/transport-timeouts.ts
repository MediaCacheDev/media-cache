import { NetworkTimeoutError } from "./errors.js";
import type { Fetcher, TransportTimeouts } from "./types.js";

/** Mirrors `kDefaultConnectTimeoutMs` / `kDefaultStallTimeoutMs` in the C++ core. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_STALL_TIMEOUT_MS = 30_000;

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

function positive(ms: number | undefined): number | undefined {
  return typeof ms === "number" && ms > 0 ? ms : undefined;
}

/** Field by field: the request wins, then the cache config, then the defaults. */
export function resolveTimeouts(
  request?: TransportTimeouts,
  cache?: TransportTimeouts,
): Required<TransportTimeouts> {
  return {
    connectMs:
      positive(request?.connectMs) ?? positive(cache?.connectMs) ?? DEFAULT_CONNECT_TIMEOUT_MS,
    stallMs: positive(request?.stallMs) ?? positive(cache?.stallMs) ?? DEFAULT_STALL_TIMEOUT_MS,
  };
}

/**
 * Settles with `promise`, or rejects with `onTimeout()` once `ms` passes first.
 * The race is ours rather than the signal's because a custom fetcher is free
 * to ignore `signal`, and a stalled attempt has to end either way.
 */
function within<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/**
 * Wraps `fetcher` so an attempt that stops making progress is abandoned with a
 * {@link NetworkTimeoutError}, which the transport retry lane treats like any
 * other dropped connection.
 *
 * The wait for response headers is bounded by `connectMs + stallMs`; after
 * that, every read of the body has `stallMs` to produce a chunk. A read the
 * consumer has not asked for yet is not timed, so a slow consumer is never
 * mistaken for a slow server.
 *
 * A fetcher that only resolves once the whole body has arrived (some XHR
 * adapters) is covered by reporting `init.onProgress`: each report counts as
 * progress. Without it, the header deadline would cover the entire transfer.
 */
export function withTransportTimeouts(fetcher: Fetcher, cacheTimeouts?: TransportTimeouts): Fetcher {
  return async (url, init) => {
    const { timeouts: requestTimeouts, ...rest } = init ?? {};
    const { connectMs, stallMs } = resolveTimeouts(requestTimeouts, cacheTimeouts);

    const controller = new AbortController();
    const outer = rest.signal;
    const forwardAbort = (): void => controller.abort(outer?.reason);
    if (outer?.aborted) forwardAbort();
    else outer?.addEventListener("abort", forwardAbort, { once: true });
    const release = (): void => outer?.removeEventListener("abort", forwardAbort);

    const giveUp = (message: string): Error => {
      controller.abort();
      return new NetworkTimeoutError(message);
    };

    let headerDeadline: ReturnType<typeof setTimeout> | undefined;
    let rejectHeaders: ((err: Error) => void) | undefined;
    const armHeaderDeadline = (ms: number): void => {
      clearTimeout(headerDeadline);
      headerDeadline = setTimeout(
        () => rejectHeaders?.(giveUp(`No response from ${url} within ${ms} ms`)),
        ms,
      );
    };

    const reportedProgress = rest.onProgress;
    let response: Response;
    try {
      response = await new Promise<Response>((resolve, reject) => {
        rejectHeaders = reject;
        armHeaderDeadline(connectMs + stallMs);
        fetcher(url, {
          ...rest,
          signal: controller.signal,
          ...(reportedProgress
            ? {
                onProgress: (event) => {
                  armHeaderDeadline(stallMs);
                  reportedProgress(event);
                },
              }
            : {}),
        }).then(resolve, reject);
      });
    } catch (err) {
      release();
      throw err;
    } finally {
      clearTimeout(headerDeadline);
    }

    // React Native's fetch has no body stream; there is nothing to time there.
    // Nor does a null-body status, which `new Response` refuses to give a
    // stream, though Chrome hands a 304 through a Service Worker with an empty one.
    const source = response.body;
    if (typeof source?.getReader !== "function" || NULL_BODY_STATUSES.has(response.status)) {
      release();
      return response;
    }

    const reader = source.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(sink) {
        try {
          const chunk = await within(reader.read(), stallMs, () =>
            giveUp(`${url} stalled: no bytes for ${stallMs} ms`),
          );
          if (chunk.done) {
            release();
            sink.close();
          } else {
            sink.enqueue(chunk.value);
          }
        } catch (err) {
          release();
          reader.cancel().catch(() => {});
          sink.error(err);
        }
      },
      cancel(reason) {
        release();
        return reader.cancel(reason);
      },
    });

    const timed = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    Object.defineProperty(timed, "url", { value: response.url });
    Object.defineProperty(timed, "redirected", { value: response.redirected });
    return timed;
  };
}
