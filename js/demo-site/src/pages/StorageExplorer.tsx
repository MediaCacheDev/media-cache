import { useState, useCallback } from "react";
import { cache, storageBackend } from "../cache.ts";
import { useCacheSnapshot } from "../hooks/use-cache-snapshot.ts";

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function StorageExplorerPage() {
  const snap = useCacheSnapshot();
  const entries = Object.values(snap.entries);
  const [clearing, setClearing] = useState(false);

  const handleClear = useCallback(async () => {
    setClearing(true);
    try {
      await cache.clear();
    } finally {
      setClearing(false);
    }
  }, []);

  const handleDelete = useCallback(async (key: string) => {
    await cache.delete(key);
  }, []);

  const totalSize = entries.reduce((sum, e) => sum + e.size, 0);

  return (
    <div>
      <div className="page-header">
        <h1>Storage Explorer</h1>
        <p>
          Inspect cached entries, view metadata, and manage storage.
          Delete individual entries or clear the entire cache.
        </p>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 16, marginBottom: 20 }}>
        <div className="card">
          <h2>Total Entries</h2>
          <div className="metric-value" style={{ fontSize: 28 }}>{entries.length}</div>
        </div>
        <div className="card">
          <h2>Total Size</h2>
          <div className="metric-value" style={{ fontSize: 28 }}>{formatBytes(totalSize)}</div>
        </div>
        <div className="card">
          <h2>Backend</h2>
          <div className="metric-value" style={{ fontSize: 28 }}>{storageBackend}</div>
        </div>
      </div>

      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
          <h2 style={{ margin: 0 }}>Entries</h2>
          <button className="btn btn-danger" onClick={handleClear} disabled={clearing || entries.length === 0}>
            {clearing ? "Clearing..." : "Clear All"}
          </button>
        </div>

        {entries.length === 0 ? (
          <p style={{ color: "var(--text-secondary)" }}>
            Cache is empty. Fetch some resources from the Cache Strategies page to populate it.
          </p>
        ) : (
          <table className="entries-table">
            <thead>
              <tr>
                <th>Key</th>
                <th>URL</th>
                <th>Size</th>
                <th>Strategy</th>
                <th>Created</th>
                <th>Last Access</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.key}>
                  <td>{entry.key.length > 20 ? `...${entry.key.slice(-20)}` : entry.key}</td>
                  <td>{entry.url.split("/").pop()}</td>
                  <td>{formatBytes(entry.size)}</td>
                  <td>{entry.strategy}</td>
                  <td>{new Date(entry.createdAt).toLocaleTimeString()}</td>
                  <td>{new Date(entry.lastAccessedAt).toLocaleTimeString()}</td>
                  <td>
                    <button
                      className="btn btn-secondary"
                      style={{ padding: "4px 10px", fontSize: 12 }}
                      onClick={() => handleDelete(entry.key)}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
