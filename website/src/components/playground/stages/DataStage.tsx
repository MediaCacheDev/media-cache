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
import { useCachedMedia } from "media-cache/react";

import type { PlaygroundOrigin } from "../origin";
import { url as originUrl } from "../origin";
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
}

export function DataStage({ origin, request, fetchNonce }: Props) {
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
    </div>
  );
}
