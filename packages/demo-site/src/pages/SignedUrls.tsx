import { useState, useCallback, useRef } from "react";
import { createMediaCache, MemoryStorageAdapter } from "media-cache";
import type { SignedUrlResult } from "media-cache";

// ─── Signing simulation ──────────────────────────────────────
// Mirrors server-simulator's simpleHash so signatures are genuine.

const SIGNING_SECRET = "demo-secret-key-2024";
const SIGNED_TTL_SECONDS = 60;

function simpleHash(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    hash = ((hash << 5) - hash + ch) | 0;
  }
  return Math.abs(hash).toString(36);
}

function signPath(basePath: string, ttl: number): SignedUrlResult {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const payload = `${basePath}:${exp}:${SIGNING_SECRET}`;
  const sig = simpleHash(payload);
  return {
    url: `${basePath}?exp=${exp}&sig=${sig}`,
    expiresAt: exp * 1000,
  };
}

// ─── Demo assets ─────────────────────────────────────────────

const ASSETS = [
  { key: "portrait/nietzsche-1", path: "/api/media/nietzsche1.jpg", label: "Portrait I" },
  { key: "portrait/nietzsche-2", path: "/api/media/nietzsche2.jpg", label: "Portrait II" },
  { key: "portrait/nietzsche-3", path: "/api/media/nietzsche3.jpg", label: "Portrait III" },
  { key: "doc/large-file", path: "/api/media/large-file.bin", label: "Large Binary" },
];

// ─── Types ───────────────────────────────────────────────────

interface LogEntry {
  id: number;
  time: string;
  type: "resolve" | "fetch" | "cache-hit" | "error";
  detail: string;
}

interface AssetState {
  status: "idle" | "resolving" | "fetching" | "cached" | "error";
  signedUrl: string | null;
  expiresAt: number | null;
  fromCache: boolean;
  loadTimeMs: number | null;
  resolveCount: number;
  error: string | null;
}

const INITIAL_STATE: AssetState = {
  status: "idle",
  signedUrl: null,
  expiresAt: null,
  fromCache: false,
  loadTimeMs: null,
  resolveCount: 0,
  error: null,
};

// ─── Helpers ─────────────────────────────────────────────────

function ts(): string {
  const d = new Date();
  return `${d.toLocaleTimeString("en-US", { hour12: false })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtExpiry(expiresAt: number | null): string {
  if (!expiresAt) return "—";
  const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  if (remaining === 0) return "expired";
  return `${remaining}s`;
}

function truncateUrl(url: string, max: number): string {
  return url.length > max ? url.slice(0, max) + "…" : url;
}

// ─── Page Component ──────────────────────────────────────────

export function SignedUrlsPage() {
  const [assetStates, setAssetStates] = useState<Record<string, AssetState>>(
    () => Object.fromEntries(ASSETS.map((a) => [a.key, { ...INITIAL_STATE }])),
  );
  const [log, setLog] = useState<LogEntry[]>([]);
  const [, setTick] = useState(0);
  const logIdRef = useRef(0);
  const storageRef = useRef(new MemoryStorageAdapter());

  const resolveCountsRef = useRef<Record<string, number>>(
    Object.fromEntries(ASSETS.map((a) => [a.key, 0])),
  );

  const addLog = useCallback((type: LogEntry["type"], detail: string) => {
    setLog((prev) => [
      { id: ++logIdRef.current, time: ts(), type, detail },
      ...prev.slice(0, 99),
    ]);
  }, []);

  const cacheRef = useRef(
    createMediaCache({
      storage: storageRef.current,
      maxSizeBytes: 50 * 1024 * 1024,
      defaultStrategy: "cache-first",
      resolveSignedUrl: (key: string) => {
        const asset = ASSETS.find((a) => a.key === key);
        if (!asset) throw new Error(`Unknown asset key: ${key}`);

        resolveCountsRef.current[key] = (resolveCountsRef.current[key] ?? 0) + 1;
        const result = signPath(asset.path, SIGNED_TTL_SECONDS);

        addLog(
          "resolve",
          `Resolver called for "${key}" → ${truncateUrl(result.url, 60)} (expires in ${SIGNED_TTL_SECONDS}s)`,
        );

        return result;
      },
    }),
  );

  const updateAsset = useCallback((key: string, update: Partial<AssetState>) => {
    setAssetStates((prev) => ({
      ...prev,
      [key]: { ...prev[key], ...update },
    }));
  }, []);

  const fetchAsset = useCallback(
    async (asset: (typeof ASSETS)[0]) => {
      const start = performance.now();
      updateAsset(asset.key, { status: "resolving", error: null });

      try {
        const handle = cacheRef.current.get(asset.key);

        const result = await handle;
        const elapsed = Math.round(performance.now() - start);
        const count = resolveCountsRef.current[asset.key] ?? 0;

        if (result.fromCache) {
          addLog("cache-hit", `"${asset.key}" served from cache in ${elapsed}ms — no resolver, no network`);
        } else {
          addLog("fetch", `"${asset.key}" fetched via signed URL in ${elapsed}ms (${fmtBytes(result.metadata.size ?? 0)})`);
        }

        updateAsset(asset.key, {
          status: "cached",
          fromCache: result.fromCache,
          loadTimeMs: elapsed,
          resolveCount: count,
          signedUrl: result.metadata.url ?? null,
          expiresAt: result.metadata.signedUrlExpiresAt ?? null,
        });
      } catch (err) {
        const elapsed = Math.round(performance.now() - start);
        const msg = err instanceof Error ? err.message : String(err);
        addLog("error", `"${asset.key}" failed: ${msg}`);
        updateAsset(asset.key, {
          status: "error",
          loadTimeMs: elapsed,
          error: msg,
        });
      }
    },
    [addLog, updateAsset],
  );

  const handleFetchAll = useCallback(async () => {
    for (const asset of ASSETS) {
      await fetchAsset(asset);
    }
  }, [fetchAsset]);

  const handleReset = useCallback(() => {
    storageRef.current = new MemoryStorageAdapter();
    cacheRef.current = createMediaCache({
      storage: storageRef.current,
      maxSizeBytes: 50 * 1024 * 1024,
      defaultStrategy: "cache-first",
      resolveSignedUrl: (key: string) => {
        const asset = ASSETS.find((a) => a.key === key);
        if (!asset) throw new Error(`Unknown asset key: ${key}`);
        resolveCountsRef.current[key] = (resolveCountsRef.current[key] ?? 0) + 1;
        const result = signPath(asset.path, SIGNED_TTL_SECONDS);
        addLog(
          "resolve",
          `Resolver called for "${key}" → ${truncateUrl(result.url, 60)} (expires in ${SIGNED_TTL_SECONDS}s)`,
        );
        return result;
      },
    });
    resolveCountsRef.current = Object.fromEntries(ASSETS.map((a) => [a.key, 0]));
    setAssetStates(Object.fromEntries(ASSETS.map((a) => [a.key, { ...INITIAL_STATE }])));
    setLog([]);
  }, [addLog]);

  // Tick the expiry counters
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  if (!tickRef.current) {
    tickRef.current = setInterval(() => setTick((t) => t + 1), 1000);
  }

  const anyLoaded = Object.values(assetStates).some((s) => s.status === "cached");

  return (
    <div>
      <div className="page-header">
        <h1>Signed URLs</h1>
        <p>
          Resources behind expiring signed URLs — fetched with a temporary signature,
          cached under a <strong>stable key</strong>. On re-fetch, the cache serves
          instantly without calling the resolver or the network.
        </p>
      </div>

      {/* How it works */}
      <div className="card">
        <h2>How It Works</h2>
        <div style={{ fontSize: 14, lineHeight: 1.7, color: "var(--text-secondary)" }}>
          <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "6px 16px", maxWidth: 600 }}>
            <strong style={{ color: "var(--accent)" }}>1. Request</strong>
            <span>App calls <code>cache.get("portrait/nietzsche-1")</code></span>
            <strong style={{ color: "var(--warning)" }}>2. Resolve</strong>
            <span>Library calls <code>resolveSignedUrl("portrait/nietzsche-1")</code> → signed URL with expiry</span>
            <strong style={{ color: "var(--accent)" }}>3. Fetch</strong>
            <span>Library fetches from the signed URL</span>
            <strong style={{ color: "var(--success)" }}>4. Cache</strong>
            <span>Response stored under stable key <code>"portrait/nietzsche-1"</code></span>
            <strong style={{ color: "var(--success)" }}>5. Re-fetch</strong>
            <span>Same key → <strong>cache hit</strong>. No resolver, no network, no signing.</span>
          </div>
        </div>
      </div>

      {/* Asset Table */}
      <div className="card">
        <h2>Protected Assets</h2>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ borderBottom: "2px solid var(--border)", textAlign: "left" }}>
                <th style={TH}>Asset</th>
                <th style={TH}>Stable Cache Key</th>
                <th style={TH}>Signed URL</th>
                <th style={TH}>Expires</th>
                <th style={TH}>Status</th>
                <th style={TH}>Resolver Calls</th>
                <th style={TH}>Action</th>
              </tr>
            </thead>
            <tbody>
              {ASSETS.map((asset) => {
                const s = assetStates[asset.key];
                return (
                  <tr key={asset.key} style={{ borderBottom: "1px solid var(--border)" }}>
                    <td style={TD}>{asset.label}</td>
                    <td style={TD}>
                      <code style={{ fontSize: 11, color: "var(--accent)" }}>{asset.key}</code>
                    </td>
                    <td style={{ ...TD, maxWidth: 220 }}>
                      {s.signedUrl ? (
                        <code style={{ fontSize: 10, wordBreak: "break-all", color: "var(--text-secondary)" }}>
                          {truncateUrl(s.signedUrl, 50)}
                        </code>
                      ) : (
                        <span style={{ color: "var(--text-secondary)" }}>—</span>
                      )}
                    </td>
                    <td style={TD}>
                      <span
                        style={{
                          color: s.expiresAt && Date.now() >= s.expiresAt
                            ? "var(--danger)"
                            : "var(--text-secondary)",
                          fontFamily: "monospace",
                          fontSize: 12,
                        }}
                      >
                        {fmtExpiry(s.expiresAt)}
                      </span>
                    </td>
                    <td style={TD}>
                      <StatusBadge state={s} />
                    </td>
                    <td style={{ ...TD, textAlign: "center", fontFamily: "monospace" }}>
                      {s.resolveCount}
                    </td>
                    <td style={TD}>
                      <button
                        className="btn btn-secondary"
                        style={{ fontSize: 12, padding: "4px 12px" }}
                        onClick={() => fetchAsset(asset)}
                        disabled={s.status === "resolving" || s.status === "fetching"}
                      >
                        {s.status === "cached" ? "Re-fetch" : "Sign & Fetch"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
          <button className="btn btn-primary" onClick={handleFetchAll}>
            Fetch All
          </button>
          {anyLoaded && (
            <button
              className="btn btn-primary"
              onClick={handleFetchAll}
              style={{ background: "var(--success)" }}
            >
              Fetch All Again (cache hits)
            </button>
          )}
          <button className="btn btn-danger" onClick={handleReset}>
            Reset Cache
          </button>
        </div>
      </div>

      {/* Resolution Log */}
      <div className="card">
        <h2>Resolution & Fetch Log</h2>
        <div className="event-log" style={{ maxHeight: 300 }}>
          {log.length === 0 && (
            <div style={{ color: "var(--text-secondary)", padding: 8 }}>
              Click "Sign & Fetch" to begin...
            </div>
          )}
          {log.map((entry) => (
            <div key={entry.id} className="event-log-item">
              <span className="event-type" style={{ color: logColor(entry.type) }}>
                {entry.type}
              </span>
              <span style={{ color: "var(--text-secondary)", fontSize: 11, minWidth: 90 }}>
                {entry.time}
              </span>
              <span className="event-key">{entry.detail}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Explanation */}
      <div className="card">
        <h2>What to Observe</h2>
        <ul style={{ fontSize: 14, lineHeight: 1.8, color: "var(--text-secondary)" }}>
          <li>
            <strong>First fetch:</strong> Resolver is called (count increments), a signed URL
            is generated with <code>?exp=...&sig=...</code>, and the resource is fetched from
            the network.
          </li>
          <li>
            <strong>Second fetch:</strong> The resolver is <strong>not called</strong> (count stays
            the same). Data is served instantly from cache. Zero network.
          </li>
          <li>
            <strong>The URL changes, the key endures:</strong> Each signing produces a different URL
            (the <code>exp</code> timestamp differs), but the cache key stays constant. The cache
            remembers by key, not by URL.
          </li>
          <li>
            <strong>After expiry:</strong> If the signed URL expires and the data is evicted, the
            next fetch would call the resolver again to get a fresh signature.
          </li>
        </ul>
      </div>
    </div>
  );
}

// ─── Sub-components ──────────────────────────────────────────

function StatusBadge({ state }: { state: AssetState }) {
  if (state.status === "idle") {
    return <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>Uncached</span>;
  }
  if (state.status === "resolving") {
    return <span style={{ color: "var(--warning)", fontSize: 12 }}>Signing…</span>;
  }
  if (state.status === "fetching") {
    return <span style={{ color: "var(--accent)", fontSize: 12 }}>Fetching…</span>;
  }
  if (state.status === "error") {
    return <span style={{ color: "var(--danger)", fontSize: 12 }}>Error</span>;
  }
  return (
    <span style={{ fontSize: 12 }}>
      {state.fromCache ? (
        <span style={{ color: "var(--success)", fontWeight: 600 }}>
          Cache Hit · {state.loadTimeMs}ms
        </span>
      ) : (
        <span style={{ color: "var(--accent)" }}>
          Downloaded · {state.loadTimeMs}ms
        </span>
      )}
    </span>
  );
}

function logColor(type: LogEntry["type"]): string {
  switch (type) {
    case "resolve": return "var(--warning)";
    case "fetch": return "var(--accent)";
    case "cache-hit": return "var(--success)";
    case "error": return "var(--danger)";
  }
}

const TH: React.CSSProperties = { padding: "8px 12px", fontSize: 12, color: "var(--text-secondary)", fontWeight: 600 };
const TD: React.CSSProperties = { padding: "8px 12px", verticalAlign: "middle" };
