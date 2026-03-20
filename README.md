# MediaCache

**Cross-platform streaming media cache — images, video, audio, any file.**

One cache engine to serve them all. Streaming-first. Platform-agnostic. Written in TypeScript with framework bindings for React, Vue, Svelte, Preact, and Angular.

---

- [Why MediaCache](#why-mediacache)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Platform Storage Adapters](#platform-storage-adapters)
- [Cache Strategies](#cache-strategies)
- [Configuration](#configuration)
- [Eviction & Expiry](#eviction--expiry)
- [Cache Invalidation](#cache-invalidation)
- [Signed URL Handling](#signed-url-handling)
- [Prefetching](#prefetching)
- [Concurrent Deduplication](#concurrent-deduplication)
- [Video Streaming & Range Caching](#video-streaming--range-caching)
- [HLS & DASH Adaptive Streaming](#hls--dash-adaptive-streaming)
- [Third-Party Player Integration](#third-party-player-integration)
- [Framework Bindings](#framework-bindings)
- [State Management](#state-management)
- [Event System](#event-system)
- [Cache Buffer Visualisation](#cache-buffer-visualisation)
- [Plugin System](#plugin-system)
- [Metrics & Observability](#metrics--observability)
- [Testing Utilities](#testing-utilities)
- [API Reference](#api-reference)
- [Architecture](#architecture)
- [Sub-Path Imports](#sub-path-imports)

---

## Why MediaCache

The current ecosystem is fragmented. Image caching libraries don't handle video. Video caching doesn't exist in React Native. File download utilities have no intelligence. Every media type needs a different library with its own cache, its own storage, its own eviction policy.

MediaCache replaces all of that with a single caching layer:

```
Before (5+ libraries):              After (1 library):
images  → expo-image cache          all media → cache.get(url) → local URI
video   → blob-util + manual        prefetch  → cache.prefetch([urls])
audio   → expo-av + manual          offline   → automatic
files   → expo-file-system          eviction  → single unified policy
prefetch → custom per type          progress  → built-in events + hooks
eviction → hope for the best        streaming → byte-range aware
```

Your image component, video player, and audio player all receive local URIs. They don't know they're using a cache. They just get fast local files.

---

## Installation

```bash
npm install media-cache
```

All sub-path imports are tree-shakeable — only the code you import ends up in your bundle. ESM and CJS with full TypeScript declarations.

---

## Quick Start

### Vanilla JS

```javascript
import { createMediaCache } from "media-cache"
import { IndexedDBStorageAdapter } from "media-cache/web"

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter({ dbName: "my-cache" }),
  maxCacheSize: 500 * 1024 * 1024, // 500MB
  defaultStrategy: "cache-first",
})

// Cache a resource
cache.get("https://cdn.example.com/hero.jpg").then(result => {
  console.log(result.fromCache ? "From cache" : "Downloaded")
})

// Prefetch in background
cache.prefetch([
  "https://cdn.example.com/logo.png",
  "https://cdn.example.com/product-1.jpg",
], { priority: "low" })

// Listen to events
cache.on("downloadProgress", event => {
  console.log(`${event.key}: ${Math.round(event.percent)}%`)
})

// Cancel a download
const handle = cache.get("https://cdn.example.com/large.mp4", { priority: "high" })
handle.cancel()
```

For complete vanilla JS examples (download manager, events, signed URLs, cache strategies), see [`docs/vanilla-js.md`](docs/vanilla-js.md).

### React

```tsx
import { createMediaCache } from "media-cache"
import { IndexedDBStorageAdapter } from "media-cache/web"
import { CacheProvider, useCachedMedia } from "media-cache/react"

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter(),
})

function App() {
  return (
    <CacheProvider cache={cache}>
      <HeroImage />
    </CacheProvider>
  )
}

function HeroImage() {
  const { uri, loading, error } = useCachedMedia("https://cdn.example.com/hero.jpg")
  if (loading) return <div>Loading...</div>
  if (error) return <div>Error: {error.message}</div>
  return <img src={uri} alt="Hero" />
}
```

### Vue 3

```vue
<script setup>
import { useCachedMedia, useMediaCache } from "media-cache/vue"

const cache = useMediaCache()
const { uri, loading, error } = useCachedMedia(cache, "https://cdn.example.com/hero.jpg")
</script>

<template>
  <div v-if="loading">Loading...</div>
  <div v-else-if="error">Error: {{ error.message }}</div>
  <img v-else :src="uri" alt="Hero" />
</template>
```

### Svelte

```svelte
<script>
  import { createCachedMediaStore } from "media-cache/svelte"
  import { cache } from "./cache"

  const media = createCachedMediaStore(cache, "https://cdn.example.com/hero.jpg")
</script>

{#if $media.loading}
  <div>Loading...</div>
{:else if $media.error}
  <div>Error: {$media.error.message}</div>
{:else}
  <img src={$media.uri} alt="Hero" />
{/if}
```

### Cache-First with TTL

```typescript
const result = await cache.get("https://cdn.example.com/hero.jpg", {
  strategy: "cache-first",
  ttl: 86400, // seconds
})
```

### Priority Downloads

```typescript
cache.get(heroVideoUrl, { priority: "high" })
thumbnails.forEach(url => cache.get(url, { priority: "normal" }))
cache.get(analyticsPayload, { priority: "background" })
```

### Tags and Group Invalidation

```typescript
await cache.get(url, { tags: ["campaign-summer", "hero-images"] })
await cache.invalidateByTag("campaign-summer")
```

### Download Progress

```typescript
const handle = cache.get(largeVideoUrl, {
  onProgress: ({ bytesReceived, totalBytes, percent }) => {
    console.log(`${(percent * 100).toFixed(0)}%`)
  },
})
handle.cancel()
handle.setPriority("high")
const result = await handle
```

---

## Platform Storage Adapters

MediaCache is storage-agnostic. You bring the vessel; the cache brings the intelligence.

### Browser — IndexedDB

```typescript
import { IndexedDBStorageAdapter } from "media-cache/web"

const storage = new IndexedDBStorageAdapter({
  dbName: "media-cache",
  storeName: "files",
})
```

### Node.js — Filesystem

```typescript
import { FileSystemStorageAdapter } from "media-cache/node"

const storage = new FileSystemStorageAdapter({
  directory: "/tmp/media-cache",
})
```

### In-Memory (Testing)

```typescript
import { MemoryStorageAdapter } from "media-cache"

const storage = new MemoryStorageAdapter()
```

### Custom Storage

Implement the `StorageAdapter` interface to back the cache with anything — SQLite, Redis, S3, or your own invention:

```typescript
import type { StorageAdapter } from "media-cache"

class MyCustomStorage implements StorageAdapter {
  async read(key: string): Promise<ArrayBuffer | null> { /* ... */ }
  async write(key: string, data: ArrayBuffer): Promise<void> { /* ... */ }
  async delete(key: string): Promise<void> { /* ... */ }
  async exists(key: string): Promise<boolean> { /* ... */ }
  async getSize(key: string): Promise<number | null> { /* ... */ }
  async listKeys(prefix?: string): Promise<string[]> { /* ... */ }
  async getTotalSize(): Promise<number> { /* ... */ }
}
```

---

## Cache Strategies

Five strategies control how the cache resolves requests:

| Strategy                 | Behaviour                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------ |
| `cache-first`            | Check cache, fetch only on miss. Fastest for static assets.                          |
| `network-first`          | Always fetch, fall back to cache on failure. Best for frequently changing content.    |
| `stale-while-revalidate` | Serve cache immediately, refresh in background. Best balance of speed and freshness. |
| `cache-only`             | Never fetch. Fails if not cached. For offline-only scenarios.                        |
| `network-only`           | Never cache. Always fetch. For one-time or sensitive requests.                       |

Set the default strategy globally or override per-request:

```typescript
const cache = createMediaCache({
  storage,
  defaultStrategy: "cache-first",
})

await cache.get(url, { strategy: "network-first" })
```

---

## Configuration

```typescript
import { createMediaCache } from "media-cache"

const cache = createMediaCache({
  // Required
  storage: storageAdapter,

  // Networking
  request: fetch,                   // custom fetcher (default: globalThis.fetch)
  method: "GET",                    // default HTTP method
  headers: {                        // global default headers
    "Authorization": "Bearer <token>",
  },

  // Cache policy
  defaultStrategy: "cache-first",
  defaultTtl: 86400,                // default TTL in seconds
  ignoreServerHeaders: false,       // ignore Cache-Control, ETag, etc.

  // Eviction
  maxCacheSize: 500 * 1024 * 1024,  // 500MB cache budget
  cleanupInterval: 3600,            // run cleanup every hour (seconds)

  // Concurrency
  concurrency: {
    maxConcurrent: 6,
  },

  // Retry (opt-in)
  retry: {
    maxRetries: 3,
    backoff: "exponential",
    backoffDelay: 1000,
  },

  // Signed URLs
  resolveSignedUrl: async (key) => {
    const res = await fetch(`/api/sign?key=${encodeURIComponent(key)}`)
    const { url, expiresAt } = await res.json()
    return { url, expiresAt }
  },

  // Integrity
  verifyIntegrity: false,

  // Plugins
  plugins: [myPlugin],

  // Debug
  debug: true,
})
```

### Per-Request Options

Every `cache.get()` call accepts options that override global defaults:

```typescript
await cache.get(url, {
  strategy: "network-first",
  ttl: 3600,
  priority: "high",
  tags: ["campaign-q4"],
  version: "v2.1.0",
  headers: { "Accept": "image/webp" },
  cacheKey: "custom-key",
  naming: "uuid",
  filename: "hero.jpg",
  ignoreServerHeaders: true,
  integrity: "sha256-abc123...",
  onProgress: (event) => { /* ... */ },
  signal: abortController.signal,
  resolveSignedUrl: async (key) => fetchFreshSignedUrl(key),
})
```

---

## Eviction & Expiry

Three eviction policies work together to govern the cache:

### TTL (Time-to-Live)

Each entry has an expiration time. Expired entries are removed on access (lazy) and during periodic cleanup (eager).

```typescript
await cache.get(url, { ttl: 3600 })
```

### Size Limit

When the cache exceeds `maxCacheSize`, the least recently used entries are evicted until the cache fits within budget.

### LRU (Least Recently Used)

When size-based eviction triggers, entries are ranked by last access time. The least recently accessed are evicted first.

### Execution Order

1. **TTL first** — remove all expired entries
2. **Size limit** — if still over budget, evict LRU entries until within limit
3. **Lazy TTL** — on every cache access, expired entries are caught and removed

---

## Cache Invalidation

### By Key

```typescript
await cache.invalidate("https://cdn.example.com/hero.jpg")
```

### By Pattern

```typescript
await cache.invalidateByPattern("https://cdn.example.com/products/*")
await cache.invalidateByPattern(/\/products\/\d+\.jpg$/)
```

### By Tag

```typescript
await cache.invalidateByTag("campaign-summer")
```

### Soft vs Hard

```typescript
// Soft: mark as stale, revalidate on next access
await cache.invalidate(url, { mode: "soft" })

// Hard: delete immediately
await cache.invalidate(url, { mode: "hard" })
```

---

## Signed URL Handling

Signed URLs carry their own expiration, independent of cache TTL. When a signed URL expires, the cached content may still be fresh, but the URL to refresh it has died.

MediaCache handles this automatically:

```typescript
const cache = createMediaCache({
  storage,
  resolveSignedUrl: async (key) => {
    const res = await fetch(`/api/sign?key=${encodeURIComponent(key)}`)
    const { url, expiresAt } = await res.json()
    return { url, expiresAt }
  },
})

// The cache key is stable. The fetch URL is ephemeral.
// First call: resolver fires, URL signed, resource fetched and cached
await cache.get("private/video.mp4")

// Second call: served from cache — no resolver, no network, no signing
await cache.get("private/video.mp4")
```

Supports automatic expiry detection for AWS S3 (`X-Amz-Date` + `X-Amz-Expires`), Google Cloud Storage (`X-Goog-Date` + `X-Goog-Expires`), Azure Blob SAS tokens (`se`), and Cloudflare signed URLs (`exp`).

### Automatic Re-Resolution on 403

If a download receives a `403 Forbidden` response (indicating an expired signature), MediaCache automatically:

1. Calls `resolveSignedUrl` again to obtain a fresh URL
2. Retries the download with the new signature
3. Respects the retry configuration for backoff timing

---

## Prefetching

```typescript
await cache.prefetch("https://cdn.example.com/next-page-hero.jpg")

await cache.prefetch([
  "https://cdn.example.com/video-1.mp4",
  "https://cdn.example.com/video-2.mp4",
], { priority: "normal" })
```

---

## Concurrent Deduplication

When multiple components request the same URL simultaneously, only one network request is made. All requesters receive the same result.

```typescript
const [a, b, c] = await Promise.all([
  cache.get("https://cdn.example.com/shared.mp4"),
  cache.get("https://cdn.example.com/shared.mp4"),
  cache.get("https://cdn.example.com/shared.mp4"),
])
```

---

## Video Streaming & Range Caching

MediaCache caches video at the byte-range level, enabling streaming playback before the full file is downloaded.

### Cache While Playing

```javascript
import { createVideoSession } from "media-cache/video"
import { IndexedDBStorageAdapter } from "media-cache/web"

const session = createVideoSession("https://cdn.example.com/movie.mp4", {
  storage: new IndexedDBStorageAdapter(),
  mimeType: 'video/mp4; codecs="avc1.640029,mp4a.40.2"',
})

const video = document.getElementById("player")
await session.attachTo(video)
session.startCaching()
video.play()
```

`createVideoSession` encapsulates the full MSE (MediaSource Extensions) pipeline — SourceBuffer management, byte feeding, seek handling — behind a simple `attachTo` call.

### Range-Aware Fetching

```typescript
import { RangeMap, fetchRange, probeRangeSupport } from "media-cache/video"

const map = new RangeMap()
map.add(0, 500)
map.add(1000, 1500)
map.missing(0, 2000)  // [{ start: 500, end: 1000 }, { start: 1500, end: 2000 }]
```

### MP4 Moov Atom Detection

```typescript
import { scanTopLevelBoxes, isFastStart } from "media-cache/video"

const boxes = scanTopLevelBoxes(buffer)
const fastStart = isFastStart(boxes)
```

### Streaming Sessions

The lower-level streaming session orchestrates range probing, moov parsing, and keyframe-aligned fetching:

```typescript
import { createStreamingAdapter } from "media-cache/video"

const adapter = createStreamingAdapter({
  cache,
  url: "https://cdn.example.com/video.mp4",
  prefetchBytes: 2 * 1024 * 1024,
})

await adapter.start()
adapter.onSeek(30.5)
adapter.onPause()
adapter.onPlay()
```

---

## HLS & DASH Adaptive Streaming

Tree-shakeable sub-path imports — only bundled if you use them.

### HLS

```typescript
import { parseHlsManifest, createHlsSession } from "media-cache/hls"

const playlist = parseHlsManifest(m3u8Text, baseUrl)
// playlist.type, playlist.variants, playlist.segments, playlist.streamType

const session = createHlsSession(cache, masterUrl)
await session.start()
const segmentUri = await session.getSegment(0)
```

### DASH

```typescript
import { parseDashMpd, createDashSession } from "media-cache/dash"

const mpd = parseDashMpd(mpdXml)
// mpd.periods, adaptationSets, representations, segments

const session = createDashSession(cache, mpdUrl)
await session.start()
const segmentUri = await session.getSegment("video", 0)
```

---

## Third-Party Player Integration

MediaCache integrates with any video player via the `StreamingPlayerAdapter` interface. See [`docs/third-party-players.md`](docs/third-party-players.md) for integration patterns with hls.js, dash.js, Video.js, Shaka Player, and custom players.

---

## Framework Bindings

All bindings are tree-shakeable sub-path imports. Only the framework you use is bundled.

### React

```tsx
import { CacheProvider, useCachedMedia, useCachedVideo, CachedImage } from "media-cache/react"
```

Hooks: `useCachedMedia`, `useCachedVideo`, `useCacheState`. Components: `CachedImage`, `CachedVideo`, `CacheBufferBar`. SSR-safe.

### Vue 3

```typescript
import { createCachePlugin, useCachedMedia, useCacheState } from "media-cache/vue"
```

Composables with `ref`-based reactivity. Vuex and Pinia store adapters included.

### Svelte

```typescript
import { createCachedMediaStore } from "media-cache/svelte"
```

Writable stores that integrate with Svelte's `$` syntax.

### Preact

```typescript
import { useCachedMedia } from "media-cache/preact"
```

Same API as React hooks, zero React dependency.

### Angular

```typescript
import { MediaCacheService, MEDIA_CACHE_TOKEN } from "media-cache/angular"
```

Injectable service with Observable-based state, `getCached$()` pipes, and DI provider factory.

---

## State Management

The state layer is pluggable, optional, and framework-agnostic.

### Core Store (Vanilla JS)

```typescript
import { createCacheStore } from "media-cache"

const store = createCacheStore(cache)

const unsubscribe = store.subscribe(() => {
  const state = store.getSnapshot()
  console.log("Hit rate:", state.metrics.hitRate)
  console.log("Active downloads:", state.activeCount)
})
```

### Redux

```typescript
import { createReduxBinding } from "media-cache"

const binding = createReduxBinding(store)
binding.syncToRedux(reduxStore.dispatch)
```

### Zustand

```typescript
import { createZustandSlice } from "media-cache"

const useAppStore = create((set) => ({
  ...createZustandSlice(cacheStore)(set),
}))
```

### MobX

```typescript
import { createMobxBinding } from "media-cache"

const binding = createMobxBinding(cacheStore)
binding.syncToObservable(appStore, runInAction)
```

All adapters have **zero runtime dependency** on their respective libraries.

---

## Event System

MediaCache emits 14 lifecycle events:

| Event               | Description                     |
| ------------------- | ------------------------------- |
| `mediaRequested`    | A resource was requested        |
| `downloadStarted`   | Download began                  |
| `downloadProgress`  | Download progress update        |
| `downloadCompleted` | Download finished               |
| `downloadFailed`    | Download failed                 |
| `downloadCancelled` | Download was cancelled          |
| `cacheHit`          | Resource served from cache      |
| `cacheMiss`         | Resource not in cache           |
| `cacheStored`       | Resource written to cache       |
| `cacheEvicted`      | Resource evicted from cache     |
| `cacheExpired`      | Resource TTL expired            |
| `cacheInvalidated`  | Resource explicitly invalidated |
| `cacheCleared`      | Entire cache cleared            |
| `error`             | General error                   |

```typescript
cache.on("cacheHit", (event) => {
  console.log(`Hit: ${event.key} (${event.size} bytes)`)
})

cache.on("cacheEvicted", (event) => {
  console.log(`Evicted: ${event.key} (reason: ${event.reason})`)
})
```

### Adapter Events

Streaming adapter events communicate between the cache and video players:

```typescript
import { AdapterEventEmitter } from "media-cache/video"

const emitter = new AdapterEventEmitter()
emitter.on("bufferProgress", (event) => { /* bufferedRanges, totalBytes */ })
emitter.on("seekReady", (event) => { /* timeMs */ })
emitter.on("streamReady", (event) => { /* uri */ })
```

---

## Cache Buffer Visualisation

Expose which bytes are cached and which remain unfetched, mapped to video timeline positions:

```typescript
import { mapBytesToTimeline, computeBufferedDurationPercent } from "media-cache/video"

const timeline = mapBytesToTimeline(byteRanges, trackInfo)
const percent = computeBufferedDurationPercent(timeline, totalDurationMs)
```

```tsx
import { CacheBufferBar } from "media-cache/react"

<CacheBufferBar
  bufferedTimeline={timeline}
  durationMs={120000}
  currentTimeMs={45000}
  height={4}
  color="#4CAF50"
/>
```

---

## Plugin System

Extend the cache with lifecycle hooks:

```typescript
import type { MediaCachePlugin } from "media-cache"

const analyticsPlugin: MediaCachePlugin = {
  name: "analytics",
  downloadWillStart: async (url, key, options) => {
    trackEvent("download_start", { url })
    return options
  },
  downloadDidComplete: async (url, key, options, metadata) => {
    trackEvent("download_complete", { url, size: metadata.size })
  },
  downloadDidFail: async (url, key, options, error) => {
    trackEvent("download_error", { url, error: error.message })
  },
  cacheKeyWillResolve: async (url, key) => key,
  cacheWillWrite: async (url, key, data) => data,
  cacheWillEvict: async (key, metadata) => true,
  handlerDidError: async (url, key, options, error) => null,
}

const cache = createMediaCache({ storage, plugins: [analyticsPlugin] })
```

---

## Metrics & Observability

```typescript
const metrics = cache.getMetrics()
// totalRequests, cacheHits, cacheMisses, hitRate, totalBytesDownloaded,
// totalBytesServedFromCache, bandwidthSavedPercent, activeDownloads, queuedDownloads

const queue = cache.getQueueState()
// { active: 3, queued: 12, byPriority: { high: 2, normal: 8, low: 2, background: 0 } }

const stats = await cache.stats()
// { totalFiles: 142, totalSize: 478_000_000, maxSize: 500_000_000 }
```

### Debug Logging

```typescript
const cache = createMediaCache({ storage, debug: true })
// [MediaCache] HIT hero.jpg (1.2ms, 45KB)
// [MediaCache] MISS video.mp4
// [MediaCache] DONE video.mp4 (2.3MB)
// [MediaCache] EVICT old-banner.jpg (lru, freed 120KB)
```

---

## Testing Utilities

```typescript
import { createTestCache, createMockNetwork } from "media-cache/testing"

const cache = createTestCache()

cache.seed("https://cdn.example.com/hero.jpg", {
  data: new ArrayBuffer(1024),
  contentType: "image/jpeg",
})

await cache.get("https://cdn.example.com/hero.jpg")
expect(cache.getHitCount()).toBe(1)
```

### Mock Network

```typescript
const network = createMockNetwork()

network.onGet("https://cdn.example.com/video.mp4").respond({
  status: 200,
  headers: { "Content-Length": "1000000" },
  body: new ArrayBuffer(1_000_000),
})

const cache = createMediaCache({
  storage: new MemoryStorageAdapter(),
  request: network.fetch,
})
```

---

## API Reference

### `createMediaCache(config)`

Creates a MediaCache instance. Returns the `MediaCache` interface:

| Method                         | Description                                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------- |
| `get(url, options?)`           | Fetch and cache a resource. Returns a `DownloadHandle` (Promise + cancel + setPriority). |
| `prefetch(urls, options?)`     | Pre-download one or more URLs at low priority.                                           |
| `has(url)`                     | Check if a URL is cached.                                                                |
| `invalidate(url, options?)`    | Invalidate a single entry (soft or hard).                                                |
| `invalidateByPattern(pattern)` | Invalidate entries matching a glob or regex.                                             |
| `invalidateByTag(tag)`         | Invalidate all entries with a given tag.                                                 |
| `delete(key)`                  | Delete a single entry by cache key.                                                      |
| `deleteMany(keys)`             | Delete multiple entries.                                                                 |
| `clear()`                      | Clear the entire cache.                                                                  |
| `list()`                       | List all cached entry metadata.                                                          |
| `stats()`                      | Get cache statistics (totalFiles, totalSize, maxSize).                                   |
| `getMetrics()`                 | Get performance metrics snapshot.                                                        |
| `getQueueState()`              | Get download queue state.                                                                |
| `on(type, listener)`           | Subscribe to a cache event. Returns an unsubscribe function.                             |
| `destroy()`                    | Stop all background tasks and release resources.                                         |

### `createVideoSession(url, options)`

Creates a `VideoSession` for cache-while-playing:

- `attachTo(videoElement)` — binds MSE pipeline to a `<video>` element
- `startCaching()` / `stopCaching()` — control background downloading
- `onSeek()` / `onPlay()` / `onPause()` — wire to video element events
- `on(event, listener)` — subscribe to `cacheProgress`, `feedProgress`, `complete`, `error`
- `destroy()` — tear down MSE, abort downloads, release resources

### `createHlsSession(cache, url)` / `createDashSession(cache, url)`

Manifest-aware caching sessions. Parse HLS playlists or DASH MPDs, cache segments, and prefetch ahead of playback position.

### `createCacheStore(cache)`

Creates an observable state store:

| Method                | Description                                      |
| --------------------- | ------------------------------------------------ |
| `subscribe(listener)` | Subscribe to state changes. Returns unsubscribe. |
| `getSnapshot()`       | Get the current immutable `CacheSnapshot`.       |
| `getDownload(key)`    | Get a single download's state, or null.          |
| `destroy()`           | Stop listening to cache events.                  |

---

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                        Your Application                      │
├──────────┬────────┬────────┬────────┬────────┬──────────────┤
│  React   │ Vue 3  │ Svelte │ Preact │Angular │  Vanilla JS  │
│  Hooks   │Composab│ Stores │ Hooks  │Service │              │
├──────────┴────────┴────────┴────────┴────────┴──────────────┤
│                       media-cache                            │
│  ┌──────────┐ ┌──────────┐ ┌────────┐ ┌──────────────────┐ │
│  │Strategies│ │  Queue   │ │Eviction│ │  Event Emitter   │ │
│  └──────────┘ └──────────┘ └────────┘ └──────────────────┘ │
│  ┌──────────┐ ┌──────────┐ ┌────────┐ ┌──────────────────┐ │
│  │  Retry   │ │ Plugins  │ │Metadata│ │  State Store     │ │
│  └──────────┘ └──────────┘ └────────┘ └──────────────────┘ │
│  ┌──────────────────────────────────────────────────────┐   │
│  │  Streaming Engine (RangeMap, MP4 Parser, MSE)        │   │
│  └──────────────────────────────────────────────────────┘   │
│  ┌─────────┐  ┌──────────┐  ┌───────────┐                  │
│  │  HLS    │  │  DASH    │  │  Video    │  ← tree-shakeable│
│  └─────────┘  └──────────┘  └───────────┘                  │
├─────────────────────────────────────────────────────────────┤
│                   StorageAdapter Interface                    │
├──────────┬──────────────┬───────────────────────────────────┤
│ IndexedDB│  Node FS     │           Custom                  │
│  (web)   │              │                                   │
└──────────┴──────────────┴───────────────────────────────────┘
```

---

## Sub-Path Imports

```typescript
import { createMediaCache } from "media-cache"              // core engine
import { IndexedDBStorageAdapter } from "media-cache/web"    // browser storage
import { createVideoSession } from "media-cache/video"       // video streaming + MSE
import { createHlsSession } from "media-cache/hls"           // HLS manifest + segment caching
import { createDashSession } from "media-cache/dash"          // DASH MPD + segment caching
import { useCachedMedia } from "media-cache/react"            // React hooks + CacheProvider
import { useCachedMedia } from "media-cache/vue"              // Vue 3 composables + plugin
import { createCachedMediaStore } from "media-cache/svelte"   // Svelte stores
import { useCachedMedia } from "media-cache/preact"           // Preact hooks
import { MediaCacheService } from "media-cache/angular"       // Angular service + DI
import { FileSystemStorageAdapter } from "media-cache/node"   // Node.js filesystem
import { createMockCache } from "media-cache/testing"         // Test utilities + mocks
```

### CDN / Script Tag

```html
<script src="https://cdn.jsdelivr.net/npm/media-cache/dist/media-cache.global.min.js"></script>
<script>
  const cache = MediaCache.createMediaCache({
    storage: new MediaCache.IndexedDBStorageAdapter({ dbName: "my-cache" }),
  })
  cache.get("https://cdn.example.com/hero.jpg").then(console.log)
</script>
```

---

## Documentation

- [Vanilla JS Examples](docs/vanilla-js.md)
- [Networking Configuration](docs/networking.md)
- [Third-Party Player Integration](docs/third-party-players.md)

## License

MIT
