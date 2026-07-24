import { useCacheSnapshot } from "../hooks/use-cache-snapshot.ts";

type Snapshot = ReturnType<typeof useCacheSnapshot>;
type StoreEntryRow = Snapshot["entries"][string];
type DownloadRow = Snapshot["downloads"][string];

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function StateDrawer({ open }: { open: boolean }) {
  const snap = useCacheSnapshot();
  const entries = Object.values(snap.entries) as StoreEntryRow[];
  const downloads = Object.values(snap.downloads) as DownloadRow[];
  const activeDownloads = downloads.filter((d) => d.status === "downloading");

  return (
    <div className={`state-drawer${open ? " open" : ""}`}>
      <h2 style={{ fontSize: 16, fontWeight: 700, marginBottom: 16 }}>
        Cache State
      </h2>

      <div className="drawer-section">
        <h3>Metrics</h3>
        <div className="metric-grid">
          <div className="metric-card">
            <div className="metric-label">Requests</div>
            <div className="metric-value">{snap.metrics.totalRequests}</div>
          </div>
          <div className="metric-card">
            <div className="metric-label">Hit Rate</div>
            <div className="metric-value">
              {snap.metrics.totalRequests > 0
                ? `${Math.round((snap.metrics.cacheHits / snap.metrics.totalRequests) * 100)}%`
                : "—"}
            </div>
          </div>
          <div className="metric-card">
            <div className="metric-label">Hits</div>
            <div className="metric-value">{snap.metrics.cacheHits}</div>
          </div>
          <div className="metric-card">
            <div className="metric-label">Misses</div>
            <div className="metric-value">{snap.metrics.cacheMisses}</div>
          </div>
        </div>
      </div>

      <div className="drawer-section">
        <h3>Queue</h3>
        <div className="metric-grid">
          <div className="metric-card">
            <div className="metric-label">Active</div>
            <div className="metric-value">{snap.queue.active}</div>
          </div>
          <div className="metric-card">
            <div className="metric-label">Queued</div>
            <div className="metric-value">{snap.queue.queued}</div>
          </div>
        </div>
      </div>

      {activeDownloads.length > 0 && (
        <div className="drawer-section">
          <h3>Active Downloads</h3>
          {activeDownloads.map((dl) => (
            <div key={dl.key} style={{ marginBottom: 8 }}>
              <div style={{ fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>
                {dl.key.length > 30 ? `...${dl.key.slice(-30)}` : dl.key}
              </div>
              <div className="progress-bar">
                <div
                  className="progress-bar-fill"
                  style={{ width: `${(dl.percent ?? 0) * 100}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="drawer-section">
        <h3>Cached Entries ({entries.length})</h3>
        {entries.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
            No entries cached yet.
          </div>
        ) : (
          <div style={{ maxHeight: 300, overflowY: "auto" }}>
            {entries.map((entry) => (
              <div
                key={entry.key}
                style={{
                  fontSize: 12,
                  padding: "6px 0",
                  borderBottom: "1px solid var(--border)",
                  fontFamily: "var(--font-mono)",
                }}
              >
                <div style={{ color: "var(--text-secondary)" }}>
                  {entry.key.length > 35 ? `...${entry.key.slice(-35)}` : entry.key}
                </div>
                <div>{formatBytes(entry.size)}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {snap.lastEvent && (
        <div className="drawer-section">
          <h3>Last Event</h3>
          <div style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}>
            <span className="event-type">{snap.lastEvent.type}</span>
            {" "}
            <span className="event-key">{snap.lastEvent.key}</span>
          </div>
        </div>
      )}
    </div>
  );
}
