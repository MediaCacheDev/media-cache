# MediaCache

**Cross-platform streaming media cache for JavaScript, React, and React Native.**

One cache engine to serve them all. Streaming-first. Platform-agnostic. Written in TypeScript.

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
- [Player Adapters (React Native)](#player-adapters-react-native)
- [React Integration](#react-integration)
- [React Native Integration](#react-native-integration)
- [State Management](#state-management)
- [Event System](#event-system)
- [Cache Buffer Visualisation](#cache-buffer-visualisation)
- [Plugin System](#plugin-system)
- [Metrics & Observability](#metrics--observability)
- [Testing Utilities](#testing-utilities)
- [API Reference](#api-reference)
- [Architecture](#architecture)
- [Packages](#packages)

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
# Core engine (required)
npm install media-cache-core

# Platform storage adapters (pick one or more)
npm install media-cache-web          # Browser (IndexedDB)
npm install media-cache-node         # Node.js (filesystem)
npm install media-cache-react-native # React Native (RNFS / Expo)

# Framework bindings (optional)
npm install media-cache-react        # React hooks & components
```

All packages are published as ESM and CJS with full TypeScript declarations.

---

## Quick Start

### 1. Cache an Image

The simplest possible usage — fetch a file, get a local URI, serve it forever after.

```typescript
import { createMediaCache } from "media-cache-core";
import { IndexedDBStorageAdapter } from "media-cache-web";

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter(),
});

const result = await cache.get("https://cdn.example.com/hero.jpg");
console.log(result.uri);       // blob:... or local path
console.log(result.fromCache); // false on first request, true thereafter
```

### 2. Cache-First with TTL

Trust the cache for 24 hours. Don't ask the server.

```typescript
const result = await cache.get("https://cdn.example.com/hero.jpg", {
  strategy: "cache-first",
  ttl: 86400, // seconds
});
```

### 3. Network-First with Fallback

Always check for fresh content, but fall back to cache if offline.

```typescript
const result = await cache.get("https://api.example.com/feed.json", {
  strategy: "network-first",
});
```

### 4. Stale-While-Revalidate

Serve the cached version immediately, refresh in the background.

```typescript
const result = await cache.get("https://cdn.example.com/profile.jpg", {
  strategy: "stale-while-revalidate",
  ttl: 3600,
});
```

### 5. Priority Downloads

Control download order across your entire app.

```typescript
// Hero content loads first
cache.get(heroVideoUrl, { priority: "high" });

// Thumbnails load at normal priority
thumbnails.forEach(url => cache.get(url, { priority: "normal" }));

// Analytics assets load last
cache.get(analyticsPayload, { priority: "background" });
```

### 6. Tags and Group Invalidation

```typescript
// Tag assets when caching
await cache.get(url, {
  tags: ["campaign-summer", "hero-images"],
});

// Later, invalidate everything from the summer campaign
await cache.invalidateByTag("campaign-summer");
```

### 7. Download Progress

```typescript
const handle = cache.get(largeVideoUrl, {
  onProgress: ({ bytesReceived, totalBytes, percent }) => {
    console.log(`${(percent * 100).toFixed(0)}%`);
  },
});

// Cancel if needed
handle.cancel();

// Re-prioritise
handle.setPriority("high");

const result = await handle;
```

---

## Platform Storage Adapters

MediaCache is storage-agnostic. You bring the vessel; the cache brings the intelligence.

### Browser — IndexedDB

```typescript
import { IndexedDBStorageAdapter } from "media-cache-web";

const storage = new IndexedDBStorageAdapter({
  dbName: "media-cache",    // default
  storeName: "files",       // default
});
```

### Node.js — Filesystem

```typescript
import { FilesystemStorageAdapter } from "media-cache-node";

const storage = new FilesystemStorageAdapter({
  directory: "/tmp/media-cache",
});
```

### React Native — RNFS

```typescript
import { RNFSStorageAdapter } from "media-cache-react-native";

const storage = new RNFSStorageAdapter({
  rnfs: RNFS,               // pass your react-native-fs instance
  location: "cache",        // "cache" | "document" | "external"
  subDirectory: "media",
});
```

### React Native — Expo File System

```typescript
import { ExpoStorageAdapter } from "media-cache-react-native";

const storage = new ExpoStorageAdapter({
  expoFs: FileSystem,       // pass expo-file-system
  directory: "media-cache",
});
```

### In-Memory (Testing)

```typescript
import { MemoryStorageAdapter } from "media-cache-core";

const storage = new MemoryStorageAdapter();
```

### Custom Storage

Implement the `StorageAdapter` interface to back the cache with anything — SQLite, Redis, S3, or your own invention:

```typescript
import type { StorageAdapter } from "media-cache-core";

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
| `network-first`          | Always fetch, fall back to cache on failure. Best for frequently changing content.   |
| `stale-while-revalidate` | Serve cache immediately, refresh in background. Best balance of speed and freshness. |
| `cache-only`             | Never fetch. Fails if not cached. For offline-only scenarios.                        |
| `network-only`           | Never cache. Always fetch. For one-time or sensitive requests.                       |


Set the default strategy globally or override per-request:

```typescript
const cache = createMediaCache({
  storage,
  defaultStrategy: "cache-first",
});

// Override for this specific request
await cache.get(url, { strategy: "network-first" });
```

---

## Configuration

```typescript
import { createMediaCache } from "media-cache-core";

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
  defaultStrategy: "cache-first",   // default strategy for all requests
  defaultTtl: 86400,                // default TTL in seconds
  ignoreServerHeaders: false,       // ignore Cache-Control, ETag, etc.

  // Eviction
  maxCacheSize: 500 * 1024 * 1024,  // 500MB cache budget
  cleanupInterval: 3600,            // run cleanup every hour (seconds)

  // Concurrency
  concurrency: {
    maxConcurrent: 6,               // max parallel downloads
  },

  // Retry
  retry: {
    maxRetries: 3,
    backoff: "exponential",         // "fixed" | "linear" | "exponential"
    backoffDelay: 1000,             // base delay in ms
  },

  // Signed URLs
  resolveSignedUrl: async (url) => {
    const res = await fetch(`/api/sign?url=${encodeURIComponent(url)}`);
    const { signedUrl } = await res.json();
    return signedUrl;
  },

  // Integrity
  verifyIntegrity: false,           // SHA-256 verification

  // Plugins
  plugins: [myPlugin],

  // Debug
  debug: true,                      // enable console logging
});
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
  naming: "uuid",                    // "original" | "uuid" | "custom"
  filename: "hero.jpg",
  ignoreServerHeaders: true,
  integrity: "sha256-abc123...",
  onProgress: (event) => { /* ... */ },
  signal: abortController.signal,
  resolveSignedUrl: async (url) => fetchFreshSignedUrl(url),
});
```

---

## Eviction & Expiry

Three eviction policies work together to govern the cache:

### TTL (Time-to-Live)

Each entry has an expiration time. Expired entries are removed on access (lazy) and during periodic cleanup (eager).

```typescript
await cache.get(url, { ttl: 3600 }); // expires in 1 hour
```

### Size Limit

When the cache exceeds `maxCacheSize`, the least recently used entries are evicted until the cache fits within budget.

```typescript
const cache = createMediaCache({
  storage,
  maxCacheSize: 500 * 1024 * 1024, // 500MB
});
```

### LRU (Least Recently Used)

When size-based eviction triggers, entries are ranked by last access time. The least recently accessed are evicted first.

### Execution Order

1. **TTL first** — remove all expired entries
2. **Size limit** — if still over budget, evict LRU entries until within limit
3. **Lazy TTL** — on every cache access, expired entries are caught and removed

### Background Cleanup

```typescript
const cache = createMediaCache({
  storage,
  maxCacheSize: 500 * 1024 * 1024,
  cleanupInterval: 3600, // run cleanup every hour
});
```

---

## Cache Invalidation

### By Key

```typescript
await cache.invalidate("https://cdn.example.com/hero.jpg");
```

### By Pattern

```typescript
await cache.invalidateByPattern("https://cdn.example.com/products/*");
await cache.invalidateByPattern(/\/products\/\d+\.jpg$/);
```

### By Tag

```typescript
await cache.invalidateByTag("campaign-summer");
```

### Soft vs Hard

```typescript
// Soft: mark as stale, revalidate on next access
await cache.invalidate(url, { mode: "soft" });

// Hard: delete immediately
await cache.invalidate(url, { mode: "hard" });
```

---

## Signed URL Handling

Signed URLs carry their own expiration, independent of cache TTL. When a signed URL expires, the cached content may still be fresh, but the URL to refresh it has died.

MediaCache handles this automatically:

```typescript
const cache = createMediaCache({
  storage,
  resolveSignedUrl: async (originalUrl) => {
    const response = await fetch(`/api/sign?url=${encodeURIComponent(originalUrl)}`);
    const { signedUrl } = await response.json();
    return signedUrl;
  },
});

// The cache key is derived from the original URL (stable).
// The fetch URL is the signed URL (ephemeral).
await cache.get("https://cdn.example.com/private/video.mp4");
```

### Automatic Re-Resolution on 403

If a download receives a `403 Forbidden` response (indicating an expired signature), MediaCache automatically:

1. Calls `resolveSignedUrl` again to obtain a fresh URL
2. Retries the download with the new signature
3. Respects the retry configuration for backoff timing

This prevents blind retries of dead links.

---

## Prefetching

Pre-download assets before they're needed:

```typescript
// Single URL
await cache.prefetch("https://cdn.example.com/next-page-hero.jpg");

// Multiple URLs (parallel, low priority by default)
await cache.prefetch([
  "https://cdn.example.com/video-1.mp4",
  "https://cdn.example.com/video-2.mp4",
  "https://cdn.example.com/video-3.mp4",
]);

// With custom priority
await cache.prefetch(urls, { priority: "normal" });
```

---

## Concurrent Deduplication

When multiple components request the same URL simultaneously, only one network request is made. All requesters receive the same result.

```typescript
// These three calls produce ONE network request
const [a, b, c] = await Promise.all([
  cache.get("https://cdn.example.com/shared.mp4"),
  cache.get("https://cdn.example.com/shared.mp4"),
  cache.get("https://cdn.example.com/shared.mp4"),
]);
```

The download queue manages concurrency with configurable limits:

```typescript
const cache = createMediaCache({
  storage,
  concurrency: { maxConcurrent: 6 },
});
```

---

## Video Streaming & Range Caching

MediaCache caches video at the byte-range level, enabling streaming playback before the full file is downloaded.

### Range-Aware Fetching

```typescript
import { RangeMap, RangeStore, fetchRange, probeRangeSupport } from "media-cache-core";

// Check if server supports range requests
const supportsRanges = await probeRangeSupport("https://cdn.example.com/video.mp4");

// Fetch specific byte ranges
const result = await fetchRange("https://cdn.example.com/video.mp4", fetch, 0, 524287);
// result.data: ArrayBuffer, result.totalSize: number
```

### RangeMap — Sparse Byte Tracking

`RangeMap` tracks which byte ranges have been cached, maintaining sorted, non-overlapping intervals:

```typescript
const map = new RangeMap();
map.add(0, 500);
map.add(1000, 1500);
map.has(0, 500);     // true
map.has(500, 1000);  // false (gap)
map.missing(0, 2000); // [{ start: 500, end: 1000 }, { start: 1500, end: 2000 }]
```

### MP4 Moov Atom Detection

The parser detects `moov` atom position for fast-start optimisation:

```typescript
import { scanTopLevelBoxes, isFastStart, parseMoov } from "media-cache-core/video";

const boxes = scanTopLevelBoxes(buffer);
const fastStart = isFastStart(boxes); // true if moov comes before mdat

const trackInfo = parseMoov(moovBuffer);
// trackInfo.timescale, trackInfo.duration, trackInfo.keyframes
```

### Streaming Sessions

The streaming session orchestrates range probing, moov parsing, and keyframe-aligned fetching:

```typescript
import { createStreamingAdapter } from "media-cache-core/video";

const adapter = createStreamingAdapter({
  cache,
  url: "https://cdn.example.com/video.mp4",
  prefetchBytes: 2 * 1024 * 1024, // prefetch 2MB ahead
});

await adapter.start();

// Player events drive cache behaviour
adapter.onSeek(30.5); // seeks to 30.5 seconds, fetches nearest keyframe range
adapter.onPause();    // pauses prefetching
adapter.onPlay();     // resumes prefetching
```

---

## HLS & DASH Adaptive Streaming

Tree-shakeable sub-path imports — only bundled if you use them.

### HLS

```typescript
import { parseHlsManifest, createHlsSession } from "media-cache-core/hls";

const playlist = parseHlsManifest(m3u8Text, baseUrl);
// playlist.type: "master" | "media"
// playlist.variants, playlist.segments, playlist.streamType

const session = createHlsSession(cache, masterUrl);
await session.start();
const segmentUri = await session.getSegment(0);
```

### DASH

```typescript
import { parseDashMpd, createDashSession } from "media-cache-core/dash";

const mpd = parseDashMpd(mpdXml);
// mpd.periods, mpd.periods[0].adaptationSets, representations, segments

const session = createDashSession(cache, mpdUrl);
await session.start();
const segmentUri = await session.getSegment("video", 0);
```

---

## Player Adapters (React Native)

Player adapters bridge video players to the cache. The adapter pattern works with any player.

```typescript
import { createRNVideoAdapter, createExpoVideoAdapter } from "media-cache-react-native/adapters";

// For react-native-video
const adapter = createRNVideoAdapter({
  cache,
  url: "https://cdn.example.com/video.mp4",
  streaming: true, // enable byte-range streaming
});

// For expo-video
const adapter = createExpoVideoAdapter({
  cache,
  url: "https://cdn.example.com/video.mp4",
});

await adapter.start();
const uri = adapter.getUri();   // local path for the player
adapter.getBufferedPercent();    // 0.0 - 1.0
```

### Streaming Mode

When `streaming: true`, the adapter uses the core `StreamingPlayerAdapter` which:

- Probes for range request support
- Fetches and parses the moov atom first (fast-start detection)
- Downloads keyframe-aligned byte ranges
- Emits real-time buffer progress events
- Supports seek, play, and pause commands

---

## React Integration

### Provider Setup

```tsx
import { CacheProvider } from "media-cache-react";
import { createMediaCache } from "media-cache-core";
import { IndexedDBStorageAdapter } from "media-cache-web";

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter(),
});

function App() {
  return (
    <CacheProvider cache={cache}>
      <MyApp />
    </CacheProvider>
  );
}
```

### Hooks

#### `useCachedMedia`

```tsx
import { useCachedMedia } from "media-cache-react";

function Avatar({ url }) {
  const { uri, status, error } = useCachedMedia(url);

  if (status === "loading") return <Spinner />;
  if (status === "error") return <ErrorIcon />;
  return <img src={uri} />;
}
```

#### `useCachedUri`

Returns only the URI string, or null while loading:

```tsx
import { useCachedUri } from "media-cache-react";

function BackgroundImage({ url }) {
  const uri = useCachedUri(url);
  return <div style={{ backgroundImage: `url(${uri})` }} />;
}
```

#### `useCachedVideo`

```tsx
import { useCachedVideo } from "media-cache-react";

function VideoPlayer({ url }) {
  const { uri, loading, bufferedPercent } = useCachedVideo(url);

  if (loading) return <Spinner />;
  return <video src={uri} controls />;
}
```

### Drop-in Components

```tsx
import { CachedImage, CachedVideo, CacheBufferBar } from "media-cache-react";

// Image with automatic caching
<CachedImage src="https://cdn.example.com/photo.jpg" alt="Photo" />

// Video with automatic caching
<CachedVideo src="https://cdn.example.com/video.mp4" controls />
```

### SSR Safety

All hooks and components gracefully no-op during server-side rendering. No conditional imports needed.

---

## React Native Integration

### Storage Setup

```typescript
import { createMediaCache } from "media-cache-core";
import { RNFSStorageAdapter } from "media-cache-react-native";
import RNFS from "react-native-fs";

const cache = createMediaCache({
  storage: new RNFSStorageAdapter({
    rnfs: RNFS,
    location: "cache",
  }),
  maxCacheSize: 500 * 1024 * 1024,
});
```

### Hooks

#### `useCachedVideo` (React Native)

```tsx
import { useCachedVideo } from "media-cache-react-native";
import Video from "react-native-video";

function VideoPlayer({ url }) {
  const {
    streamUri,
    loading,
    bufferedPercent,
    bufferedTimeline,
    isStreamReady,
    isComplete,
    error,
  } = useCachedVideo(cache, url, { streaming: true });

  if (loading) return <ActivityIndicator />;
  return <Video source={{ uri: streamUri }} />;
}
```

#### `usePlayerAdapter`

```tsx
import { usePlayerAdapter } from "media-cache-react-native";

const adapter = usePlayerAdapter(cache, url, { streaming: true });
```

### Memory Pressure Handling

Respond to OS memory warnings by evicting cache entries:

```typescript
import { createMemoryPressureHandler } from "media-cache-react-native";

const handler = createMemoryPressureHandler(cache, {
  onWarning: () => { /* trim 25% */ },
  onCritical: () => { /* clear non-essential */ },
});

// Start listening to AppState memory events
handler.start();

// Clean up
handler.stop();
```

---

## State Management

The state layer is pluggable, optional, and framework-agnostic. If no state manager is bound, the cache functions in silence with zero overhead.

### Core Store (Vanilla JS)

```typescript
import { createCacheStore } from "media-cache-core";

const store = createCacheStore(cache);

// Subscribe to all state changes
const unsubscribe = store.subscribe(() => {
  const state = store.getSnapshot();
  console.log("Hit rate:", state.metrics.hitRate);
  console.log("Active downloads:", state.activeCount);
  console.log("Downloads:", state.downloads);
});

// Track a single download
const download = store.getDownload("my-cache-key");

// Clean up
store.destroy();
```

### React / React Native Hooks

Powered by `useSyncExternalStore` — concurrent-mode safe, no tearing.

```tsx
import { useCacheState, useCacheDownload } from "media-cache-react";
// or: import { useCacheState, useCacheDownload } from "media-cache-react-native";

function CacheStatus({ store }) {
  const state = useCacheState(store);
  return <div>Hit rate: {(state.metrics.hitRate * 100).toFixed(0)}%</div>;
}

function DownloadIndicator({ store, cacheKey }) {
  const dl = useCacheDownload(store, cacheKey);
  if (!dl) return null;
  return <progress value={dl.percent ?? 0} max={1} />;
}
```

### Redux

```typescript
import { createReduxBinding } from "media-cache-core";

const binding = createReduxBinding(store);
const unsubscribe = binding.syncToRedux(reduxStore.dispatch);
// dispatches { type: "CACHE_STATE_CHANGED", payload: CacheSnapshot }
```

### Zustand

```typescript
import { createZustandSlice } from "media-cache-core";

const useAppStore = create((set) => ({
  ...createZustandSlice(cacheStore)(set),
  // ...other slices
}));

// Access in components
const cacheState = useAppStore((s) => s.cacheState);
```

### MobX

```typescript
import { createMobxBinding } from "media-cache-core";

class AppStore {
  cacheState = cacheStore.getSnapshot();
  constructor() { makeAutoObservable(this); }
}

const appStore = new AppStore();
const binding = createMobxBinding(cacheStore);
const unsubscribe = binding.syncToObservable(appStore, runInAction);
```

All adapters have **zero runtime dependency** on their respective libraries. They accept your dispatch/set/runInAction functions. The library pledges allegiance to no throne.

---

## Event System

MediaCache emits 14 lifecycle events through a three-tier architecture:

### Tier 1 — Cache Events

Low-level events from the cache engine itself.

```typescript
cache.on("cacheHit", (event) => {
  console.log(`Hit: ${event.key} (${event.size} bytes, ${event.latencyMs}ms)`);
});

cache.on("downloadProgress", (event) => {
  console.log(`${event.key}: ${event.percent * 100}%`);
});

cache.on("cacheEvicted", (event) => {
  console.log(`Evicted: ${event.key} (reason: ${event.reason}, freed: ${event.freedBytes})`);
});
```

All event types:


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


### Tier 2 — Adapter Events

Streaming adapter events communicate between the cache and video players:

```typescript
import { AdapterEventEmitter } from "media-cache-core/video";

const emitter = new AdapterEventEmitter();

emitter.on("bufferProgress", (event) => {
  // event.bufferedRanges, event.bufferedTimeline, event.totalBytes
});

emitter.on("seekReady", (event) => {
  // player can seek to event.timeMs
});

emitter.on("streamReady", (event) => {
  // event.uri is ready for playback
});
```

### Tier 3 — State Store Events

Application-level state changes via the `CacheStore` (see [State Management](#state-management)).

No `Proxy` objects are used anywhere. Plain objects, `Map`-based subscriptions, function closures.

---

## Cache Buffer Visualisation

Expose which bytes are cached and which remain unfetched, mapped to video timeline positions.

### Core API

```typescript
import { mapBytesToTimeline, computeBufferedDurationPercent } from "media-cache-core/video";

const timeline = mapBytesToTimeline(byteRanges, trackInfo);
// [{ startTime: 0, endTime: 15.5 }, { startTime: 30, endTime: 45.2 }]

const percent = computeBufferedDurationPercent(timeline, totalDurationMs);
// 0.68
```

### React Component

```tsx
import { CacheBufferBar } from "media-cache-react";

<CacheBufferBar
  bufferedTimeline={timeline}
  durationMs={120000}
  currentTimeMs={45000}
  height={4}
  color="#4CAF50"
  backgroundColor="#333"
/>
```

The `bufferProgress` adapter event automatically includes `bufferedTimeline` data, which the `useCachedVideo` hook exposes directly.

---

## Plugin System

Extend the cache with lifecycle hooks:

```typescript
import type { MediaCachePlugin } from "media-cache-core";

const analyticsPlugin: MediaCachePlugin = {
  name: "analytics",

  downloadWillStart: async (url, key, options) => {
    trackEvent("download_start", { url });
    return options; // return modified options or original
  },

  downloadDidComplete: async (url, key, options, metadata) => {
    trackEvent("download_complete", { url, size: metadata.size });
  },

  downloadDidFail: async (url, key, options, error) => {
    trackEvent("download_error", { url, error: error.message });
  },

  cacheKeyWillResolve: async (url, key) => {
    return key; // transform cache key
  },

  cacheWillWrite: async (url, key, data) => {
    return data; // transform data before writing
  },

  cacheWillEvict: async (key, metadata) => {
    return true; // return false to prevent eviction
  },

  handlerDidError: async (url, key, options, error) => {
    return fallbackResult; // return fallback CacheResult or null
  },
};

const cache = createMediaCache({
  storage,
  plugins: [analyticsPlugin],
});
```

---

## Metrics & Observability

Built-in metrics tracking with no external dependencies:

```typescript
const metrics = cache.getMetrics();
```

```typescript
interface CacheMetrics {
  totalRequests: number;
  cacheHits: number;
  cacheMisses: number;
  hitRate: number;                   // 0.0 - 1.0
  totalBytesDownloaded: number;
  totalBytesServedFromCache: number;
  bandwidthSaved: number;
  bandwidthSavedPercent: number;
  avgCacheLatencyMs: number;
  avgNetworkLatencyMs: number;
  totalErrors: number;
  totalRetries: number;
  failedDownloads: number;
  activeDownloads: number;
  queuedDownloads: number;
  completedDownloads: number;
}
```

### Queue State

```typescript
const queue = cache.getQueueState();
// { active: 3, queued: 12, byPriority: { high: 2, normal: 8, low: 2, background: 0 } }
```

### Cache Stats

```typescript
const stats = await cache.stats();
// { totalFiles: 142, totalSize: 478_000_000, maxSize: 500_000_000 }
```

### Debug Logging

```typescript
const cache = createMediaCache({
  storage,
  debug: true, // enables console output
});

// Console output:
// [MediaCache] HIT hero.jpg (1.2ms, 45KB)
// [MediaCache] MISS video.mp4
// [MediaCache] DONE video.mp4 (2.3MB)
// [MediaCache] EVICT old-banner.jpg (lru, freed 120KB)
// [MediaCache] RETRY api-asset.png (attempt 2/3)
```

---

## Testing Utilities

First-class testing support via `media-cache-core/testing`:

```typescript
import { createTestCache, createMockNetwork } from "media-cache-core/testing";

// In-memory cache with metrics tracking
const cache = createTestCache();

// Seed with pre-cached data
cache.seed("https://cdn.example.com/hero.jpg", {
  data: new ArrayBuffer(1024),
  contentType: "image/jpeg",
});

// Assertions
await cache.get("https://cdn.example.com/hero.jpg");
expect(cache.getHitCount()).toBe(1);
expect(cache.getDownloadCount()).toBe(0);
```

### Mock Network

```typescript
const network = createMockNetwork();

network.onGet("https://cdn.example.com/video.mp4").respond({
  status: 200,
  headers: { "Content-Length": "1000000" },
  body: new ArrayBuffer(1_000_000),
});

network.onGet("https://cdn.example.com/broken.mp4").fail(new Error("Network error"));

const cache = createMediaCache({
  storage: new MemoryStorageAdapter(),
  request: network.fetch,
});
```

### React Test Wrapper

```tsx
import { CacheProvider } from "media-cache-react/testing";
import { createTestCache } from "media-cache-core/testing";
import { renderHook } from "@testing-library/react";
import { useCachedMedia } from "media-cache-react";

const cache = createTestCache();
cache.seed("https://cdn.example.com/hero.jpg", { /* ... */ });

const { result } = renderHook(
  () => useCachedMedia("https://cdn.example.com/hero.jpg"),
  {
    wrapper: ({ children }) => (
      <CacheProvider cache={cache}>{children}</CacheProvider>
    ),
  }
);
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


### `createCacheStore(cache)`

Creates an observable state store. Returns the `CacheStore` interface:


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
├──────────┬──────────┬───────────────┬───────────────────────┤
│  React   │  React   │   Vanilla JS  │      Node.js          │
│  Hooks   │  Native  │               │                       │
│          │  Hooks   │               │                       │
├──────────┴──────────┴───────────────┴───────────────────────┤
│                    media-cache-core                           │
│  ┌──────────┐ ┌──────────┐ ┌────────┐ ┌──────────────────┐ │
│  │Strategies│ │  Queue   │ │Eviction│ │  Event Emitter   │ │
│  └──────────┘ └──────────┘ └────────┘ └──────────────────┘ │
│  ┌──────────┐ ┌──────────┐ ┌────────┐ ┌──────────────────┐ │
│  │  Retry   │ │ Plugins  │ │Metadata│ │  State Store     │ │
│  └──────────┘ └──────────┘ └────────┘ └──────────────────┘ │
│  ┌──────────────────────────────────────────────────────┐   │
│  │  Streaming Engine (RangeMap, MP4 Parser, Sessions)   │   │
│  └──────────────────────────────────────────────────────┘   │
│  ┌─────────┐  ┌──────────┐  ┌───────────┐                  │
│  │  HLS    │  │  DASH    │  │  Video    │  ← tree-shakeable│
│  └─────────┘  └──────────┘  └───────────┘                  │
├─────────────────────────────────────────────────────────────┤
│                   StorageAdapter Interface                    │
├──────────┬──────────┬───────────────┬───────────────────────┤
│ IndexedDB│   RNFS   │   Expo FS     │    Node FS            │
│  (web)   │  (RN)    │    (RN)       │                       │
└──────────┴──────────┴───────────────┴───────────────────────┘
```

---

## Packages


| Package                    | Description                        | Size         |
| -------------------------- | ---------------------------------- | ------------ |
| `media-cache-core`         | Platform-agnostic cache engine     | ~8KB gzipped |
| `media-cache-web`          | IndexedDB storage adapter          | ~2KB gzipped |
| `media-cache-node`         | Node.js filesystem storage         | ~2KB gzipped |
| `media-cache-react`        | React hooks, components, context   | ~3KB gzipped |
| `media-cache-react-native` | RN storage, player adapters, hooks | ~5KB gzipped |


### Sub-path Imports (Core)

Tree-shakeable modules — only bundled if imported:

```typescript
import { ... } from "media-cache-core";          // main API
import { ... } from "media-cache-core/testing";   // test utilities
import { ... } from "media-cache-core/video";     // MP4 parser, streaming
import { ... } from "media-cache-core/hls";       // HLS manifest parsing
import { ... } from "media-cache-core/dash";      // DASH MPD parsing
```

---

## License

MIT