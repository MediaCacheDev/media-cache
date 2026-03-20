import { useState, useEffect, useCallback, useRef } from "react";
import { cache, storage } from "../cache.ts";

const IMAGES = Array.from({ length: 10 }, (_, i) => ({
  key: `nietzsche-${i + 1}`,
  url: `/api/media/nietzsche${i + 1}.jpg`,
  label: `Portrait ${i + 1}`,
}));

interface ImageState {
  status: "idle" | "loading" | "cached" | "error";
  blobUrl: string | null;
  fromCache: boolean;
  loadTimeMs: number | null;
  error: string | null;
}

function GalleryImage({ url, label }: { url: string; label: string }) {
  const [state, setState] = useState<ImageState>({
    status: "idle",
    blobUrl: null,
    fromCache: false,
    loadTimeMs: null,
    error: null,
  });

  useEffect(() => {
    const start = performance.now();
    setState((s) => ({ ...s, status: "loading" }));

    const handle = cache.get(url, { priority: "normal" });

    handle
      .then(async (result) => {
        const elapsed = Math.round(performance.now() - start);

        let blobUrl: string | null = null;
        try {
          const data = await storage.read(result.metadata.key);
          if (data) {
            const blob = new Blob([data], { type: result.metadata.contentType || "image/jpeg" });
            blobUrl = URL.createObjectURL(blob);
          }
        } catch {}

        setState({
          status: "cached",
          blobUrl,
          fromCache: result.fromCache,
          loadTimeMs: elapsed,
          error: null,
        });
      })
      .catch((err: unknown) => {
        const elapsed = Math.round(performance.now() - start);
        setState({
          status: "error",
          blobUrl: null,
          fromCache: false,
          loadTimeMs: elapsed,
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      handle.cancel();
    };
  }, [url]);

  useEffect(() => {
    return () => {
      if (state.blobUrl) URL.revokeObjectURL(state.blobUrl);
    };
  }, [state.blobUrl]);

  return (
    <div className="gallery-item">
      <div className="gallery-image-wrapper">
        {state.status === "loading" && (
          <div className="gallery-skeleton">
            <div className="gallery-spinner" />
          </div>
        )}
        {state.status === "error" && (
          <div className="gallery-skeleton gallery-error-card">
            <span>Error: {state.error}</span>
          </div>
        )}
        {state.blobUrl && (
          <img
            className="gallery-image"
            src={state.blobUrl}
            alt={label}
            loading="lazy"
          />
        )}
      </div>
      <div className="gallery-meta">
        <span className="gallery-label">{label}</span>
        {state.loadTimeMs != null && (
          <span className={`gallery-badge ${state.fromCache ? "badge-cached" : "badge-network"}`}>
            {state.fromCache ? "From Cache" : "Downloaded"} · {state.loadTimeMs}ms
          </span>
        )}
      </div>
    </div>
  );
}

export function ImageGalleryPage() {
  const [loadId, setLoadId] = useState(0);
  const [cleared, setCleared] = useState(false);

  const handleReload = useCallback(() => {
    setLoadId((id) => id + 1);
  }, []);

  const handleClearAndReload = useCallback(async () => {
    for (const img of IMAGES) {
      await cache.delete(img.url).catch(() => {});
    }
    setCleared(true);
    setLoadId((id) => id + 1);
    setTimeout(() => setCleared(false), 1500);
  }, []);

  return (
    <div className="page-header">
      <h1>Image Gallery</h1>
      <p className="page-subtitle">
        Non-blocking cache loading — all images fire concurrently, each appears as it resolves.
        Reload to see cached performance.
      </p>

      <div className="gallery-controls">
        <button className="btn btn-primary" onClick={handleReload}>
          Reload Gallery (from cache)
        </button>
        <button className="btn btn-secondary" onClick={handleClearAndReload}>
          Clear Cache & Reload
        </button>
        {cleared && <span className="gallery-flash">Cache cleared!</span>}
      </div>

      <div className="gallery-grid" key={loadId}>
        {IMAGES.map((img) => (
          <GalleryImage key={`${img.key}-${loadId}`} url={img.url} label={img.label} />
        ))}
      </div>
    </div>
  );
}
