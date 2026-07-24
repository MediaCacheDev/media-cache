import { useState, useCallback } from "react";
import { cache } from "../cache.ts";
import { useCacheSnapshot } from "../hooks/use-cache-snapshot.ts";

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function EvictionPage() {
  const snap = useCacheSnapshot();
  const entries = Object.values(snap.entries);
  const [filling, setFilling] = useState(false);

  const fillCache = useCallback(async () => {
    setFilling(true);
    const baseAssets = [
      "/api/media/image-1.jpg",
      "/api/media/image-2.jpg",
      "/api/media/image-3.jpg",
      "/api/media/audio.mp3",
      "/api/media/document.pdf",
    ];
    const urls = Array.from(
      { length: 20 },
      (_, i) => `${baseAssets[i % baseAssets.length]}?fill=${i}`
    );
    try {
      const results = await Promise.allSettled(
        urls.map((url) => cache.get(url, { strategy: "network-only" }))
      );
      const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failures.length > 0) {
        console.error("[Eviction] fill failures:", failures.map((f) => f.reason));
      }
    } finally {
      setFilling(false);
    }
  }, []);

  const handleInvalidate = useCallback(async (url: string) => {
    await cache.invalidate(url, { mode: "hard" });
  }, []);

  const totalSize = entries.reduce((sum, e) => sum + e.size, 0);

  return (
    <div>
      <div className="page-header">
        <h1>Eviction Playground</h1>
        <p>
          Explore cache eviction policies. Fill the cache to trigger LRU eviction
          (max size: 10 MB), invalidate entries, or watch TTL-based expiry.
        </p>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 16, marginBottom: 20 }}>
        <div className="card">
          <h2>Cache Usage</h2>
          <div className="metric-value" style={{ fontSize: 24 }}>{formatBytes(totalSize)}</div>
          <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>of 10 MB limit</div>
          <div className="progress-bar" style={{ marginTop: 8 }}>
            <div
              className="progress-bar-fill"
              style={{
                width: `${Math.min((totalSize / (10 * 1024 * 1024)) * 100, 100)}%`,
                background: totalSize > 8 * 1024 * 1024 ? "var(--danger)" : undefined,
              }}
            />
          </div>
        </div>
        <div className="card">
          <h2>Entries</h2>
          <div className="metric-value" style={{ fontSize: 24 }}>{entries.length}</div>
        </div>
        <div className="card">
          <h2>Errors</h2>
          <div className="metric-value" style={{ fontSize: 24 }}>{snap.metrics.totalErrors}</div>
        </div>
      </div>

      <div className="card">
        <h2>Actions</h2>
        <div className="btn-group">
          <button className="btn btn-primary" onClick={fillCache} disabled={filling}>
            {filling ? "Filling..." : "Fill Cache (20 assets)"}
          </button>
          <button className="btn btn-danger" onClick={() => cache.clear()}>
            Clear All
          </button>
        </div>
      </div>

      {entries.length > 0 && (
        <div className="card">
          <h2>Entries (LRU Order — oldest first)</h2>
          <table className="entries-table">
            <thead>
              <tr>
                <th>Key</th>
                <th>Size</th>
                <th>Last Access</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {[...entries]
                .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)
                .map((entry) => (
                  <tr key={entry.key}>
                    <td>{entry.url.split("/").pop()}</td>
                    <td>{formatBytes(entry.size)}</td>
                    <td>{new Date(entry.lastAccessedAt).toLocaleTimeString()}</td>
                    <td>
                      <button
                        className="btn btn-secondary"
                        style={{ padding: "4px 10px", fontSize: 12 }}
                        onClick={() => handleInvalidate(entry.url)}
                      >
                        Invalidate
                      </button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
