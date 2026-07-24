import { useCacheSnapshot } from "../hooks/use-cache-snapshot.ts";

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function OverviewPage() {
  const snap = useCacheSnapshot();
  const entries = Object.values(snap.entries);

  return (
    <div>
      <div className="page-header">
        <h1>MediaCache Demo</h1>
        <p>
          A universal, cross-platform streaming media cache. Explore the sections
          to see caching strategies, storage inspection, download management,
          eviction policies, and the live event system.
        </p>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 16 }}>
        <div className="card">
          <h2>Total Requests</h2>
          <div className="metric-value" style={{ fontSize: 32 }}>
            {snap.metrics.totalRequests}
          </div>
        </div>
        <div className="card">
          <h2>Cache Hits</h2>
          <div className="metric-value" style={{ fontSize: 32, color: "var(--success)" }}>
            {snap.metrics.cacheHits}
          </div>
        </div>
        <div className="card">
          <h2>Cache Misses</h2>
          <div className="metric-value" style={{ fontSize: 32, color: "var(--warning)" }}>
            {snap.metrics.cacheMisses}
          </div>
        </div>
        <div className="card">
          <h2>Cached Entries</h2>
          <div className="metric-value" style={{ fontSize: 32 }}>
            {entries.length}
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <h2>How It Works</h2>
        <p style={{ color: "var(--text-secondary)", fontSize: 14, lineHeight: 1.8 }}>
          This demo runs entirely in your browser. A Service Worker intercepts
          fetch requests to <code>/api/*</code> and responds with simulated media
          assets. The MediaCache library manages caching, deduplication, eviction,
          and streaming — all observable through the state drawer on the right.
        </p>
        <p style={{ color: "var(--text-secondary)", fontSize: 14, lineHeight: 1.8, marginTop: 8 }}>
          Open the state drawer (button in the bottom-right corner) to see live
          metrics, active downloads, cached entries, and the last event fired.
        </p>
      </div>

      {entries.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <h2>Cached Entries</h2>
          <table className="entries-table">
            <thead>
              <tr>
                <th>Key</th>
                <th>URL</th>
                <th>Size</th>
                <th>Strategy</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.key}>
                  <td>{e.key.length > 25 ? `...${e.key.slice(-25)}` : e.key}</td>
                  <td>{e.url.length > 30 ? `...${e.url.slice(-30)}` : e.url}</td>
                  <td>{formatBytes(e.size)}</td>
                  <td>{e.strategy}</td>
                  <td>{new Date(e.createdAt).toLocaleTimeString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
