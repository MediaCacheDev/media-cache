# Vanilla JS — Zero-Framework Usage

MediaCache works without React, Vue, Angular, or any framework. These examples use plain JavaScript with `.then()` chains for maximum compatibility — no `async/await`, no JSX, no build tools required.

> All examples assume the ES module build (`import`). For `<script>` tag usage without a bundler, see the [Global/IIFE Build](#using-the-global-build) section at the bottom.

---

## Key vs URL

`cache.get()` resolves by **cache key**, not URL. There are two cases:

**URL-only (most common)** — the URL doubles as the cache key:

```javascript
// First call: fetches from the URL, stores under key "https://cdn.example.com/hero.jpg"
cache.get("https://cdn.example.com/hero.jpg")

// Subsequent calls: looks up by key → cache hit, no network
cache.get("https://cdn.example.com/hero.jpg")
```

**Explicit key** — when you provide a `cacheKey`, all subsequent lookups use that key:

```javascript
// First call: fetches from the URL, stores under key "hero"
cache.get("https://cdn.example.com/hero.jpg", { cacheKey: "hero" })

// Subsequent calls: use the key — the URL doesn't matter for lookup
cache.get("hero") // cache hit
```

Once a key exists in the cache, `cache.get(key)` returns the cached data without touching the network. The URL is only used for the initial fetch (or re-fetch on expiry/invalidation).

---

## What `cache.get()` Returns

`cache.get()` returns a `DownloadHandle` — a `Promise` that resolves to a `CacheResult`, with extra methods for control:

```javascript
const handle = cache.get("https://cdn.example.com/hero.jpg")

// DownloadHandle extends Promise<CacheResult>
handle.then(result => {
  console.log(result.uri)        // cache key string (e.g. "https://cdn.example.com/hero.jpg")
  console.log(result.status)     // "cached" | "downloaded" | "revalidated" | "passthrough"
  console.log(result.fromCache)  // true if served from cache, false if fetched
  console.log(result.metadata)   // full CacheEntryMetadata object
})

// Control methods available immediately (before resolution)
handle.cancel()                  // abort the download
handle.setPriority("high")       // boost priority in the queue
```

---

## Setup

```javascript
import { createMediaCache } from "media-cache"
import { IndexedDBStorageAdapter } from "media-cache/web"

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter({ dbName: "my-cache" }),
  maxCacheSize: 500 * 1024 * 1024, // 500MB
  defaultStrategy: "cache-first",
  defaultTtl: 86400 * 1000,        // 24 hours in ms
})
```

---

## Basic Usage

```javascript
// Cache an image and display it
cache.get("https://cdn.example.com/hero.jpg").then(result => {
  console.log(result.fromCache ? "From cache" : "Downloaded")
  // result.uri is the cache key; for IndexedDB, read the data separately
  // or use the CacheApiStorageAdapter which works with the Cache API
})

// Cache with options
cache.get("https://cdn.example.com/intro.mp4", {
  priority: "high",
  tags: ["onboarding"],
  ttl: 86400 * 1000,
}).then(result => {
  console.log("Cached:", result.metadata.key, result.metadata.size, "bytes")
})

// Check if something is cached
cache.has("https://cdn.example.com/hero.jpg").then(exists => {
  console.log(exists ? "Cached" : "Not cached")
})

// Inspect cache state
cache.stats().then(stats => {
  console.log(stats.totalFiles + " files, " + stats.totalSize + " bytes")
})

// List all cached entries
cache.list().then(entries => {
  entries.forEach(entry => {
    console.log(entry.key + ": " + entry.size + " bytes, accessed " + entry.lastAccessedAt)
  })
})
```

---

## Prefetch on Page Load

```javascript
const criticalImages = [
  "https://cdn.example.com/logo.png",
  "https://cdn.example.com/hero-bg.jpg",
  "https://cdn.example.com/product-1.jpg",
  "https://cdn.example.com/product-2.jpg",
]

// Fire-and-forget — downloads happen in background at low priority
cache.prefetch(criticalImages, { priority: "low" })

// Later, when the user navigates to a product page:
cache.get("https://cdn.example.com/product-1.jpg").then(result => {
  // Already cached from prefetch → instant, no network request
  console.log("From cache:", result.fromCache) // true
})
```

---

## Download Manager with Progress

Progress is tracked via the cache event system:

```javascript
const downloadBtn = document.getElementById("download")
const progressBar = document.getElementById("progress-bar")
const cancelBtn = document.getElementById("cancel")

let handle = null

downloadBtn.addEventListener("click", function () {
  handle = cache.get("https://cdn.example.com/large-video.mp4", {
    priority: "high",
  })

  handle
    .then(function (result) {
      console.log("Download complete:", result.metadata.size, "bytes")
    })
    .catch(function (err) {
      if (err.name === "AbortError") {
        console.log("Download cancelled by user")
      } else {
        console.error("Download failed:", err)
      }
    })
})

// Listen for progress events across all downloads
cache.on("downloadProgress", function (event) {
  // event.key identifies which download — filter if you only care about one
  if (event.percent != null) {
    progressBar.style.width = event.percent + "%"
    progressBar.textContent = Math.round(event.percent) + "%"
  }
})

cancelBtn.addEventListener("click", function () {
  if (handle) handle.cancel()
})
```

---

## Event Listening

The cache emits events for all lifecycle operations:

```javascript
// Download lifecycle
cache.on("downloadStarted", function (event) {
  console.log("Started:", event.key)
})

cache.on("downloadProgress", function (event) {
  console.log("Progress:", event.key, event.percent + "%")
})

cache.on("downloadCompleted", function (event) {
  console.log("Done:", event.key)
})

cache.on("downloadFailed", function (event) {
  console.log("Failed:", event.key)
})

// Cache hits and misses
cache.on("cacheHit", function (event) {
  console.log("Hit:", event.key, "in", event.latencyMs + "ms")
})

cache.on("cacheMiss", function (event) {
  console.log("Miss:", event.key)
})

// Eviction
cache.on("cacheEvicted", function (event) {
  console.log("Evicted:", event.key, "reason:", event.reason, "freed:", event.freedBytes, "bytes")
})

// Unsubscribe pattern — on() returns an unsubscribe function
var unsub = cache.on("downloadProgress", function (event) {
  console.log(event.percent)
})

// Later:
unsub()
```

---

## Cache Strategies

```javascript
// Cache-first (default): return cached data if available, else fetch
cache.get("https://cdn.example.com/logo.png", {
  strategy: "cache-first",
})

// Network-first: always fetch, fall back to cache if offline
cache.get("https://api.example.com/feed.json", {
  strategy: "network-first",
})

// Stale-while-revalidate: return cached immediately, refresh in background
cache.get("https://cdn.example.com/profile.jpg", {
  strategy: "stale-while-revalidate",
})

// Cache-only: never touch the network (returns null if not cached)
var handle = cache.get("https://cdn.example.com/logo.png", {
  strategy: "cache-only",
})
handle.then(function (result) {
  if (!result) console.log("Not in cache")
})

// Network-only: always fetch, never read or write cache
cache.get("https://cdn.example.com/live-data.json", {
  strategy: "network-only",
})
```

---

## Signed / Expiring URLs

When URLs change (signed/expiring URLs), use an explicit `cacheKey` with a `resolveSignedUrl` function:

```javascript
cache.get({
  cacheKey: "products/hero.jpg",
  resolveSignedUrl: function (key) {
    return fetch("/api/signed-url?key=" + encodeURIComponent(key))
      .then(function (res) { return res.json() })
      .then(function (data) {
        return { url: data.url, expiresAt: data.expiresAt }
      })
  },
}).then(function (result) {
  console.log("Got signed URL resource:", result.uri)
})
```

The `resolveSignedUrl` function is called whenever the library needs a fresh URL — on first fetch, after expiry, or on revalidation. The `expiresAt` field (epoch ms) enables proactive refresh before the URL expires.

---

## Cache Invalidation

```javascript
// Invalidate a single entry (soft — marks stale, next access re-fetches)
cache.invalidate("https://cdn.example.com/hero.jpg")

// Hard invalidation — deletes immediately
cache.invalidate("https://cdn.example.com/hero.jpg", { mode: "hard" })

// Invalidate by pattern
cache.invalidateByPattern("https://cdn.example.com/products/*")

// Invalidate by tag
cache.invalidateByTag("onboarding")

// Delete specific entries
cache.delete("https://cdn.example.com/old-video.mp4")
cache.deleteMany([
  "https://cdn.example.com/a.jpg",
  "https://cdn.example.com/b.jpg",
])

// Clear everything
cache.clear().then(function () {
  console.log("Cache cleared")
})
```

---

## Metrics

```javascript
// Synchronous metrics snapshot
var metrics = cache.getMetrics()
console.log("Hit rate:", (metrics.hitRate * 100).toFixed(1) + "%")
console.log("Total requests:", metrics.totalRequests)
console.log("Cache hits:", metrics.cacheHits)
console.log("Bandwidth saved:", metrics.bandwidthSaved, "bytes")
console.log("Active downloads:", metrics.activeDownloads)
console.log("Queued downloads:", metrics.queuedDownloads)

// Queue state
var queue = cache.getQueueState()
console.log("Active:", queue.active, "Queued:", queue.queued)
console.log("By priority:", JSON.stringify(queue.byPriority))
```

---

## Observable State (Framework-Agnostic)

The `CacheStore` provides a subscribe/snapshot pattern compatible with any UI framework:

```javascript
import { createCacheStore } from "media-cache"

var store = createCacheStore(cache)

// Subscribe to state changes
var unsub = store.subscribe(function () {
  var snapshot = store.getSnapshot()
  console.log("Downloads:", Object.keys(snapshot.downloads).length)
  console.log("Hit rate:", snapshot.metrics.hitRate)
  console.log("Active:", snapshot.activeCount)
})

// Get current state at any time
var current = store.getSnapshot()

// Track a specific download
var dl = store.getDownload("https://cdn.example.com/video.mp4")
if (dl) {
  console.log(dl.status, dl.percent + "%")
}

// Cleanup
unsub()
store.destroy()
```

---

## Video Streaming — Cache While Playing

The high-level `createVideoSession` API handles MSE (MediaSource Extensions) internally:

```javascript
import { createVideoSession } from "media-cache/video"
import { IndexedDBStorageAdapter } from "media-cache/web"

var storage = new IndexedDBStorageAdapter({ dbName: "video-cache" })
var video = document.getElementById("player")

var session = createVideoSession("https://cdn.example.com/movie.mp4", {
  storage: storage,
  mimeType: 'video/mp4; codecs="avc1.640029,mp4a.40.2"',
  chunkSize: 256 * 1024, // 256KB chunks
})

// Attach to a <video> element — MSE setup happens internally
session.attachTo(video).then(function () {
  // Start downloading + feeding to player simultaneously
  session.startCaching()
  video.play()
})

// Listen for cache progress
session.on("cacheProgress", function (event) {
  console.log("Cached:", event.percent.toFixed(1) + "% (" + event.cachedBytes + "/" + event.totalSize + ")")
})

// Handle seek
video.addEventListener("seeking", function () {
  session.onSeek(video.currentTime * 1000) // convert seconds to ms
})

video.addEventListener("play", function () { session.onPlay() })
video.addEventListener("pause", function () { session.onPause() })

// Cleanup on page unload
window.addEventListener("beforeunload", function () {
  session.destroy()
})
```

### Adaptive Prefetch (Fast Start)

```javascript
var session = createVideoSession("https://cdn.example.com/movie.mp4", {
  storage: storage,
  mimeType: 'video/mp4; codecs="avc1.640029,mp4a.40.2"',
  prefetchBytes: 1024 * 1024, // prefetch 1MB before playback
  // prefetchSeconds: 3,      // …or express prefetch as seconds of video
  pauseOnPause: true,             // stop downloading when user pauses
})

session.on("prefetchReady", function (event) {
  console.log("Prefetched " + event.cachedBytes + " bytes — ready to play")
  video.play()
})

session.on("phaseChange", function (event) {
  console.log("Phase:", event.from, "→", event.to)
})

session.attachTo(video).then(function () {
  session.startCaching()
})
```

---

## Using the Global Build

For projects without a bundler, use the IIFE build via `<script>` tag:

```html
<script src="https://cdn.jsdelivr.net/npm/media-cache/dist/media-cache.global.min.js"></script>
<script>
  var cache = MediaCache.createMediaCache({
    storage: new MediaCache.IndexedDBStorageAdapter({ dbName: "my-cache" }),
    maxCacheSize: 500 * 1024 * 1024,
  })

  cache.get("https://cdn.example.com/hero.jpg").then(function (result) {
    console.log("Cached:", result.uri)
  })
</script>
```

Pin to a specific version:

```html
<!-- Exact version -->
<script src="https://cdn.jsdelivr.net/npm/media-cache@1.0.0/dist/media-cache.global.min.js"></script>

<!-- Major version (auto-updates minor/patch) -->
<script src="https://cdn.jsdelivr.net/npm/media-cache@1/dist/media-cache.global.min.js"></script>
```

Also available via unpkg:

```html
<script src="https://unpkg.com/media-cache/dist/media-cache.global.min.js"></script>
```

---

## Cleanup

```javascript
// Destroy the cache instance (stops background tasks, clears timers)
cache.destroy()
```
