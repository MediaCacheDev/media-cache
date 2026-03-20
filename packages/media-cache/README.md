# media-cache

Streaming media cache for the web and Node.js — images, video, audio, any file. Cache-while-playing, range requests, resumable downloads, and framework bindings for React, Vue, Svelte, Preact, and Angular.

## Features

- **Cache-while-playing** — stream video from network to cache and player simultaneously via MSE
- **Five strategies** — cache-first, network-first, stale-while-revalidate, cache-only, network-only
- **Range requests** — sparse byte-range caching for large files
- **Resumable downloads** — interrupted downloads resume from where they left off
- **Mid-file seek** — jump to any point without downloading from the beginning
- **HLS & DASH** — manifest-aware caching with segment prefetch and quality tracking
- **Signed URL support** — stable cache keys for expiring/rotating URLs (S3, CloudFront, GCS, Azure, Cloudflare)
- **Third-party player integration** — adapter interface for hls.js, dash.js, Video.js, Shaka, or any custom player
- **Pluggable storage** — IndexedDB, Cache API, filesystem (Node.js), or bring your own
- **Pluggable networking** — works with fetch, axios, ky, apisauce, or any HTTP library
- **Observable state** — built-in store with Redux, Zustand, MobX adapters
- **Framework bindings** — React, Vue 3, Svelte, Preact, Angular (tree-shakeable sub-path imports)
- **Plugin architecture** — lifecycle hooks for download, cache write, eviction
- **Global build** — CDN-ready IIFE bundle for `<script>` tag usage

## Install

```bash
npm install media-cache
```

## Quick Start (Vanilla JS)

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

## Quick Start (React)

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

## Quick Start (Vue 3)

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

## Quick Start (Svelte)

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

## Video Streaming (Cache While Playing)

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
video.play() // plays while downloading
```

## Signed URLs

Stable cache keys for expiring URLs — the URL changes, the cache endures:

```javascript
const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter(),
  resolveSignedUrl: async (key) => {
    const res = await fetch(`/api/sign?key=${key}`)
    const { url, expiresAt } = await res.json()
    return { url, expiresAt }
  },
})

// First call: resolver fires, URL signed, resource fetched and cached
await cache.get("videos/hero.mp4")

// Second call: served from cache — no resolver, no network, no signing
await cache.get("videos/hero.mp4")
```

Supports automatic expiry detection for AWS S3, Google Cloud Storage, Azure Blob SAS tokens, and Cloudflare signed URLs.

## HLS & DASH

```javascript
import { createHlsSession } from "media-cache/hls"
import { createDashSession } from "media-cache/dash"

// HLS — caches manifest + segments, prefetches ahead of playback
const hlsSession = createHlsSession("https://cdn.example.com/live/master.m3u8", {
  storage: new IndexedDBStorageAdapter(),
  prefetchSegments: 3,
})

// DASH — same pattern, MPD-aware
const dashSession = createDashSession("https://cdn.example.com/vod/manifest.mpd", {
  storage: new IndexedDBStorageAdapter(),
  prefetchSegments: 3,
})
```

## Custom Networking (axios)

```javascript
import axios from "axios"

const api = axios.create({
  baseURL: "https://cdn.example.com",
  headers: { Authorization: "Bearer my-token" },
})

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter(),
  request: async (url, init) => {
    const res = await api.get(url, {
      headers: init?.headers,
      signal: init?.signal,
      responseType: "arraybuffer",
    })
    return new Response(res.data, {
      status: res.status,
      headers: new Headers(res.headers),
    })
  },
})
```

For more networking examples (apisauce, ky, dynamic auth), see [`docs/networking.md`](docs/networking.md).

## Sub-Path Imports

Every import path is tree-shakeable — only the code you import ends up in your bundle:

```javascript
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

## CDN / Script Tag

```html
<script src="https://cdn.jsdelivr.net/npm/media-cache/dist/media-cache.global.min.js"></script>
<script>
  const cache = MediaCache.createMediaCache({
    storage: new MediaCache.IndexedDBStorageAdapter({ dbName: "my-cache" }),
  })
  cache.get("https://cdn.example.com/hero.jpg").then(console.log)
</script>
```

## API Overview

### `createMediaCache(config)`

Creates a cache instance. Key config options:

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `storage` | `StorageAdapter` | *required* | Storage backend (IndexedDB, Cache API, filesystem) |
| `request` | `Fetcher` | `globalThis.fetch` | Custom HTTP function |
| `headers` | `Record<string, string>` | `{}` | Default headers for all requests |
| `defaultStrategy` | `CacheStrategy` | `"cache-first"` | Default cache strategy |
| `defaultTtl` | `number` | none | Default TTL in milliseconds |
| `maxCacheSize` | `number` | none | Max cache size in bytes |
| `concurrency` | `ConcurrencyConfig` | `{ maxConcurrent: 6 }` | Concurrent download limits |
| `retry` | `RetryConfig` | disabled | Retry configuration (opt-in, exponential backoff) |
| `plugins` | `MediaCachePlugin[]` | `[]` | Lifecycle plugins |
| `debug` | `boolean` | `false` | Enable debug logging |
| `resolveSignedUrl` | `SignedUrlResolver` | none | Global signed URL resolver |

### `cache.get(url, options?)`

Returns a `DownloadHandle` (extends `Promise<CacheResult>`) with `.cancel()` and `.setPriority()`.

### `cache.prefetch(urls, options?)`

Pre-downloads resources in the background.

### `cache.on(eventType, listener)`

Subscribe to cache events. Returns an unsubscribe function. Event types: `downloadStarted`, `downloadProgress`, `downloadCompleted`, `downloadFailed`, `downloadCancelled`, `cacheHit`, `cacheMiss`, `cacheStored`, `cacheEvicted`, `cacheExpired`, `cacheInvalidated`, `cacheCleared`, `error`.

### `cache.stats()`, `cache.list()`, `cache.has(url)`

Inspect cache contents (async).

### `cache.getMetrics()`, `cache.getQueueState()`

Synchronous metrics and queue snapshots.

### `cache.invalidate(url)`, `cache.delete(key)`, `cache.clear()`

Cache management operations.

### `createVideoSession(url, options)`

Creates a `VideoSession` for cache-while-playing. Returns an object with:
- `attachTo(videoElement)` — binds MSE pipeline to a `<video>` element
- `startCaching()` / `stopCaching()` — control background downloading
- `onSeek()` / `onPlay()` / `onPause()` — wire to video element events
- `on(event, listener)` — subscribe to `cacheProgress`, `feedProgress`, `complete`, `error`
- `destroy()` — tear down MSE, abort downloads, release resources

### `createHlsSession(url, options)` / `createDashSession(url, options)`

Manifest-aware caching sessions. Parse HLS playlists or DASH MPDs, cache segments, and prefetch ahead of playback position.

## Documentation

- [Vanilla JS Examples](docs/vanilla-js.md)
- [Networking Configuration](docs/networking.md)
- [Third-Party Player Integration](docs/third-party-players.md)

## License

MIT
