# Electron Guide

media-cache works in Electron apps today. The core engine is pure JS with pluggable storage and networking — no browser APIs are hard-wired. This guide covers the three usage patterns (renderer, main, hybrid) and calls out what works out of the box versus what needs future work.

---

## Architecture

Electron has two process types, each with different capabilities:

| | Renderer process | Main process |
|---|---|---|
| Runtime | Chromium (full browser) | Node.js |
| DOM / Web APIs | Yes | No |
| `fetch` | Yes (native) | Yes (Node 18+) |
| IndexedDB / Cache API / OPFS | Yes | No |
| Service Worker | Yes | No |
| `node:fs` | No (unless `nodeIntegration`) | Yes |
| MSE / `<video>` | Yes | No |

media-cache is designed around two injection points that make it process-agnostic:

1. **`StorageAdapter`** — any object with `read`/`write`/`delete`/`exists`/`getSize`/`listKeys`/`getTotalSize` over `ArrayBuffer` values.
2. **`config.request`** — an optional `(url, init?) => Promise<Response>` fetcher. Falls back to `globalThis.fetch` if omitted.

---

## Option 1: Renderer Process Only

The renderer is a full Chromium browser. All web features work unchanged — this is identical to the [Quick Start — Web](../README.md#quick-start--web) path.

```typescript
import { createMediaCache } from "media-cache";
import { IndexedDBStorageAdapter } from "media-cache/web";

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter({ dbName: "my-electron-cache" }),
  maxSizeBytes: 500 * 1024 * 1024,
  defaultStrategy: "cache-first",
});

const result = await cache.get("https://cdn.example.com/image.jpg");
```

Everything in the web docs applies: Cache API and OPFS storage adapters, Service Worker integration, MSE video streaming, React/Vue/Svelte hooks, `DownloadHandle` with blob URLs — all work as documented.

**When to use this**: simple apps where the cache only needs to live while the window is open, or where you want maximum feature parity with a web deployment.

---

## Option 2: Main Process (Node.js)

For persistent disk-backed caching that survives window reloads and multiple BrowserWindows, run media-cache in the main process with the filesystem storage adapter.

### Install

```bash
npm install media-cache
```

### Setup

```typescript
// main.ts (Electron main process)
import { app } from "electron";
import { createMediaCache } from "media-cache";
import { FilesystemStorageAdapter } from "media-cache/node";
import { join } from "node:path";

const cache = createMediaCache({
  storage: new FilesystemStorageAdapter({
    directory: join(app.getPath("userData"), "media-cache"),
  }),
  maxSizeBytes: 1024 * 1024 * 1024, // 1 GB
  defaultStrategy: "cache-first",
  serviceWorkerControlled: false,
  debug: true,
});
```

Key configuration notes:

- **`serviceWorkerControlled: false`** — the main process has no Service Worker. The library auto-detects this (`typeof navigator !== "undefined"` check), but setting it explicitly is clearer.
- **`config.request`** — omit it and the library uses `globalThis.fetch`, which exists in Node 18+ / Electron 25+. For older Electron or custom proxy/cookie handling, pass your own fetcher.
- **`FilesystemStorageAdapter`** stores each cache entry as a file under the configured directory, with URL-safe key sanitization.

### Basic usage

```typescript
// Fetch and cache an image
const result = await cache.get("https://cdn.example.com/photo.jpg");
console.log(result.metadata.key);       // cache key
console.log(result.metadata.sizeBytes); // bytes cached
console.log(result.fromCache);          // true on subsequent calls

// Check stats
const stats = await cache.stats();
console.log(`${stats.entryCount} entries, ${stats.totalSize} bytes`);

// Eviction runs automatically when maxSizeBytes is exceeded
```

### Exposing to renderer via IPC

```typescript
// main.ts — handle IPC from renderer
import { ipcMain } from "electron";

ipcMain.handle("cache:get", async (_event, url: string, options?) => {
  const result = await cache.get(url, options);
  return {
    key: result.metadata.key,
    fromCache: result.fromCache,
    sizeBytes: result.metadata.sizeBytes,
    contentType: result.metadata.contentType,
  };
});

ipcMain.handle("cache:has", async (_event, key: string) => {
  return cache.has(key);
});

ipcMain.handle("cache:stats", async () => {
  return cache.stats();
});

ipcMain.handle("cache:invalidate", async (_event, key: string) => {
  return cache.invalidate(key);
});

ipcMain.handle("cache:clear", async () => {
  return cache.clear();
});
```

```typescript
// preload.ts
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("mediaCache", {
  get: (url: string, options?: unknown) =>
    ipcRenderer.invoke("cache:get", url, options),
  has: (key: string) => ipcRenderer.invoke("cache:has", key),
  stats: () => ipcRenderer.invoke("cache:stats"),
  invalidate: (key: string) => ipcRenderer.invoke("cache:invalidate", key),
  clear: () => ipcRenderer.invoke("cache:clear"),
});
```

```typescript
// renderer.ts
const result = await window.mediaCache.get("https://cdn.example.com/photo.jpg");
```

**When to use this**: background download managers, offline-capable apps, persistent caches that outlive individual windows.

---

## Option 3: Hybrid (Recommended for Complex Apps)

Run **two cache instances** — one in each process — for different responsibilities.

```
Main process                           Renderer process
┌──────────────────────────┐          ┌──────────────────────────┐
│  createMediaCache({      │          │  createMediaCache({      │
│    storage: Filesystem,  │  ◄─IPC─► │    storage: IndexedDB,   │
│    strategy: cache-first │          │    strategy: cache-first │
│  })                      │          │  })                      │
│                          │          │                          │
│  - background prefetch   │          │  - DownloadHandle + hooks│
│  - persistent disk cache │          │  - blob URLs / SW serving│
│  - survives restarts     │          │  - MSE video playback    │
└──────────────────────────┘          └──────────────────────────┘
```

| Concern | Main process | Renderer process |
|---|---|---|
| Storage | `FilesystemStorageAdapter` (disk) | IndexedDB / Cache API / OPFS |
| Persistence | Survives restarts | Cleared with browser data |
| Networking | Background prefetch, preloading | On-demand, user-triggered |
| Video playback | Pre-cache chunks | MSE streaming, `<video>` |
| UI integration | None (headless) | React/Vue hooks, `DownloadHandle` |
| Service Worker | No | Optional |

### Typical flow

1. Main process prefetches or downloads media in the background.
2. Renderer requests a resource via IPC.
3. Main reads from disk, sends the `ArrayBuffer` (or a `file://` path) to the renderer.
4. Renderer displays the content (or writes it to its own web cache for SW serving).

### Sharing cached data

The main process can write files to a known directory, and the renderer can reference them:

```typescript
// main.ts — resolve a cached file to an absolute path
ipcMain.handle("cache:resolvePath", async (_event, key: string) => {
  const exists = await cache.has(key);
  if (!exists) return null;
  // FilesystemStorageAdapter stores files at: directory + sanitized key
  // For direct file:// access, return the path
  return join(app.getPath("userData"), "media-cache", sanitizeKey(key));
});
```

```typescript
// renderer — load a cached image via file://
const filePath = await window.mediaCache.resolvePath(cacheKey);
if (filePath) {
  img.src = `file://${filePath}`;
}
```

> **Note**: `file://` URLs require appropriate `webSecurity` and CSP configuration in your `BrowserWindow`. The `protocol.registerFileProtocol` API is a safer alternative.

---

## What Works Today

| Feature | Renderer | Main | Notes |
|---|---|---|---|
| `createMediaCache()` | Yes | Yes | Core engine is pure JS |
| All 5 cache strategies | Yes | Yes | |
| Eviction (LRU / LFU / decay) | Yes | Yes | |
| Proactive sweep | Yes | Yes | |
| Idle cache decay | Yes | Yes | |
| Download queue / concurrency | Yes | Yes | |
| Retry with backoff | Yes | Yes | |
| Metrics / observability | Yes | Yes | |
| Event system | Yes | Yes | |
| ETag revalidation | Yes | Yes | |
| Pinned entries | Yes | Yes | |
| `FilesystemStorageAdapter` | No | Yes | `media-cache/node` |
| IndexedDB / Cache API / OPFS | Yes | No | `media-cache/web` |
| Service Worker integration | Yes | No | |
| `DownloadHandle` with blob URLs | Yes | Partial | Blob URL fallback may not resolve in Node |
| MSE video streaming | Yes | No | Requires `MediaSource` + DOM |
| React / Vue / Svelte hooks | Yes | No | |
| Video prefetch (progressive / full) | Yes | Yes | Fetch + store; playback is renderer-only |
| Chunk-level video eviction | Yes | Yes | Via `RangeStore` on any `StorageAdapter` |

---

## Known Gaps and Future Work

### `DownloadHandle.src` in the main process

In non-SW mode, `DownloadHandle` resolves `.src` to a blob URL via `new Blob()` + `URL.createObjectURL()`. Node 18+ has `Blob` but `URL.createObjectURL` is browser-only.

The current code has a try/catch fallback, so it won't crash — `.src` will just remain the cache key string rather than a usable URL.

**Possible fix**: add a `resolveUri` callback to `MediaCacheConfig` that lets Electron apps return a `file://` path or custom protocol URL instead of a blob URL.

### No dedicated Electron SDK

There is no `electron-media-cache` package that auto-wires IPC between main and renderer. The IPC bridge shown above is manual. A future SDK could provide:

- A prebuilt preload script with type-safe API
- Automatic `file://` or custom protocol (`media-cache://`) URL resolution
- A renderer-side client that wraps `ipcRenderer.invoke` with the full `MediaCache` interface
- `DownloadHandle`-like reactive state over IPC (via `ipcRenderer.on` for progress events)

### No Electron test app

There is no `test-app-electron` project yet (comparable to `test-app-flutter` or `test-app-ionic`). Building one would validate the end-to-end path: main process caching, IPC bridge, renderer consumption, and file:// serving.

### Video playback across processes

The main process can prefetch and cache video chunks (progressive or full download mode), but playback always happens in the renderer via MSE or `<video src>`. Bridging pre-cached video data from the main process to the renderer's MSE pipeline would need either:

- Sending `ArrayBuffer` chunks over IPC (works but memory-copies across processes)
- Writing to a shared filesystem path and using `file://` with `<video src>` (simpler, works for progressive MP4/WebM)
- A custom protocol handler (`protocol.registerStreamProtocol`) that streams from the main-process cache on demand

### Index persistence

`StorageBackedIndexStorage` (which stores the metadata index in the same `StorageAdapter`) works with `FilesystemStorageAdapter` in theory, but hasn't been tested end-to-end in an Electron context. If index corruption is a concern, a dedicated JSON or SQLite index would be more robust for long-running desktop apps.

---

## Minimum Requirements

| Requirement | Version |
|---|---|
| Electron | 25+ (Node 18 with native `fetch`) |
| Node.js (if standalone) | 18+ |
| `media-cache` | Current |

For older Electron versions (< 25), pass a custom `request` function using `node-fetch` or `undici`.
