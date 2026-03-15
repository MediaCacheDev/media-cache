import { useState, useCallback } from "react";
import { cache } from "../cache.ts";
import { useCacheSnapshot } from "../hooks/use-cache-snapshot.ts";
import type { CacheStrategy } from "media-cache-core";

const STRATEGIES: CacheStrategy[] = [
  "cache-first",
  "network-first",
  "stale-while-revalidate",
  "cache-only",
  "network-only",
];

const ASSETS = [
  "/api/media/image-1.jpg",
  "/api/media/image-2.jpg",
  "/api/media/image-3.jpg",
];

interface FetchResult {
  url: string;
  strategy: CacheStrategy;
  source: string;
  fromCache: boolean;
  size: number;
  error?: string;
}

export function CacheStrategiesPage() {
  const snap = useCacheSnapshot();
  const [results, setResults] = useState<FetchResult[]>([]);
  const [loading, setLoading] = useState(false);

  const fetchWithStrategy = useCallback(async (strategy: CacheStrategy) => {
    setLoading(true);
    const url = ASSETS[Math.floor(Math.random() * ASSETS.length)];

    try {
      const result = await cache.get(url, { strategy });
      setResults((prev) => [
        {
          url,
          strategy,
          source: result.status,
          fromCache: result.fromCache,
          size: result.metadata.size,
        },
        ...prev.slice(0, 19),
      ]);
    } catch (err: unknown) {
      console.error("[CacheStrategies] fetch failed:", url, strategy, err);
      setResults((prev) => [
        {
          url,
          strategy,
          source: "error",
          fromCache: false,
          size: 0,
          error: err instanceof Error ? err.message : String(err),
        },
        ...prev.slice(0, 19),
      ]);
    } finally {
      setLoading(false);
    }
  }, []);

  return (
    <div>
      <div className="page-header">
        <h1>Cache Strategies</h1>
        <p>
          Test the five caching strategies. Each button fetches a random image
          using the selected strategy. Watch the state drawer for real-time updates.
        </p>
      </div>

      <div className="card">
        <h2>Fetch with Strategy</h2>
        <div className="btn-group">
          {STRATEGIES.map((s) => (
            <button
              key={s}
              className="btn btn-primary"
              onClick={() => fetchWithStrategy(s)}
              disabled={loading}
            >
              {s}
            </button>
          ))}
        </div>
      </div>

      <div className="card">
        <h2>Results ({results.length})</h2>
        {results.length === 0 ? (
          <p style={{ color: "var(--text-secondary)" }}>
            Click a strategy button above to see results here.
          </p>
        ) : (
          <table className="entries-table">
            <thead>
              <tr>
                <th>URL</th>
                <th>Strategy</th>
                <th>Source</th>
                <th>From Cache</th>
                <th>Size</th>
              </tr>
            </thead>
            <tbody>
              {results.map((r, i) => (
                <tr key={i}>
                  <td>{r.url.split("/").pop()}</td>
                  <td>{r.strategy}</td>
                  <td>
                    {r.error ? (
                      <span className="status-badge error">error</span>
                    ) : r.fromCache ? (
                      <span className="status-badge hit">cache</span>
                    ) : (
                      <span className="status-badge miss">network</span>
                    )}
                  </td>
                  <td>{r.fromCache ? "Yes" : "No"}</td>
                  <td>{r.size > 0 ? `${(r.size / 1024).toFixed(1)} KB` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2>Strategy Reference</h2>
        <dl style={{ fontSize: 14, lineHeight: 1.8 }}>
          <dt style={{ fontWeight: 600 }}>cache-first</dt>
          <dd style={{ color: "var(--text-secondary)", marginBottom: 8 }}>
            Return from cache if available. Otherwise fetch from network, cache, and return.
          </dd>
          <dt style={{ fontWeight: 600 }}>network-first</dt>
          <dd style={{ color: "var(--text-secondary)", marginBottom: 8 }}>
            Always try network first. If network fails, fall back to cache.
          </dd>
          <dt style={{ fontWeight: 600 }}>stale-while-revalidate</dt>
          <dd style={{ color: "var(--text-secondary)", marginBottom: 8 }}>
            Return stale cache immediately, then revalidate in the background.
          </dd>
          <dt style={{ fontWeight: 600 }}>cache-only</dt>
          <dd style={{ color: "var(--text-secondary)", marginBottom: 8 }}>
            Only read from cache. Throws if no cached entry exists.
          </dd>
          <dt style={{ fontWeight: 600 }}>network-only</dt>
          <dd style={{ color: "var(--text-secondary)" }}>
            Always fetch from network. Never read from cache (but still writes to it).
          </dd>
        </dl>
      </div>
    </div>
  );
}
