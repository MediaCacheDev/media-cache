import { useState, useCallback } from "react";
import { cache } from "../cache.ts";
import { useCacheSnapshot } from "../hooks/use-cache-snapshot.ts";

const DEMO_ASSETS = [
  { url: "/api/media/video-small.mp4", label: "Small Video (50 KB)" },
  { url: "/api/media/video-large.mp4", label: "Large Video (500 KB)" },
  { url: "/api/media/audio.mp3", label: "Audio (80 KB)" },
  { url: "/api/media/document.pdf", label: "Document (120 KB)" },
  { url: "/api/media/large-file.bin", label: "Large File (2 MB)" },
];

export function DownloadManagerPage() {
  const snap = useCacheSnapshot();
  const [downloading, setDownloading] = useState<Set<string>>(new Set());

  const handleDownload = useCallback(async (url: string) => {
    setDownloading((prev) => new Set(prev).add(url));
    try {
      await cache.get(url, { strategy: "network-only" });
    } catch (err) {
      console.error("[DownloadManager] download failed:", url, err);
    } finally {
      setDownloading((prev) => {
        const next = new Set(prev);
        next.delete(url);
        return next;
      });
    }
  }, []);

  const handleBatchDownload = useCallback(async () => {
    const urls = DEMO_ASSETS.map((a) => a.url);
    setDownloading(new Set(urls));
    try {
      await cache.prefetch(urls, { strategy: "network-only" });
    } catch (err) {
      console.error("[DownloadManager] batch prefetch failed:", err);
    } finally {
      setDownloading(new Set());
    }
  }, []);

  const downloads = Object.values(snap.downloads);

  return (
    <div>
      <div className="page-header">
        <h1>Download Manager</h1>
        <p>
          Download individual assets or batch-prefetch all of them.
          Watch the state drawer for progress tracking.
        </p>
      </div>

      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
          <h2 style={{ margin: 0 }}>Available Assets</h2>
          <button className="btn btn-primary" onClick={handleBatchDownload}>
            Prefetch All
          </button>
        </div>
        <div style={{ display: "grid", gap: 12 }}>
          {DEMO_ASSETS.map(({ url, label }) => (
            <div
              key={url}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "12px 16px",
                background: "var(--bg)",
                borderRadius: "var(--radius)",
                border: "1px solid var(--border)",
              }}
            >
              <div>
                <div style={{ fontWeight: 500, fontSize: 14 }}>{label}</div>
                <div style={{ fontSize: 12, color: "var(--text-secondary)", fontFamily: "var(--font-mono)" }}>
                  {url}
                </div>
              </div>
              <button
                className="btn btn-secondary"
                onClick={() => handleDownload(url)}
                disabled={downloading.has(url)}
              >
                {downloading.has(url) ? "Downloading..." : "Download"}
              </button>
            </div>
          ))}
        </div>
      </div>

      {downloads.length > 0 && (
        <div className="card">
          <h2>Download History</h2>
          <table className="entries-table">
            <thead>
              <tr>
                <th>Key</th>
                <th>Status</th>
                <th>Progress</th>
              </tr>
            </thead>
            <tbody>
              {downloads.map((dl) => (
                <tr key={dl.key}>
                  <td>{dl.key.length > 25 ? `...${dl.key.slice(-25)}` : dl.key}</td>
                  <td>
                    <span
                      className={`status-badge ${
                        dl.status === "complete" ? "hit" : dl.status === "failed" ? "error" : "miss"
                      }`}
                    >
                      {dl.status}
                    </span>
                  </td>
                  <td style={{ width: 120 }}>
                    <div className="progress-bar">
                      <div
                        className="progress-bar-fill"
                        style={{
                          width: `${(dl.percent ?? 0) * 100}%`,
                          background: dl.status === "complete" ? "var(--success)" : undefined,
                        }}
                      />
                    </div>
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
