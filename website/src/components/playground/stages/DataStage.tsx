/**
 * The stage where you can read the payload, which makes it the only one where
 * a strategy is legible rather than asserted. A cached image looks identical
 * whether it came from the network or from disk; a cached JSON body carries a
 * version number, so "this is the stale copy, and now it isn't" is something
 * you watch happen.
 *
 * It is also the answer to "does this cache my API?" — `cached.json<T>()` is
 * the same call as `.data()` and `.text()`, and the URL is a plain endpoint.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useCachedMedia, useResolvedCache } from "media-cache/react";
import { SuppressedRequestError } from "media-cache";

import type { PlaygroundOrigin } from "../origin";
import { BROKEN_URL, url as originUrl } from "../origin";
import type { RequestConfig } from "../state";
import styles from "../playground.module.css";

const JSON_URL = originUrl("/cdn/json/config");

interface Fetched {
  body: unknown;
  /** The library's own answer, not something we inferred. */
  status: string;
  fromCache: boolean;
  at: number;
}

interface Props {
  origin: PlaygroundOrigin;
  request: RequestConfig;
  /**
   * Bumped to re-issue the request. Owned by the workbench so a guided story
   * can press Fetch as well as the reader.
   */
  fetchNonce: number;
  /** Same idea for the breakable asset, but the delta is how many attempts. */
  brokenNonce: number;
  /** Only to word the hint — the cache itself is the source of truth. */
  negativeCacheOn: boolean;
}

/** One attempt at the breakable asset, and how it was answered. */
interface Attempt {
  n: number;
  /**
   * The distinction the whole feature is about: `suppressed` means no request
   * left the tab, so there is no matching line in the server log.
   */
  outcome: "ok" | "failed" | "suppressed";
  detail: string;
}

export function DataStage({
  origin,
  request,
  fetchNonce,
  brokenNonce,
  negativeCacheOn,
}: Props) {
  const [history, setHistory] = useState<Fetched[]>([]);
  const [polling, setPolling] = useState(false);

  const { entry, loading, error, refresh } = useCachedMedia(JSON_URL, {
    strategy: request.strategy,
    ...(request.ttlSeconds !== null ? { ttl: request.ttlSeconds * 1000 } : {}),
  });

  // Read the body whenever a new entry lands. Under stale-while-revalidate
  // this fires twice for one click — the stale copy, then the fresh one a
  // moment later — which is exactly the behaviour worth showing.
  useEffect(() => {
    if (!entry) return;
    let alive = true;
    void entry
      .json()
      .then((body) => {
        if (!alive) return;
        setHistory((prev) =>
          [
            ...prev,
            {
              body,
              status: entry.status,
              fromCache: entry.fromCache,
              at: Date.now(),
            },
          ].slice(-6),
        );
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [entry]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // Skips the initial value: the hook already fetches once on mount, and
  // firing a second request for the same URL would make the log misleading.
  const firstNonce = useRef(fetchNonce);
  useEffect(() => {
    if (fetchNonce === firstNonce.current) return;
    refreshRef.current();
  }, [fetchNonce]);

  useEffect(() => {
    if (!polling) return;
    const id = setInterval(() => refreshRef.current(), 2000);
    return () => clearInterval(id);
  }, [polling]);

  const bump = useCallback(() => {
    origin.bumpJsonVersion();
  }, [origin]);

  const latest = history[history.length - 1];

  // ── Breakable asset (negative cache) ──────────────────────────────────
  //
  // Deliberately imperative rather than a hook: the point is the *sequence*
  // of attempts and which of them reached the origin, and a hook that
  // dedupes or batches would hide precisely that.

  const cache = useResolvedCache();
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const [busy, setBusy] = useState(false);
  const attemptCount = useRef(0);

  const tryBroken = useCallback(
    async (times: number) => {
      setBusy(true);
      try {
        for (let i = 0; i < times; i++) {
          attemptCount.current += 1;
          const n = attemptCount.current;
          let attempt: Attempt;
          try {
            // `network-only` on purpose. Under cache-first a remembered
            // failure and an ordinary miss both end in a request, and the
            // reader could not tell which of the two they were looking at.
            await cache.get(BROKEN_URL, { strategy: "network-only" });
            attempt = { n, outcome: "ok", detail: "200 — recovered" };
          } catch (err) {
            attempt =
              err instanceof SuppressedRequestError
                ? {
                    n,
                    outcome: "suppressed",
                    detail: `suppressed · no request made · retry at ${new Date(
                      err.retryAt,
                    ).toLocaleTimeString()}`,
                  }
                : {
                    n,
                    outcome: "failed",
                    detail: `${(err as Error).message.slice(0, 80)}`,
                  };
          }
          setAttempts((prev) => [...prev, attempt].slice(-8));
        }
      } finally {
        setBusy(false);
      }
    },
    [cache],
  );

  // Same "skip the initial value" guard as the JSON nonce above, and the
  // delta is the attempt count so one story step can ask for five.
  const firstBroken = useRef(brokenNonce);
  const lastBroken = useRef(brokenNonce);
  const tryBrokenRef = useRef(tryBroken);
  tryBrokenRef.current = tryBroken;
  useEffect(() => {
    if (brokenNonce === firstBroken.current) return;
    const times = brokenNonce - lastBroken.current;
    lastBroken.current = brokenNonce;
    if (times > 0) void tryBrokenRef.current(times);
  }, [brokenNonce]);

  const suppressedCount = attempts.filter((a) => a.outcome === "suppressed").length;

  return (
    <div className={styles.stageBody}>
      <div className={styles.stageActions}>
        <button type="button" className={styles.primaryButton} onClick={refresh}>
          Fetch
        </button>
        <button type="button" className={styles.secondaryButton} onClick={bump}>
          Bump version
        </button>
        <label className={styles.toggle}>
          <input
            type="checkbox"
            className={styles.checkbox}
            checked={polling}
            onChange={(e) => setPolling(e.target.checked)}
          />
          Poll every 2s
        </label>
      </div>

      <div className={styles.jsonRow}>
        <code className={styles.endpoint}>GET /cdn/json/config</code>
        {latest && (
          <span className={styles.badge} data-from-cache={latest.fromCache}>
            {latest.status}
            {latest.fromCache ? " · from cache" : " · from origin"}
          </span>
        )}
        {loading && <span className={styles.muted}>fetching…</span>}
      </div>

      <pre className={styles.jsonBody}>
        {latest ? JSON.stringify(latest.body, null, 2) : "—"}
      </pre>

      {error && <p className={styles.error}>{error.message}</p>}

      {history.length > 1 && (
        <ol className={styles.fetchHistory}>
          {history
            .slice()
            .reverse()
            .map((item) => (
              <li key={item.at + item.status}>
                <span className={styles.badge} data-from-cache={item.fromCache}>
                  {item.status}
                </span>
                <span className={styles.muted}>
                  v{(item.body as { version?: number })?.version ?? "?"}
                </span>
              </li>
            ))}
        </ol>
      )}

      <p className={styles.stageHint}>
        Fetch twice on <code>cache-first</code> and the second is free. Bump the
        version and it stays on the old body — that is the TTL doing its job.
        Switch to <code>stale-while-revalidate</code> and the old body renders
        instantly, then swaps under you.
      </p>

      <div className={styles.brokenPanel}>
        <div className={styles.jsonRow}>
          <code className={styles.endpoint}>GET /cdn/broken/asset.json</code>
          <span className={styles.muted}>
            answering{" "}
            <strong>{origin.getKnobs().brokenStatus}</strong> — change it under
            Origin
          </span>
        </div>

        <div className={styles.stageActions}>
          <button
            type="button"
            className={styles.secondaryButton}
            disabled={busy}
            onClick={() => void tryBroken(1)}
          >
            Request it
          </button>
          <button
            type="button"
            className={styles.primaryButton}
            disabled={busy}
            onClick={() => void tryBroken(5)}
          >
            Request it 5&times;
          </button>
          <button
            type="button"
            className={styles.secondaryButton}
            disabled={busy}
            onClick={() => {
              void cache.clearFailures();
              setAttempts([]);
              attemptCount.current = 0;
            }}
          >
            Try again (clear failures)
          </button>
        </div>

        {attempts.length > 0 && (
          <ol className={styles.attemptList}>
            {attempts
              .slice()
              .reverse()
              .map((a) => (
                <li key={a.n} className={styles.attemptRow} data-outcome={a.outcome}>
                  <span className={styles.muted}>#{a.n}</span>
                  <span className={styles.badge} data-from-cache={a.outcome === "suppressed"}>
                    {a.outcome}
                  </span>
                  <span className={styles.muted}>{a.detail}</span>
                </li>
              ))}
          </ol>
        )}

        <p className={styles.stageHint}>
          {negativeCacheOn ? (
            <>
              Negative caching is on. Request it five times and count the lines
              in the server request log: a <code>404</code> is remembered on the
              first failure, so only one of the five reaches the origin and the
              rest are answered from the record —{" "}
              {suppressedCount > 0 ? (
                <strong>{suppressedCount} so far</strong>
              ) : (
                "watch the Metrics tab's suppressed count"
              )}
              . Set the status to <code>503</code> and it takes three failures
              instead, because a 5xx is about the moment rather than the asset.
              Set it to <code>200</code> and the next request clears the record.
            </>
          ) : (
            <>
              Negative caching is off, which is how the library ships. Request
              it five times and all five reach the origin — five lines in the
              server request log for a file it already said does not exist.
              Switch it on under Cache, press Apply, and try again.
            </>
          )}
        </p>
      </div>
    </div>
  );
}
