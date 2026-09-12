# MediaCache

**Cross-Platform Streaming Media Cache for JavaScript, React, and React Native**

---

## Table of Contents

**Part I — Core Cache Engine**
1. Overview
2. Core Design Principles
3. Cache Storage Options
4. Cache Key Strategy
5. Cache Policy (Client or HTTP Controlled)
6. CDN Header Interaction
7. Automatic Expiry & Cleanup
8. Cache Invalidation Patterns
9. Data Integrity Verification
10. Concurrency & Queue Management

**Part II — Streaming & Media Intelligence**
11. Streaming & Range Caching
12. Codec & Container Format Compatibility
13. HLS / DASH Adaptive Streaming
14. Image Caching Philosophy

**Part III — Player & UI Integration**
15. Video Player Integration — Player Adapter Pattern
16. Tiered Event System
17. Smart Prefetch & Pause-Aware Downloading
18. Cache Buffer Visualisation
19. React Integration & SSR Guard
20. Drop-in Component Wrappers

**Part IV — Observability & State**
21. Cache Auditing
22. Optional State Manager Layer
23. Metrics & Observability

**Part V — Resilience & Connectivity**
24. Retry & Connectivity Awareness
25. Download Lifecycle & Cancellation
26. Memory Pressure Handling

**Part VI — Security**
27. Security Considerations
28. Signed URL / Key Resolution Support

**Part VII — Architecture & Platform**
29. Modularization & Tree-Shaking
30. Testing Strategy & Test Utilities
31. Native Platform Implementations
32. Advanced Architecture Features

**Part VIII — Reference & Positioning**
33. Offline Mode
34. Example Usage
35. Why This Library Would Be Valuable
36. Cache-Transparent URI Scheme & Debug Overlay (Post-v1)
37. Competitive Landscape
38. Workbox Analysis — Design Inspiration Reference

---

# Part I — Core Cache Engine

---

# 1. Overview

MediaCache is a **platform-agnostic, client-side media caching library** designed for:

- Vanilla JavaScript
- React
- React Native (Android + iOS)
- Node.js

The library enables **efficient caching, streaming, and storage management** of remote media files such as:

- images
- videos
- audio
- documents
- arbitrary binary files

It supports:

- stream-first playback
- partial range caching
- offline reuse
- cache inspection
- custom naming
- client-defined caching policies

The goal is to provide a **single unified caching layer** that works across:

- browsers
- React Native apps
- Node environments

**Important**: MediaCache is a **client-side library**. It is designed to run in browsers, React Native apps, and Node.js CLI/server processes that need local file caching. It should **never** run during server-side rendering (SSR) — see Section 19 for the SSR guard.

---

# 2. Core Design Principles

## Streaming First

Media should **start playing immediately**.

Workflow:

```
request file
→ stream to player
→ write to cache simultaneously
→ future playback from cache
```

This avoids waiting for full download before playback.

---

## Platform-Agnostic

Core logic:

`media-cache-core`

Platform adapters:

- media-cache-node
- media-cache-react
- media-cache-react-native

## TypeScript

MediaCache is implemented in **TypeScript** — the core library and all platform adapters. All public APIs are fully typed. Consumers get autocomplete, type checking, and inline documentation out of the box whether they use TypeScript or JavaScript.

---

## Pluggable Storage

Built-in storage backends:

- filesystem (Node, React Native)
- indexedDB (Browser)
- localStorage (Browser — small assets only, 5–10MB limit, synchronous)
- react-native-fs (React Native)
- AsyncStorage (React Native — small metadata/config, not for large binary files)
- memory (all platforms — volatile, useful for tests)

Custom backends are supported via a simple interface (see Section 3).

---

## Pluggable Networking

Developers choose their request library.

Supported patterns:

- fetch
- axios
- ky
- node http
- custom request functions

Example:

```javascript
createMediaCache({
  request: fetch
})
```

### Default Request Options

Global defaults for **HTTP method** and **headers** can be set at initialisation. These apply to every request unless overridden per-call (see Section 5).

```javascript
createMediaCache({
  request: fetch,
  method: "GET",                          // default — almost always correct
  headers: {
    "Authorization": "Bearer <token>",     // auth for private CDN
    "X-Custom-Header": "value"
  }
})
```

- **`method`** — `"GET"` (default) | `"POST"` | `"PUT"` | `"PATCH"` | `"HEAD"`. GET is correct for 99% of media fetching. POST is useful for APIs that return media in response to a body payload (e.g., render-on-demand endpoints, signed-request APIs).
- **`headers`** — Merged with any per-request headers. Per-request headers override globals on conflict.

> **Why POST?** Some CDNs or media APIs require a POST with a JSON body to generate or authorise a resource. Others use POST for analytics-tracked downloads. MediaCache shouldn't assume GET.

---

## Client-Side Only

MediaCache caches files **on the client** — in a browser's IndexedDB, a mobile device's filesystem, or a Node process's local disk. It has no concept of server-side rendering and will refuse to initialise in an SSR context (see Section 19).

---

# 3. Cache Storage Options

Users must choose where files are stored.

## React Native

Possible locations:

- cache directory
- document directory
- custom directory

Example:

```javascript
createMediaCache({
  storage: {
    type: "react-native-fs",
    location: "cache"
  }
})
```

or

```javascript
location: "files"
```

Important:

- OS may clear cache directories automatically
- file directories persist until deleted

---

## Browser

Possible storage:

- IndexedDB
- Cache API
- Service Worker
- Memory

---

## Node

Storage:

- filesystem

---

## Custom Storage Backend

Any storage that implements the `StorageAdapter` interface can be used:

```typescript
interface StorageAdapter {
  read(key: string): Promise<ArrayBuffer | null>
  write(key: string, data: ArrayBuffer): Promise<void>
  delete(key: string): Promise<void>
  exists(key: string): Promise<boolean>
  getSize(key: string): Promise<number | null>
  listKeys(prefix?: string): Promise<string[]>
  getTotalSize(): Promise<number>
}
```

Example — S3-backed storage for a Node server that pre-warms a local cache from cloud storage:

```javascript
createMediaCache({
  storage: {
    type: "custom",
    adapter: s3StorageAdapter({ bucket: "my-cache-bucket" })
  }
})
```

This makes MediaCache testable (use `memory` adapter in tests), portable (swap backends without changing app code), and extensible (SQLite, Redis, cloud storage, etc.).

---

# 4. Cache Key Strategy

The library separates:

- URL
- CACHE KEY
- FILENAME

This allows flexibility and privacy.

## Naming Options

Users may choose:

### 1. Original Filename

photo.jpg
video.mp4

### 2. Custom Filename

```javascript
cache.store(url, {
  filename: "campaign-video.mp4"
})
```

### 3. UUID (privacy mode)

9a7b32f1-8f0e-4b1f.mp4

Used when URLs contain:

- private S3 tokens
- signed URLs
- sensitive info

### Optional Mapping Table

The cache can maintain metadata:

- UUID → original name
- UUID → URL
- UUID → custom key

Stored in a **metadata database**.

---

# 5. Cache Policy (Client or HTTP Controlled)

Servers are not always reliable.

Therefore caching can be controlled via:

## HTTP Headers

Respect:

- ETag
- Cache-Control
- Expires
- Last-Modified

Example headers used:

- If-None-Match
- If-Modified-Since

---

## Client-Controlled Caching

User can override server behaviour.

Example:

```javascript
cache.get(url, {
  ttl: 86400
})
```

or

```javascript
cache.get(url, {
  strategy: "cache-first"
})
```

Strategies:

- cache-first
- network-first
- stale-while-revalidate
- cache-only
- network-only

---

## Request Options (Per-Request)

Every `cache.get()` call accepts optional **headers**, **method**, and **body** to customise the outgoing request:

```javascript
// Simple case — auth header for a private asset
cache.get(url, {
  headers: {
    "Authorization": "Bearer <token>"
  }
})
```

```javascript
// POST to a render-on-demand endpoint that returns an image
cache.get(renderEndpoint, {
  method: "POST",
  headers: {
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ width: 800, format: "webp" })
})
```

### Options Reference

| Option | Type | Default | Description |
|---|---|---|---|
| `method` | `string` | `"GET"` | HTTP method. `"GET"` \| `"POST"` \| `"PUT"` \| `"PATCH"` \| `"HEAD"` |
| `headers` | `Record<string, string>` | `{}` | Merged with global defaults; per-request wins on conflict |
| `body` | `string \| ArrayBuffer \| FormData` | `undefined` | Request body — only meaningful for POST/PUT/PATCH |

### Header Merge Order

Headers are resolved in order of specificity:

```
1. Global defaults (createMediaCache → headers)       ← lowest priority
2. Per-request headers (cache.get → headers)           ← highest priority
```

If both global and per-request set `Authorization`, the per-request value wins.

### Cache Key Implications

By default, the **cache key** is derived from the URL only (see Section 4). When using POST with a body, the same URL with different bodies would return the same cached result — which is wrong.

For POST/PUT/PATCH requests, developers should provide an explicit `cacheKey`:

```javascript
cache.get(renderEndpoint, {
  method: "POST",
  body: JSON.stringify({ width: 800, format: "webp" }),
  cacheKey: "render:hero:800:webp"   // explicit key to differentiate
})
```

If `method` is not `"GET"` and no `cacheKey` is provided, MediaCache will **warn** in development mode (not throw — the library should never crash on misconfiguration).

---

# 6. CDN Header Interaction

CDNs (CloudFront, Fastly, Cloudflare, Akamai) set HTTP headers that affect caching behaviour. MediaCache must interact with these correctly.

## Headers MediaCache Respects

| Header | How MediaCache uses it |
|---|---|
| `Cache-Control: max-age=N` | Sets default TTL if no client TTL specified |
| `Cache-Control: no-store` | **Does not cache** unless client explicitly overrides with `ignoreServerHeaders` |
| `Cache-Control: no-cache` | Caches but revalidates on every access (like `network-first`) |
| `Cache-Control: immutable` | Never revalidates — cache forever until evicted |
| `ETag` | Stored in metadata; used for `If-None-Match` revalidation |
| `Last-Modified` | Used for `If-Modified-Since` conditional requests |
| `Content-Length` | Used for progress tracking and byte-range validation |
| `Accept-Ranges: bytes` | Enables range caching (Section 11) |
| `Vary` | Included in cache key when relevant (e.g., `Vary: Accept-Encoding`) |

## Revalidation Flow

When a cached entry needs revalidation (expired TTL or `no-cache`):

```
cache entry exists with ETag: "abc123"
  → send: GET url + If-None-Match: "abc123"
    ├── server responds 304 Not Modified
    │     → update TTL, serve from cache (no download)
    └── server responds 200 OK (new body)
          → replace cached file, update metadata
```

## Client Override

Client-specified policies **always take precedence** over HTTP headers:

```javascript
// ignore server's no-store, cache anyway
cache.get(url, {
  strategy: "cache-first",
  ttl: 86400,
  ignoreServerHeaders: true
})
```

The `ignoreServerHeaders` flag tells the cache to trust only client-specified TTL and strategy. This is useful for media CDNs that set overly aggressive no-cache headers.

## Default Behaviour

When no client policy is specified, MediaCache falls back to **HTTP header semantics** — respecting `Cache-Control`, `ETag`, `Expires`, and `Last-Modified` in standard priority order. This makes it a well-behaved HTTP client by default.

---

# 7. Automatic Expiry & Cleanup

The library can automatically delete expired files.

## On Access

Check expiry when file requested.

---

## Background Cleanup

Example:

```javascript
cleanupInterval: 3600
```

Runs every hour.

Deletes:

- expired files
- orphaned files
- broken downloads

---

## Max Cache Size

Example:

```javascript
maxCacheSize: "2GB"
```

Eviction policy:

- LRU (least recently used)

---

# 8. Cache Invalidation Patterns

TTL/LRU/size-based expiry handles *stale* data. But sometimes the content at a URL **changes** and the cache must be explicitly told. MediaCache supports several invalidation strategies.

## Key-Based Invalidation

Invalidate a single entry by its cache key:

```javascript
cache.invalidate("https://cdn.example.com/hero.jpg")
```

This removes the cached file and metadata. The next `cache.get()` for that URL will re-fetch from the network.

## Pattern-Based Invalidation

Invalidate multiple entries matching a glob or regex:

```javascript
// invalidate all product images
cache.invalidateByPattern("https://cdn.example.com/products/*")

// regex
cache.invalidateByPattern(/\/products\/\d+\.jpg$/)
```

## Tag-Based Invalidation

Assign tags when caching, then invalidate by tag:

```javascript
// when caching
cache.get(url, {
  tags: ["campaign-summer", "hero-images"]
})

// later, invalidate everything tagged "campaign-summer"
cache.invalidateByTag("campaign-summer")
```

Tags enable **group invalidation** — e.g., when a marketing campaign changes, invalidate all associated assets in one call.

## Versioned Cache Keys

For assets that change with app releases:

```javascript
cache.get(url, {
  version: "v2.3.1"
})
```

When the version changes, the old entry is treated as stale. Useful for app assets bundled with specific releases.

## Soft vs Hard Invalidation

```javascript
// soft: mark as stale, revalidate on next access (lazy)
cache.invalidate(url, { mode: "soft" })

// hard: delete immediately, free disk space now (eager)
cache.invalidate(url, { mode: "hard" })
```

Soft invalidation is useful when you suspect content changed but don't want to block on re-download. The next `cache.get()` will use `stale-while-revalidate` semantics — serve the stale file immediately while fetching the fresh version in the background.

## Invalidation Events

All invalidation actions emit events for observability (Section 23):

```javascript
cache.on("cacheInvalidated", (event) => {
  // event.key, event.tags, event.pattern, event.mode
})
```

---

# 9. Data Integrity Verification

Caches are vulnerable to corruption — partial writes from crashes, bit rot on flash storage, interrupted downloads that leave incomplete files. MediaCache verifies data integrity at multiple levels.

## Content-Length Verification

On every completed download, verify the received byte count matches the `Content-Length` header:

```javascript
// automatic — no config needed
// if bytes received !== Content-Length, file is discarded and re-fetched
```

This catches the most common corruption: truncated downloads.

## Checksum Verification (Optional)

For critical media, provide an expected hash:

```javascript
const uri = await cache.get(url, {
  integrity: "sha256-YWJjZGVmMTIzNDU2Nzg5MA=="
})
```

If the downloaded file's hash doesn't match, the cache rejects it and retries. This follows the same format as the [Subresource Integrity](https://developer.mozilla.org/en-US/docs/Web/Security/Subresource_Integrity) (SRI) spec used in browsers.

Supported algorithms:

- `sha256`
- `sha384`
- `sha512`

## Stored Hash Verification

On every download, MediaCache can optionally compute and store a hash of the file:

```javascript
createMediaCache({
  verifyIntegrity: true    // compute + store hash on download, verify on read
})
```

When `verifyIntegrity` is enabled:

1. **On download**: compute SHA-256 of the file, store hash in metadata
2. **On cache read**: recompute hash, compare to stored hash
3. **On mismatch**: delete corrupt file, re-fetch from network, log warning

This catches bit rot and filesystem corruption between downloads.

**Performance note**: hashing adds overhead on read. For large video files (500MB+), this may be expensive. Use selectively:

```javascript
// verify images (small, fast) but not videos
cache.get(imageUrl, { verifyIntegrity: true })
cache.get(videoUrl, { verifyIntegrity: false })
```

## Partial File Validation

For resumable downloads, the cache validates partial files before appending:

1. Check partial file size matches the metadata's `bytesReceived`
2. If mismatch, discard partial file and restart from zero
3. On resume, validate the server still accepts range requests for this resource

```
resume download
  → check: 2.3MB on disk, metadata says 2.3MB received
    ├── match → send Range: bytes=2300000-
    └── mismatch → discard, re-download from start
```

## Corrupt Range Detection

For range-cached video files (Section 11), individual ranges are validated:

- Each range's byte count matches its metadata
- Ranges don't overlap or have gaps (unless expected)
- The combined ranges produce a playable file when served to a player

If a range is corrupt, only that range is re-fetched — not the entire file.

---

# 10. Concurrency & Queue Management

When an app requests 200 images simultaneously (e.g., a product grid), the cache must manage concurrent downloads without exhausting network resources or memory.

## Max Concurrent Downloads

```javascript
createMediaCache({
  concurrency: {
    // 0 / -1 / null / undefined = unlimited (caps internally at 64 to keep the
    // pre-spawned worker pool bounded on memory-constrained devices); positive
    // int = strict app-level cap.
    maxConcurrent: 0,
  }
})
```

Downloads beyond the limit are **queued** and processed as slots become available.

> **Removed (2026-04-25):** `maxConcurrentPerHost` and `maxBandwidth` were
> declared on `ConcurrencyConfig` but never wired to the JS or native runtimes.
> Per-host concurrency is HTTP/2's responsibility (one connection per host,
> multiplexed) and bandwidth shaping is out of scope for a cache. Both fields
> were removed from the public type to keep the API honest.

## Priority Queue

Every request has a priority. Higher-priority downloads jump ahead in the queue:

```javascript
// critical: visible on screen right now
cache.get(heroImageUrl, { priority: "high" })

// normal: below the fold
cache.get(thumbnailUrl, { priority: "normal" })

// low: prefetch for next screen
cache.get(nextScreenUrl, { priority: "low" })

// background: non-urgent bulk download
cache.get(catalogUrl, { priority: "background" })
```

Priority levels:

| Priority | Slot allocation | Use case |
|---|---|---|
| `high` | Immediate (bumps queue) | On-screen images, playing video |
| `normal` | FIFO within priority | Standard requests |
| `low` | Only when high/normal slots are free | Prefetch, below-fold content |
| `background` | Single slot, yields to all others | Bulk downloads, catalog sync |

## Dynamic Priority Escalation

Priority can change after a request is queued:

```javascript
const handle = cache.get(url, { priority: "low" })

// user scrolls, this image is now visible
handle.setPriority("high")     // moves to front of queue
```

This is critical for **scroll-based loading** — images that were "below the fold" when requested become visible as the user scrolls. The cache promotes them instantly.

## Deduplication

Multiple components requesting the same URL share a single download:

```javascript
// Three components request the same image simultaneously
cache.get(url)   // starts download
cache.get(url)   // subscribes to existing download
cache.get(url)   // subscribes to existing download
// only ONE network request occurs
```

The cache maintains an **in-flight request registry**:

```javascript
inFlightRequests[cacheKey] = {
  promise,           // shared promise
  subscribers: 3,    // number of waiters
  controller         // shared AbortController
}
```

When the download completes, all subscribers receive the result. If all subscribers cancel, the download is aborted.

## Queue Inspection

Developers can inspect the queue state:

```javascript
const queueState = cache.getQueueState()

// {
//   active: 6,
//   queued: 14,
//   byPriority: { high: 2, normal: 8, low: 4, background: 6 }
// }
```

## Bandwidth Throttling (out of scope — removed)

> Earlier drafts proposed a `concurrency.maxBandwidth: "5mbps"` field for
> shaping total cache bandwidth. **Rejected and removed (2026-04-25).**
> Bandwidth shaping is not a cache responsibility — it requires accurate
> per-byte accounting across every active download, OS-level priority/QoS
> hooks for fairness with the rest of the app's traffic, and per-platform
> APIs (`URLSessionConfiguration.timeoutIntervalForResource` / Android
> `OkHttpClient.Builder().bandwidthMeter()` / browser fetch + readable
> streams with manual back-pressure) that no two SDK targets agree on.
> Apps that need bandwidth caps should impose them at the HTTP-client layer
> (e.g. inject a custom `PlatformHttp` on native, a custom `request` fetcher
> on JS) where the responsibility actually lives.


---

# Part II — Streaming & Media Intelligence

---

# 11. Streaming & Range Caching

Large files (especially videos) should support **HTTP range requests**.

Example request:

```
Range: bytes=0-1000000
```

Server returns:

```
206 Partial Content
```

---

## How Range Caching Works

Instead of caching the whole file:

```
video.mp4
```

Cache segments:

- video.mp4.part1
- video.mp4.part2
- video.mp4.part3

Metadata tracks:

- byte ranges cached

Example:

- 0-1MB cached
- 1-2MB cached

---

## Benefits

Immediate playback.

Example:

User watches first 20 seconds.

Only those bytes cached.

If user replays:

instant playback from cache.

---

## Progressive Completion

If video plays further:

additional ranges cached.

Eventually the full file is cached.

---

# 12. Codec & Container Format Compatibility

Byte-range caching doesn't operate in a vacuum — it interacts with how video files are structured on disk. Understanding container formats is critical to making streaming + caching work reliably.

## The Moov Atom Problem (MP4)

MP4 files store metadata in a **moov atom** that contains:

- codec info (H.264, H.265, VP9, AV1, etc.)
- keyframe index (sample table)
- timing info (duration, timestamps)
- track layout (video, audio, subtitles)

The problem: **moov can be at the end of the file**.

```
Standard MP4 (non-streaming):
[ftyp] [mdat .......... (video data) ..........] [moov]
                                                   ↑
                                            metadata at END
```

A player needs moov before it can play anything. If moov is at the end of a 500MB file, the player must download 500MB before playback starts — **breaking streaming entirely**.

**Solution**: MediaCache detects this and handles it:

1. **Check moov position** — on first request, read the first few KB to find `ftyp` + atom layout
2. **If moov is at the end** — fetch moov first (small range request), then stream mdat from the start
3. **If moov is at the start** (fast-start / `moov+faststart`) — stream normally

```javascript
// automatic — no config needed
// cache detects moov position and reorders fetches internally

// or explicitly hint the format
cache.get(url, {
  container: "mp4",
  expectFastStart: false    // force moov-first fetch strategy
})
```

For content you control, always encode with **fast-start** (moov before mdat):

```bash
# FFmpeg: move moov to front
ffmpeg -i input.mp4 -movflags +faststart output.mp4
```

---

## Keyframe-Aligned Seeking

Video codecs (H.264, H.265, VP9, AV1) use **keyframes** (I-frames) — full frames that don't depend on other frames. Frames between keyframes (P-frames, B-frames) are deltas.

```
Keyframe    P  P  P  P  Keyframe    P  P  P  P  Keyframe
   ↑                       ↑                       ↑
   can seek here           can seek here           can seek here
```

When a user seeks to an arbitrary position, the player must decode from the **nearest prior keyframe**. The cache needs to understand this:

```
User seeks to frame 150
  → nearest keyframe is frame 120
  → cache must have bytes from frame 120 onwards
  → fetch range covering keyframe 120 → requested position
```

MediaCache handles this by:

1. Parsing the moov atom to extract the **keyframe index** (sync sample table)
2. When `onSeek(timeMs)` fires, snapping to the nearest keyframe boundary
3. Fetching the byte range from that keyframe, not from the exact seek position

```javascript
// automatic when moov is parsed
adapter.onSeek(150_000)   // 2:30

// internally:
// → nearest keyframe at 2:28 (frame 120)
// → fetch bytes for frames 120–180
// → player decodes from keyframe, seeks to exact position
```

Without moov parsing (e.g., unknown format), the cache falls back to **byte-offset estimation** — still works, just slightly less efficient.

---

## Container Format Support

| Format | Streaming | Range caching | Seek support | Notes |
|---|---|---|---|---|
| **MP4 (fast-start)** | Excellent | Excellent | Keyframe-aligned | Best choice — moov at front, widely supported |
| **MP4 (standard)** | Needs moov fetch first | Works after moov | Keyframe-aligned | Cache auto-detects and fetches moov first |
| **HLS (.m3u8)** | Excellent | Per-segment caching | Segment boundaries | Each .ts segment cached independently (Section 13) |
| **DASH (.mpd)** | Excellent | Per-segment caching | Segment boundaries | Similar to HLS (Section 13) |
| **WebM (VP8/VP9)** | Good | Works | Cue-point aligned | Uses Cues element for seek index |
| **MKV (Matroska)** | Good | Works | Cue-point aligned | Same structure as WebM |
| **AVI** | Poor | Limited | Not recommended | No streaming-friendly index |
| **MOV** | Same as MP4 | Same as MP4 | Keyframe-aligned | Identical atom structure to MP4 |

---

## Audio Codecs & Multi-Track

The cache is **codec-agnostic** — it caches raw bytes without decoding. Codec handling is entirely the player's responsibility.

Supported audio within containers:

- AAC, MP3, Opus, Vorbis, FLAC, AC3, EAC3
- Multi-track audio (e.g., multiple languages in MKV)
- Subtitle tracks (cached alongside video)

The cache treats all tracks as part of the byte stream. No transcoding or re-muxing occurs.

---

## FFmpeg Transcoding Compatibility

FFmpeg-transcoded content works perfectly — in fact, FFmpeg is the **recommended tool** for preparing cacheable video.

Best practices for cache-friendly output:

```bash
# MP4 with fast-start (moov at front) — RECOMMENDED
ffmpeg -i input.mp4 -movflags +faststart -c:v libx264 -c:a aac output.mp4

# WebM with cues at front (for seeking)
ffmpeg -i input.mp4 -c:v libvpx-vp9 -c:a libopus -dash 1 output.webm

# Force keyframe interval (improves seek granularity)
ffmpeg -i input.mp4 -movflags +faststart \
  -c:v libx264 -g 48 -keyint_min 48 \
  -c:a aac output.mp4
# -g 48 = keyframe every 48 frames (every 2s at 24fps)
```

The `-g` flag controls keyframe interval. **Shorter intervals (2–4 seconds) = better seek precision but slightly larger file. Longer intervals (8–10 seconds) = smaller file but coarser seeking.**

---

## What Could Go Wrong

| Problem | Cause | MediaCache handling |
|---|---|---|
| Playback won't start | Moov atom at end of MP4 | Auto-detected: moov fetched first |
| Seek is slow | Keyframe interval too large (10+ seconds) | Cache fetches from nearest keyframe; suggest shorter `-g` |
| Seek to middle fails | Partial download hasn't reached that point | `onSeek` triggers targeted range fetch |
| HLS quality switch breaks | Segment from wrong quality served | Each quality variant cached separately |
| FFmpeg output won't stream | Missing `-movflags +faststart` | Log warning: "moov not at start, consider re-encoding" |
| Corrupt partial playback | Download cancelled mid-atom | Partial files validated on resume; corrupt ranges re-fetched |

The cache can optionally log warnings when it detects suboptimal encoding:

```javascript
createMediaCache({
  warnOnSlowStart: true    // log warning if moov is not at file start
})
```

---

# 13. HLS / DASH Adaptive Streaming

HLS (HTTP Live Streaming) and DASH (Dynamic Adaptive Streaming over HTTP) are fundamentally different from progressive MP4/WebM downloads. They break media into **independently-downloadable segments** described by a manifest. Caching them correctly requires understanding the full manifest lifecycle.

## How HLS Works

An HLS stream consists of:

1. **Master playlist** (`.m3u8`) — lists available quality variants
2. **Media playlists** (`.m3u8`) — lists segments for each quality
3. **Segments** (`.ts` or `.fmp4`) — 2–10 second chunks of media
4. **Encryption keys** (optional) — AES-128 keys for DRM

```
master.m3u8
├── 1080p.m3u8
│   ├── segment_001.ts  (6 seconds)
│   ├── segment_002.ts  (6 seconds)
│   ├── segment_003.ts  (6 seconds)
│   └── ...
├── 720p.m3u8
│   ├── segment_001.ts  (6 seconds)
│   └── ...
├── 480p.m3u8
│   └── ...
└── audio_en.m3u8  (optional separate audio track)
    └── ...
```

DASH works similarly but uses an `.mpd` (Media Presentation Description) XML manifest and `.m4s` or `.mp4` segments.

## Manifest Caching

**Master playlists** are relatively stable — cache with short TTL:

```javascript
// master playlist: cache for 5 minutes
cache.get(masterUrl, { ttl: 300, strategy: "stale-while-revalidate" })
```

**Media playlists** vary by stream type:

| Stream type | Playlist behaviour | Cache strategy |
|---|---|---|
| **VOD** (video on demand) | Static — segments never change | Cache-first, long TTL |
| **Live** | Updated every segment duration (e.g., every 6s) | Network-first, very short TTL |
| **Event** | Append-only — new segments added, old segments stay | Stale-while-revalidate |

```javascript
const adapter = createPlayerAdapter(cache, manifestUrl, {
  format: "hls",
  streamType: "vod"       // "vod" | "live" | "event"
})
```

For **live streams**, the media playlist must be re-fetched frequently. MediaCache follows the `#EXT-X-TARGETDURATION` tag to determine refetch interval.

## Segment Caching

Each segment is a self-contained file — no partial byte concerns:

```
manifest.m3u8
├── segment_001.ts  (6 seconds, 1080p)   ← cached
├── segment_002.ts  (6 seconds, 1080p)   ← cached
├── segment_003.ts  (6 seconds, 1080p)   ← not yet fetched
├── segment_004.ts  (6 seconds, 720p)    ← cached (bitrate switched)
└── ...
```

Benefits:

- Each segment is independently cacheable — no partial byte concerns
- Seeking = jump to correct segment
- Quality switches don't break cache
- Segments from multiple qualities can coexist in cache

```javascript
const adapter = createPlayerAdapter(cache, manifestUrl, {
  format: "hls",
  preferredQuality: "1080p",
  cacheAllQualities: false     // only cache the played quality
})
```

## Variant Stream Handling

When the player switches quality (e.g., 1080p → 720p due to bandwidth):

```
playing 1080p:  seg_005_1080.ts → seg_006_1080.ts → [bandwidth drops]
switch to 720p: seg_007_720.ts  → seg_008_720.ts  → [bandwidth recovers]
switch to 1080p: seg_009_1080.ts → ...
```

MediaCache caches segments from **all played qualities** separately:

```javascript
// cache structure:
// /cache/stream-abc/1080p/segment_005.ts
// /cache/stream-abc/1080p/segment_006.ts
// /cache/stream-abc/720p/segment_007.ts
// /cache/stream-abc/720p/segment_008.ts
// /cache/stream-abc/1080p/segment_009.ts
```

On replay, if the user's bandwidth is stable at 1080p, the 720p segments from the first play are still in cache — useful if bandwidth drops again.

## AES-128 Encrypted Streams

HLS supports AES-128 encryption with rotating keys:

```
#EXT-X-KEY:METHOD=AES-128,URI="key_001.bin",IV=0x1234...
segment_001.ts  (encrypted)
segment_002.ts  (encrypted)
#EXT-X-KEY:METHOD=AES-128,URI="key_002.bin",IV=0x5678...
segment_003.ts  (encrypted with new key)
```

MediaCache caches the **encrypted segments as-is** — the player handles decryption. Key URIs are fetched and cached separately with short TTL (keys may rotate or expire).

```javascript
// Key caching — short TTL, keys may be session-bound
cache.get(keyUrl, {
  ttl: 60,                      // 60 seconds
  strategy: "network-first",    // always try fresh key first
  tags: ["hls-key"]             // easy group invalidation
})
```

**Security note**: Encryption keys should be cached in memory only, not persisted to disk, unless the app explicitly opts into offline playback. See Section 27 (Security) for details.

## Live Stream Specifics

Live HLS/DASH streams present unique challenges:

1. **Sliding window** — old segments drop out of the playlist:
   ```
   Time 0:00  → playlist: [seg_001, seg_002, seg_003]
   Time 0:06  → playlist: [seg_002, seg_003, seg_004]   ← seg_001 removed
   Time 0:12  → playlist: [seg_003, seg_004, seg_005]   ← seg_002 removed
   ```

2. **DVR window** — some live streams allow seeking back N minutes:
   ```
   #EXT-X-PLAYLIST-TYPE:EVENT
   ```
   MediaCache keeps segments within the DVR window, evicts those that fall off.

3. **Low-latency HLS (LL-HLS)** — uses partial segments and preload hints:
   ```
   #EXT-X-PART:DURATION=0.5,URI="part_001.m4s"
   #EXT-X-PART:DURATION=0.5,URI="part_002.m4s"
   #EXT-X-PRELOAD-HINT:TYPE=PART,URI="part_003.m4s"
   ```
   MediaCache can prefetch hinted partial segments for minimal latency.

## DASH-Specific Considerations

DASH (`.mpd` manifest) has additional complexity:

- **Period-based content** — a DASH stream can contain multiple periods (e.g., pre-roll ad + main content + post-roll), each with different codecs/bitrates
- **Segment templates** — DASH often uses URL templates rather than explicit segment lists:
  ```xml
  <SegmentTemplate media="segment_$Number$.m4s" startNumber="1" />
  ```
  MediaCache resolves templates into concrete URLs before caching.
- **Multi-codec adaptation sets** — DASH can offer H.264 and VP9 in the same manifest; the cache stores whichever the player selects

## Prefetch Strategy for Segments

```javascript
const adapter = createPlayerAdapter(cache, manifestUrl, {
  format: "hls",
  segmentPrefetch: 3,           // prefetch 3 segments ahead
  prefetchQuality: "current"    // "current" | "lowest" | "highest"
})
```

The adapter monitors playback position and ensures the next N segments are cached:

```
currently playing: segment 5
  → segments 6, 7, 8 being downloaded in background
  → segment 5 finishes
  → now playing segment 6
  → segments 7, 8, 9 being downloaded
```

For bandwidth-constrained environments, `prefetchQuality: "lowest"` prefetches ahead at the lowest quality, then upgrades to the real quality when the player requests it.

## HLS / DASH: What Could Go Wrong

| Problem | Cause | MediaCache handling |
|---|---|---|
| Stale live playlist | Playlist not refreshed fast enough | Follow `#EXT-X-TARGETDURATION` for refresh interval |
| Key fetch fails | S3 signed key URL expired | Use `resolveSignedUrl` callback to refresh key URL |
| Segment 404 | Live stream moved past this segment | Evict, don't retry; player will request next segment |
| Quality switch gap | Cached segment is different quality than requested | Cache both; serve best match, prefetch correct quality |
| CORS on segments | CDN misconfigured for segment requests | Log clear error; same-origin segments work without config |
| Memory pressure from prefetch | Too many segments buffered in memory | Segments written to disk immediately, memory used only for active playback |

---

# 14. Image Caching Philosophy

## The Core Principle: Cache Provides a Local URI, Nothing More

For images, MediaCache plays a **much simpler role** than it does for video. The cache:

1. Downloads the image to local storage
2. Returns a local file URI (or blob URL on web)
3. **Gets out of the way**

```javascript
const localUri = await cache.get("https://cdn.example.com/hero.jpg")
// → "file:///data/.cache/hero_abc123.jpg"   (React Native)
// → "blob:http://localhost/e4f7a..."         (Web)
// → "/tmp/.cache/hero_abc123.jpg"            (Node)
```

The image component receives a **local path**. It never sees the remote URL. This means:

- The image library's remote-loading strategy (progressive decode, blurhash placeholders, fade-in animations) **is not triggered** — because it's not loading from a remote URL
- The image library treats it as a local file and renders it **immediately**
- No "double caching" — the image library's own HTTP cache is bypassed entirely

```jsx
// React Native example
import { Image } from "react-native"

function CachedImage({ url }) {
  const { uri } = useMediaCache(url)    // local file URI
  return <Image source={{ uri }} />      // loads from disk, not network
}
```

---

## Don't Interfere With Image Libraries

This is a deliberate design choice. The image ecosystem is mature and opinionated:

| Library | Platform | What it does |
|---|---|---|
| **expo-image** | React Native | Blurhash/thumbhash placeholders, transitions, memory+disk cache |
| **react-native-fast-image** | React Native | Priority queues, auth headers, aggressive disk cache |
| **next/image** | Next.js | CDN optimization, blur placeholders, lazy loading, srcset |
| **Glide** | Android | Memory+disk cache, transformations, placeholder/error drawables |
| **SDWebImage** | iOS | Progressive decode, cache, transformations, animated formats |

These libraries have spent years perfecting decode pipelines, placeholder strategies, and transition animations. **MediaCache should not duplicate any of this.** Instead:

```
┌──────────────────────────┐
│     Image Library         │  (expo-image, fast-image, next/image, etc.)
│  • placeholders           │
│  • transitions            │
│  • decode pipeline        │
│  • memory cache           │
└──────────┬───────────────┘
           │ local URI
┌──────────┴───────────────┐
│      MediaCache         │
│  • persistent disk cache  │
│  • prefetch / preload     │
│  • background download    │
│  • offline support        │
│  • expiry / eviction      │
│  • cross-screen sharing   │
└──────────┬───────────────┘
           │ remote URL
┌──────────┴───────────────┐
│       CDN / Server        │
└──────────────────────────┘
```

The cache sits **between the CDN and the image library**, not inside the image library's pipeline.

---

## What MediaCache DOES Bring to Images

Even without progressive rendering or decode hooks, the cache provides substantial value:

**1. Prefetching** — download images before they're needed:

```javascript
cache.prefetch([
  "https://cdn.example.com/product-1.jpg",
  "https://cdn.example.com/product-2.jpg",
  "https://cdn.example.com/product-3.jpg"
])
```

**2. Persistent cache** — survives app restarts (unlike image library memory caches):

```javascript
// app cold start → images already on disk → instant render
```

**3. Offline access** — images available without connectivity.

**4. Shared cache across screens** — download once, use everywhere. No duplicate downloads.

**5. Background download** — fetch large image sets without blocking UI:

```javascript
cache.downloadAll(productImageUrls, {
  priority: "low",
  networkConstraint: "wifi-only"
})
```

**6. Smart eviction** — images evicted by policy (LRU, TTL, size limit), not randomly.

---

## User Controls Placeholders — Always

The cache **never** injects placeholders, blur hashes, loading spinners, or transition effects. That's the image library's job (or the developer's choice):

```jsx
function ProductImage({ url }) {
  const { uri, status } = useMediaCache(url)

  if (status === "downloading") {
    return <BlurHash hash="LGF5]+Yk^6#M..." />   // their choice
  }

  return <Image source={{ uri }} transition={300} />
}
```

Or skip the placeholder entirely — if the image is already cached, `status` is `"cached"` immediately:

```jsx
function ProductImage({ url }) {
  const { uri } = useMediaCache(url)   // instant if cached
  return uri ? <Image source={{ uri }} /> : null
}
```

The developer is in full control. The cache is invisible infrastructure.


---

# Part III — Player & UI Integration

---

# 15. Video Player Integration — Player Adapter Pattern

The real power of a media cache becomes apparent with **video**. Players need bytes on demand — seeking, buffering, adaptive bitrate — and the cache should serve those bytes transparently.

## The Problem

Passing a simple `uri` to a video player works for basic cases:

```javascript
const { uri } = useCachedMedia(videoUrl)
<Video source={{ uri }} />
```

But this is **fire-and-forget**. The cache has no idea what the player is doing:

- User seeks to 2:30 → player requests bytes the cache doesn't have yet
- Player buffers ahead → cache doesn't know to prioritise those ranges
- User pauses → cache keeps downloading unnecessarily
- Playback ends at 0:45 of a 10 min video → cache downloaded the whole file

## The Solution: Player Adapter

Instead of coupling to a specific player, MediaCache uses a **player adapter** — a thin bridge that translates player events into cache instructions.

```
┌─────────────────────┐
│    Video Player      │  (react-native-video, expo-video, custom, web <video>)
│  seek, buffer, play  │
└──────────┬──────────┘
           │ events
┌──────────▼──────────┐
│   Player Adapter     │  (translates player events → cache commands)
│  onSeek, onBuffer    │
└──────────┬──────────┘
           │ range requests
┌──────────▼──────────┐
│   MediaCache       │  (fetches, caches, serves byte ranges)
│  get, prefetch, serve│
└─────────────────────┘
```

## Player Adapter Interface

```typescript
interface PlayerAdapter {
  // Player tells cache what's happening
  onPlay(currentTimeMs: number): void
  onPause(): void
  onSeek(targetTimeMs: number): void
  onBufferRequest(byteRange: { start: number; end: number }): void
  onPlaybackEnd(): void
  onError(error: Error): void

  // Cache provides data back to player
  getStreamUri(): string               // local URI for the player to consume
  getBufferedRanges(): ByteRange[]     // what's available locally
}
```

**All methods are optional except `getStreamUri()`.**

The adapter works in tiers — wire up what your player supports, and the rest degrades gracefully (see Section 16).

## How Stream URIs Work

Instead of requiring a local streaming server, the adapter provides a URI that routes through the cache. The implementation varies by platform:

- **React Native**: the cache writes bytes to a local file and gives the player a `file://` URI. As more bytes are cached, the file grows. The player reads ahead from the file.
- **Browser**: the cache uses a `MediaSource` / `SourceBuffer` API to feed bytes directly to the player, or provides a blob URL for fully cached files.
- **Node.js**: returns a filesystem path.

```javascript
const adapter = createPlayerAdapter(cache, videoUrl)
const uri = adapter.getStreamUri()
// React Native: "file:///data/.cache/video_abc123.mp4"
// Browser: blob URL or MediaSource object URL
// Node: "/tmp/.cache/video_abc123.mp4"
```

**Note on local streaming servers**: Some architectures use a local HTTP server (NanoHTTPD, GCDWebServer) to serve cached bytes to the player. MediaCache **avoids this approach** where possible because it introduces security concerns (any app on the device could access the port), port conflicts, and additional complexity. The file URI + MediaSource approach covers the vast majority of use cases without these drawbacks. If a specific player requires an HTTP URL, this can be implemented as an opt-in adapter-level plugin, but it is not the default.

## Built-in Adapters

MediaCache ships adapters for common players:

### react-native-video

```javascript
import { createRNVideoAdapter } from "media-cache-react-native/adapters"

const adapter = createRNVideoAdapter(cache, videoUrl)

<Video
  source={{ uri: adapter.getStreamUri() }}
  onProgress={({ currentTime }) => adapter.onPlay(currentTime * 1000)}
  onSeek={({ seekTime }) => adapter.onSeek(seekTime * 1000)}
  onEnd={() => adapter.onPlaybackEnd()}
  onError={(e) => adapter.onError(e)}
/>
```

### expo-video

```javascript
import { createExpoVideoAdapter } from "media-cache-react-native/adapters"

const adapter = createExpoVideoAdapter(cache, videoUrl)
const player = useVideoPlayer(adapter.getStreamUri())

player.addListener("statusChange", (status) => {
  if (status.isPlaying) adapter.onPlay(status.positionMillis)
  if (status.didJustFinish) adapter.onPlaybackEnd()
})
```

### Web HTML5 `<video>`

```javascript
import { createHTMLVideoAdapter } from "media-cache-react/adapters"

const videoRef = useRef<HTMLVideoElement>(null)
const adapter = createHTMLVideoAdapter(cache, videoUrl)

<video
  ref={videoRef}
  src={adapter.getStreamUri()}
  onSeeking={() => adapter.onSeek(videoRef.current.currentTime * 1000)}
  onTimeUpdate={() => adapter.onPlay(videoRef.current.currentTime * 1000)}
  onPause={() => adapter.onPause()}
  onEnded={() => adapter.onPlaybackEnd()}
/>
```

### Custom Player Adapter

For any player not covered, implement the bridge yourself:

```javascript
import { createPlayerAdapter } from "media-cache-core"

const adapter = createPlayerAdapter(cache, videoUrl, {
  prefetchWindow: 10_000,     // pre-cache 10 seconds ahead of playback
  maxPrefetchSize: "5MB",     // limit pre-cache size per window
  pauseDownloadOnPause: true  // stop fetching when player paused
})

// Wire up your player's events
myPlayer.on("seek", (timeMs) => adapter.onSeek(timeMs))
myPlayer.on("playing", (timeMs) => adapter.onPlay(timeMs))
myPlayer.on("paused", () => adapter.onPause())
myPlayer.on("ended", () => adapter.onPlaybackEnd())

// Tell your player where to read data from
myPlayer.setSource(adapter.getStreamUri())
```

---

# 16. Tiered Event System

Not all players expose the same events. Some give you everything (play, pause, seek, buffer requests); others give almost nothing. The adapter handles this gracefully via a **tiered system**.

## Event Tiers: Required vs Optional

| Tier | Method | What it enables | Without it |
|---|---|---|---|
| **Minimum** | *(none — just use `getStreamUri()`)* | Basic caching: full file download + cache | Works like a simple cached URI |
| **Tier 1** | `onPlay(timeMs)` | Sliding prefetch window, buffer-ahead | Cache downloads full file linearly |
| **Tier 1** | `onPause()` | Pause prefetching to save bandwidth | Prefetch continues regardless |
| **Tier 2** | `onSeek(timeMs)` | Prioritise bytes around seek target | Seeks wait for linear download to catch up |
| **Tier 2** | `onPlaybackEnd()` | Stop prefetching, mark as watched | Downloads continue until complete |
| **Tier 3** | `onBufferRequest(range)` | Exact byte-range fetching from player | Cache estimates ranges from time position |
| **Tier 3** | `onError(error)` | Retry logic, error recovery | Errors pass through to player |

## How Tiers Work in Practice

### Tier 0 — No events wired (still works)

Just use the stream URI. The cache downloads the full file and serves it. No intelligence, but fully functional.

```javascript
const adapter = createPlayerAdapter(cache, videoUrl)

<Video source={{ uri: adapter.getStreamUri() }} />
// that's it — no events needed
```

### Tier 1 — Play + Pause only

The cache knows where playback is and can prefetch ahead. Pausing saves bandwidth.

```javascript
<Video
  source={{ uri: adapter.getStreamUri() }}
  onProgress={({ currentTime }) => adapter.onPlay(currentTime * 1000)}
  onPause={() => adapter.onPause()}
/>
```

### Tier 2 — Add Seek

Seeking becomes instant for cached ranges and triggers targeted byte-range fetches for uncached positions.

```javascript
<Video
  source={{ uri: adapter.getStreamUri() }}
  onProgress={({ currentTime }) => adapter.onPlay(currentTime * 1000)}
  onSeek={({ seekTime }) => adapter.onSeek(seekTime * 1000)}
  onEnd={() => adapter.onPlaybackEnd()}
/>
```

### Tier 3 — Full integration

Maximum performance. Player tells cache exactly which byte ranges it needs.

```javascript
<Video
  source={{ uri: adapter.getStreamUri() }}
  onProgress={({ currentTime }) => adapter.onPlay(currentTime * 1000)}
  onSeek={({ seekTime }) => adapter.onSeek(seekTime * 1000)}
  onBuffer={({ isBuffering }) => isBuffering && adapter.onBufferRequest(adapter.nextRange())}
  onEnd={() => adapter.onPlaybackEnd()}
  onError={(e) => adapter.onError(e)}
/>
```

## Sensible Defaults

When events are missing, the adapter fills in reasonable behaviour:

| Missing event | Default behaviour |
|---|---|
| `onPlay` not called | Cache downloads file linearly from start, no sliding window |
| `onPause` not called | Prefetch continues at all times (slightly more bandwidth) |
| `onSeek` not called | Seeks rely on player reading from file; cache serves what it has, fetches rest linearly |
| `onPlaybackEnd` not called | Cache continues downloading until file complete or component destroyed |
| `onBufferRequest` not called | Cache estimates byte ranges from time position using file size + duration |
| `onError` not called | Errors propagated to player natively; no cache-level retry |

## How It Works: Seek Example

```
User seeks to 2:30
  → Player fires onSeek(150000)
  → Adapter asks cache: "do we have bytes for 2:30?"
    ├── yes → serve from cache instantly
    └── no  → cache fetches Range: bytes=X-Y from server
              → stream to player as bytes arrive
              → cache stores range for future replay
```

---

# 17. Smart Prefetch & Pause-Aware Downloading

## Smart Prefetch Window

The adapter uses playback position to **predict and pre-cache** upcoming bytes:

```
current playback: 1:30
prefetchWindow: 10s ahead
  → cache ensures bytes for 1:30 → 1:40 are available
  → as playback advances to 1:35, window slides to 1:35 → 1:45
  → older bytes (0:00 → 1:00) remain cached but are low priority for eviction
```

Configuration:

```javascript
createPlayerAdapter(cache, url, {
  prefetchWindow: 15_000,         // 15 seconds ahead
  prefetchOnSeek: true,           // immediately prefetch around seek target
  seekPrefetchRadius: 5_000       // cache 5s before and after seek point
})
```

## Pause-Aware Downloading

When the player fires `onPause()`:

```javascript
adapter.onPause()
```

The adapter can optionally **pause prefetching** to save bandwidth:

```javascript
createPlayerAdapter(cache, url, {
  pauseDownloadOnPause: true,     // stop prefetching when paused
  resumeDownloadOnPlay: true      // resume when playback resumes
})
```

This is particularly important on mobile where users often pause and switch apps.

## Adapter Cleanup

When the component or player is destroyed, the adapter cleans up:

```javascript
// manual
adapter.destroy()

// automatic via React hook
const adapter = usePlayerAdapter(cache, videoUrl)
// adapter.destroy() called automatically on unmount
```

What gets cleaned up:

- in-flight range fetches cancelled
- prefetch window timers cleared
- event listeners removed
- partial range downloads optionally kept for resume

## React Hook (All-in-One)

For the simplest integration:

```javascript
import { useCachedVideo } from "media-cache-react-native"

function VideoPlayer({ url }) {
  const { streamUri, adapter, loading, bufferedPercent } = useCachedVideo(url, {
    prefetchWindow: 10_000,
    pauseDownloadOnPause: true
  })

  return (
    <Video
      source={{ uri: streamUri }}
      onProgress={({ currentTime }) => adapter.onPlay(currentTime * 1000)}
      onSeek={({ seekTime }) => adapter.onSeek(seekTime * 1000)}
      onEnd={() => adapter.onPlaybackEnd()}
    />
  )
  // cleanup is automatic on unmount
}
```

---

# 18. Cache Buffer Visualisation (Optional)

Expose cached byte ranges so developers can render a **YouTube-style buffer bar** showing exactly which chunks of a video are downloaded.

## API

The adapter (and hook) expose a `bufferedRanges` array that updates in real-time:

```typescript
interface ByteRange {
  start: number      // byte offset
  end: number        // byte offset
}

// from the adapter
adapter.getBufferedRanges(): ByteRange[]

// or as a percentage of total file size
adapter.getBufferedPercent(): number        // 0–100

// or normalised to duration for timeline rendering
adapter.getBufferedTimeline(): TimeRange[]

interface TimelineRange {
  fromSeconds: number   // seconds into the video
  toSeconds: number     // seconds into the video
  percent: number     // 0–1 proportion of total duration
  complete: boolean   // true if entire range is fully cached
}
```

## React Hook

```javascript
import { useCachedVideo } from "media-cache-react-native"

function VideoPlayer({ url }) {
  const {
    streamUri,
    adapter,
    loading,
    bufferedPercent,
    bufferedRanges,
    bufferedTimeline
  } = useCachedVideo(url, {
    trackBufferedRanges: true    // enable range tracking (default: false)
  })

  return (
    <View>
      <Video source={{ uri: streamUri }} ... />
      <BufferBar timeline={bufferedTimeline} />
    </View>
  )
}
```

## Example: Buffer Bar Component

```javascript
function BufferBar({ timeline, style }) {
  return (
    <View style={[{ height: 4, backgroundColor: "#333", position: "relative" }, style]}>
      {timeline.map((range, i) => (
        <View
          key={i}
          style={{
            position: "absolute",
            left: `${range.fromSeconds / totalDurationSeconds * 100}%`,
            width: `${(range.toSeconds - range.fromSeconds) / totalDurationSeconds * 100}%`,
            height: "100%",
            backgroundColor: range.complete ? "#aaa" : "#666"
          }}
        />
      ))}
    </View>
  )
}
```

Visual result (conceptual):

```
Video timeline:
[===========            =====       ============]
 ↑ cached     ↑ gap      ↑ cached    ↑ cached

Grey segments = downloaded chunks
Dark gaps = not yet fetched
```

## Event-Based Updates

For non-React usage, subscribe to buffer change events:

```javascript
adapter.on("bufferedRangesChange", (ranges) => {
  updateProgressBar(ranges)
})
```

## Why Opt-In?

Range tracking requires maintaining a real-time index of cached byte ranges and mapping them to video duration. This adds slight overhead, so it's disabled by default — enable with `trackBufferedRanges: true` when you need the visualisation.

---

# 19. React Integration & SSR Guard

## React Hooks

Optional React package: `media-cache-react`

```javascript
const { uri, loading } = useCachedMedia(url)
```

For video:

```javascript
const { streamUri, adapter, bufferedPercent } = useCachedVideo(url)
```

## SSR Guard — Client-Side Only Enforcement

MediaCache is a **client-side caching library**. It deals with local filesystems, IndexedDB, device storage, and network requests — none of which exist during server-side rendering.

### Automatic Detection

The library detects SSR environments and **no-ops gracefully**:

```javascript
// internal check
function isSSR(): boolean {
  return (
    typeof window === "undefined" &&
    typeof document === "undefined" &&
    !isNodeCLI()  // Node.js CLI/scripts are NOT SSR
  )
}
```

### Hook Behaviour During SSR

When `useCachedMedia()` runs during SSR (e.g., in a Next.js Server Component or during hydration):

```javascript
const { uri, loading, status } = useCachedMedia(url)

// During SSR:
// uri = url              ← returns the ORIGINAL remote URL (not cached)
// loading = false        ← no loading state
// status = "passthrough" ← special status indicating SSR bypass
```

The component renders normally with the remote URL. On the client, after hydration, the hook activates and the cache takes over:

```
SSR render:     <Image src="https://cdn.example.com/hero.jpg" />   ← remote URL
Client hydrate: <Image src="file:///cache/hero_abc123.jpg" />       ← cached local URI
```

### Explicit Guard

For non-React usage (vanilla JS), the cache constructor warns:

```javascript
const cache = createMediaCache({ ... })

// In SSR context:
// console.warn("[MediaCache] SSR detected. Cache operations are no-ops. 
//   MediaCache is a client-side library.")
// All cache.get() calls return the original URL unchanged.
```

### Why Not Error?

SSR is common in modern frameworks (Next.js, Remix, Expo Router). **Throwing an error** would force developers to add conditional imports or `dynamic()` wrappers everywhere. Instead, MediaCache silently passes through — the app works with remote URLs during SSR and cached URIs on the client. Zero configuration needed.

---

# 20. Drop-in Component Wrappers (Optional)

For convenience:

- `<CachedImage />`
- `<CachedVideo />`

Example:

```javascript
<CachedImage
  source={{ uri: url }}
  cache={{ ttl: 86400 }}
/>
```

But developers can still use **any component** — these wrappers are sugar over `useCachedMedia()` and the player adapter pattern. They exist for quick prototyping, not as a replacement for full integration.

## React Native Streaming Video

For videos in React Native:

- react-native-video
- expo-video
- custom players

Example:

```javascript
const { uri } = useCachedMedia(videoUrl)

<Video source={{ uri }} />
```

For full streaming integration with prefetch and seek awareness, use the player adapter (Section 15–17) instead.


---

# Part IV — Observability & State

---

# 21. Cache Auditing

Developers need visibility.

## Inspection API

```javascript
cache.list()
```

Returns:

```json
[
  {
    "key": "campaign-video",
    "size": 23423423,
    "lastAccess": "...",
    "expires": "...",
    "filename": "video.mp4"
  }
]
```

---

## Delete

Single:

```javascript
cache.delete(key)
```

Multiple:

```javascript
cache.deleteMany(keys)
```

---

## Clear Cache

```javascript
cache.clear()
```

---

## Storage Usage

```javascript
cache.stats()
```

Example result:

```
totalFiles: 37
totalSize: 1.3GB
maxSize: 2GB
```

---

# 22. Optional State Manager Layer

Applications often want **visibility into cache state** such as:

- download progress
- cache hits / misses
- streaming status
- eviction events
- storage usage

MediaCache can expose an **optional state layer** that integrates with common state management libraries.

Supported patterns:

- Redux
- MobX
- Zustand
- Vuex
- custom event stores
- vanilla event emitter

This layer is **optional** and not required for basic caching.

---

## Event-Based Architecture

The cache emits events such as:

- mediaRequested
- downloadStarted
- downloadProgress
- streamStarted
- cacheHit
- cacheMiss
- cacheStored
- cacheEvicted
- cacheExpired
- cacheInvalidated
- error

Example:

```javascript
cache.on("downloadProgress", (event) => {
  console.log(event.progress)
})
```

---

# 23. Metrics & Observability

A cache is only valuable if you can measure it. MediaCache provides built-in metrics collection so teams can quantify the impact of caching and diagnose issues.

## Built-in Metrics

```javascript
const metrics = cache.getMetrics()
```

Returns:

```javascript
{
  // Hit/miss rates
  totalRequests: 1247,
  cacheHits: 983,
  cacheMisses: 264,
  hitRate: 0.788,                  // 78.8%

  // Bandwidth
  totalBytesDownloaded: 4_800_000_000,    // from network
  totalBytesServedFromCache: 12_300_000_000,  // from local storage
  bandwidthSaved: 12_300_000_000,         // bytes NOT re-downloaded
  bandwidthSavedPercent: 0.719,           // 71.9%

  // Latency
  avgCacheLatencyMs: 12,           // time to serve from cache
  avgNetworkLatencyMs: 340,        // time to fetch from network
  latencyImprovement: 0.965,       // 96.5% faster from cache

  // Storage
  currentCacheSize: 1_800_000_000,
  maxCacheSize: 2_147_483_648,
  utilizationPercent: 0.838,

  // Errors
  totalErrors: 7,
  totalRetries: 12,
  failedDownloads: 2,

  // Downloads
  activeDownloads: 3,
  queuedDownloads: 8,
  completedDownloads: 1238
}
```

## Time-Series Metrics

Track metrics over time windows:

```javascript
const hourly = cache.getMetrics({ window: "1h" })
const daily = cache.getMetrics({ window: "24h" })
const sinceStart = cache.getMetrics()   // lifetime
```

## Per-Media-Type Breakdown

```javascript
const videoMetrics = cache.getMetrics({ mediaType: "video" })
const imageMetrics = cache.getMetrics({ mediaType: "image" })
```

## Reporter Integration

Push metrics to external observability tools:

```javascript
createMediaCache({
  metrics: {
    enabled: true,
    reportInterval: 60_000,      // report every 60 seconds
    reporter: (metrics) => {
      // send to your analytics/monitoring
      analytics.track("media_cache_metrics", metrics)

      // or DataDog, New Relic, etc.
      statsd.gauge("cache.hit_rate", metrics.hitRate)
      statsd.gauge("cache.bandwidth_saved", metrics.bandwidthSaved)
    }
  }
})
```

## Debug Dashboard (Development Only)

In development mode, the cache can expose a simple debug view:

```javascript
createMediaCache({
  debug: true    // enables console logging of all cache operations
})
```

Example log output:

```
[MediaCache] HIT  hero.jpg (12ms, 2.3MB from disk)
[MediaCache] MISS product-1.jpg → downloading (priority: high)
[MediaCache] DONE product-1.jpg (340ms, 156KB downloaded)
[MediaCache] EVICT old-banner.jpg (LRU, freed 4.2MB)
```

## Why Metrics Matter

Metrics answer critical questions:

- "Is the cache actually helping?" → hit rate + latency improvement
- "How much bandwidth are we saving?" → bandwidth saved
- "Is the cache too small?" → high eviction rate + low hit rate
- "Are downloads failing?" → error rate + retry count
- "Should we prefetch more aggressively?" → miss rate on specific content types

Without metrics, a cache is a black box. Teams can't justify the dependency or tune its configuration.

---

# Part V — Resilience & Connectivity

---

# 24. Retry & Connectivity Awareness

Downloads fail. Networks drop. The library should handle this gracefully.

## Automatic Retry on Reconnect

When a download fails due to network loss, the library queues it for retry.

```javascript
createMediaCache({
  retry: {
    maxRetries: 3,
    backoff: "exponential",       // "fixed" | "exponential" | "linear"
    backoffDelay: 1000,           // base delay in ms
    retryOnReconnect: true        // auto-retry when network returns
  }
})
```

Workflow:

```
download starts
  → network drops
  → download paused / queued
  → network reconnects (detected via NetInfo / navigator.onLine)
  → download resumes automatically
```

## Resumable Downloads

If a download is interrupted mid-stream:

1. Track bytes already received
2. On retry, send `Range: bytes=<received>-` header
3. Append to existing partial file

This avoids re-downloading from zero.

## Retry Scope Control

Developers can control retry behaviour per request:

```javascript
await cache.get(url, {
  retry: false                     // disable retry for this request
})
```

```javascript
await cache.get(url, {
  retry: {
    maxRetries: 5,
    cancelOnNavigate: true         // auto-cancel if screen unmounts
  }
})
```

## Connectivity Listener

The library provides a built-in connectivity hook:

```javascript
cache.onConnectivityChange((status) => {
  // status: "online" | "offline"
})
```

Platform implementations:

- **React Native**: `@react-native-community/netinfo`
- **Browser**: `navigator.onLine` + `online`/`offline` events
- **Node**: optional polling or user-provided check

---

# 25. Download Lifecycle & Cancellation

When a component is destroyed or a user navigates away, **all in-flight downloads initiated by that component should be cancelled** — including active fetches, queued retries, and pending reconnect listeners.

## Automatic Cancellation (Recommended)

The React hook handles this automatically. When the component unmounts, all associated downloads and retries are cancelled:

```javascript
function VideoCard({ url }) {
  const { uri, loading } = useCachedMedia(url)

  // nothing else needed
  // downloads auto-cancel when VideoCard unmounts
  return <Video source={{ uri }} />
}
```

Under the hood, `useCachedMedia` registers an `AbortController` per request and triggers `abort()` on unmount:

```javascript
// internal implementation sketch
useEffect(() => {
  const controller = new AbortController()

  cache.get(url, { signal: controller.signal })
    .then(setUri)
    .catch(ignoreAbortError)

  return () => controller.abort()    // cleanup: cancel download + retries
}, [url])
```

What gets cancelled on unmount:

- active network fetch
- queued retry attempts
- pending reconnect listeners
- partial file writes (cleaned up or kept for future resume)

## Manual Cancellation

For cases outside React hooks (vanilla JS, imperative code):

```javascript
const handle = cache.get(url)

// later, on screen unmount or navigation
handle.cancel()
```

Or pass an `AbortSignal` directly:

```javascript
const controller = new AbortController()

cache.get(url, { signal: controller.signal })

// cancel at any point
controller.abort()
```

## Configuring Cancellation Behaviour

Control what happens to partial downloads when cancelled:

```javascript
cache.get(url, {
  onCancel: "discard"       // delete partial file (default)
})
```

```javascript
cache.get(url, {
  onCancel: "keep"          // keep partial file for resumable download later
})
```

Options:

- **discard** — remove partial data, free disk space immediately
- **keep** — retain partial file so a future `cache.get(url)` can resume from where it left off

## React Hook with Explicit Cancel

If manual control is needed alongside automatic cleanup:

```javascript
const { uri, loading, cancel } = useCachedMedia(url)

// manual cancel (e.g., user taps "Stop" button)
<Button onPress={cancel} title="Cancel download" />

// automatic cancel still fires on unmount as a safety net
```

---

# 26. Memory Pressure Handling

On mobile devices, the OS sends memory warnings when resources are low. A well-behaved cache should respond immediately.

## iOS Memory Warnings

When iOS sends `didReceiveMemoryWarning`:

```javascript
// automatic — MediaCache listens for memory warnings on iOS
// and takes the following actions:

// 1. Flush in-memory LRU cache
// 2. Cancel low-priority downloads
// 3. Release any buffered byte ranges held in memory
// 4. Keep disk cache intact (disk is not the problem)
```

## Android Trim Memory

Android sends `onTrimMemory(level)` with varying severity:

| Level | MediaCache response |
|---|---|
| `TRIM_MEMORY_RUNNING_LOW` | Flush 50% of in-memory cache |
| `TRIM_MEMORY_RUNNING_CRITICAL` | Flush all in-memory cache, pause background downloads |
| `TRIM_MEMORY_UI_HIDDEN` | Flush all in-memory cache (app backgrounded) |
| `TRIM_MEMORY_COMPLETE` | Flush everything in memory, cancel all non-essential downloads |

## Browser Memory Pressure

Modern browsers expose `performance.measureUserAgentSpecificMemory()` and the experimental `device-memory` API. MediaCache can adapt:

```javascript
// if device has low memory (e.g., device-memory: 1)
// reduce in-memory byte range tracking
// limit concurrent downloads to 2
// disable prefetch window
```

## API

Developers can manually trigger memory pressure response:

```javascript
// programmatic flush
cache.onMemoryPressure("critical")

// or let the library auto-detect
createMediaCache({
  memoryPressure: {
    autoRespond: true,          // listen for OS memory warnings (default: true)
    maxMemoryUsage: "100MB",    // self-imposed in-memory budget
    onPressure: (level) => {
      // custom response
      console.log("Memory pressure:", level)
    }
  }
})
```

## What Gets Released vs Kept

| Resource | On memory pressure |
|---|---|
| In-memory byte range index | **Released** — rebuilt from disk metadata on next access |
| In-memory LRU entries | **Released** — disk cache is authoritative |
| Active download buffers | **Flushed to disk** immediately |
| Prefetch queue | **Paused** — resumed when pressure eases |
| Disk cache | **Kept** — disk is not affected by memory pressure |
| Metadata database | **Kept** — small, essential for cache operation |

The key principle: **memory is volatile, disk is persistent.** Under memory pressure, the cache moves everything to disk and operates in a disk-only mode until the OS signals that memory is available again.


---

# Part VI — Security

---

# 27. Security Considerations

## Signed URL Protection

Remove tokens from filenames. Cache keys are derived from the **base URL** (without query parameters) unless configured otherwise. This prevents leaking signed URL tokens in the filesystem.

---

## Private File Mode

Store files with UUID names:

```javascript
cache.get(url, { naming: "uuid" })
```

The local filename is a random UUID — no correlation to the original URL or content.

---

## Encryption (Future Feature)

Encrypt cached files locally using AES-256. When enabled, files are encrypted at rest and decrypted on read. The encryption key can be:

- derived from the device keychain (iOS Keychain / Android Keystore)
- provided by the application
- derived from user authentication

This is planned for a future release, not v1.

---

## HLS Key Security

When caching HLS streams with AES-128 encryption (Section 13):

- Encryption keys are cached **in memory only** by default
- Keys are NOT persisted to disk unless offline playback is explicitly opted into
- Keys are evicted from memory when the player session ends

```javascript
cache.get(keyUrl, {
  storage: "memory-only",     // never write to disk
  ttl: 60                     // evict after 60 seconds
})
```

---

# 28. Signed URL / Key Resolution Support

Sometimes the user wants to **first get the signed URL from the backend** before fetching media.

Workflow:

1. Request media key from backend
2. Backend returns signed URL
3. Cache fetches signed URL and stores media

Example:

```javascript
const uri = await cache.get(key, {
  resolveSignedUrl: async (key) => api.getSignedUrl(key)
})
```

Benefits:

- Supports **S3 signed URLs**
- Supports **CloudFront signed URLs**
- Works with media that require pre-signed authentication

## Signed URL Refresh Logic

Signed URLs expire.

Example:

```
https://bucket.s3.amazonaws.com/file.jpg?X-Amz-Expires=600
```

If cached URL expires, playback may fail.

MediaCache supports **URL refresh callbacks**:

```javascript
createMediaCache({
  resolveSignedUrl: async (key) => {
    return api.getSignedUrl(key)
  }
})
```

Workflow:

1. Cache stores **media key**, not signed URL
2. When URL expires
3. Cache requests new signed URL from backend
4. Cached file remains valid — only the URL for re-downloading changes

---

# Part VII — Architecture & Platform

---

# 29. Modularization & Tree-Shaking

MediaCache is designed as a collection of independent modules. If you only need basic image caching, you shouldn't pay the bundle cost for HLS manifest parsing, video player adapters, or native module bridges.

## Package Structure

Each package is a self-contained module with its own folder, `package.json`, test suite, and release cycle.

### Repository Strategy — Monorepo

All packages live in a single **monorepo** managed by a workspace tool (pnpm workspaces, Turborepo, or Nx). This is the right call for MediaCache because:

- **Tight co-evolution** — `media-cache-react` and `media-cache-react-native` are thin wrappers around `media-cache-core`. API changes in core need immediate, atomic updates to dependent packages. Separate repos would mean cross-repo PRs and version-lag pain.
- **Shared tooling** — One ESLint config, one Vitest setup, one CI pipeline, one TypeScript project-references graph. Separate repos duplicate all of this.
- **Atomic releases** — Changesets or Lerna can version/publish all affected packages in a single `git push`. No "forgot to bump the peer dep" incidents.
- **Single `git bisect`** — When a bug spans core + react, bisecting across two repos is miserable. Monorepo keeps the full history in one tree.

Each package still publishes independently to npm with its own semver. Consumers never see the monorepo — they `npm install media-cache-core` as if it were standalone.

```
media-cache/                     ← monorepo root
├── packages/
│   ├── core/                    ← media-cache-core
│   ├── react/                   ← media-cache-react
│   ├── react-native/            ← media-cache-react-native
│   └── node/                    ← media-cache-node
├── turbo.json / nx.json         ← build orchestration
├── pnpm-workspace.yaml          ← workspace declaration
├── .changeset/                  ← versioning & changelogs
└── vitest.workspace.ts          ← shared test config
```

```
media-cache-core          ← ~8KB gzipped. Cache engine, strategies, storage, eviction.
                             Zero platform dependencies. Works everywhere.

media-cache-react         ← ~3KB gzipped. React hooks (useCachedMedia, useCachedVideo).
                             Peer dep on media-cache-core.

media-cache-react-native  ← ~5KB gzipped. React Native storage + networking adapters.
                             Peer dep on media-cache-core.

media-cache-node          ← ~2KB gzipped. Node.js filesystem + http adapters.
                             Peer dep on media-cache-core.
```

### Future Framework Packages

The architecture is intentionally designed so that **`media-cache-core` is framework-agnostic**. The React and React Native packages are just thin binding layers — hooks, context providers, and platform adapters — on top of the core engine. This same pattern makes it straightforward to add first-class support for other frameworks and platforms in the future:

```
media-cache-vue           ← Vue 3 composables (useCachedMedia, useCachedVideo).
                             Peer dep on media-cache-core.

media-cache-svelte        ← Svelte stores / runes integration.
                             Peer dep on media-cache-core.

media-cache-solid         ← SolidJS signals integration.
                             Peer dep on media-cache-core.

media-cache-flutter       ← Dart/Flutter bridge via platform channels.
                             Wraps media-cache-core or re-implements the protocol.

media-cache-angular       ← Angular services + injectable cache providers.
                             Peer dep on media-cache-core.
```

Each new framework package follows the same contract: import `media-cache-core`, wire up framework-specific reactivity primitives (hooks, composables, signals, stores), and provide platform adapters where necessary. Zero changes to core needed. The monorepo structure makes adding a new `packages/vue/` or `packages/svelte/` folder trivial — it slots right into the existing build pipeline, CI, and Changesets release flow.

For non-JS platforms like Flutter (Dart) or native iOS/Android (Swift/Kotlin), the integration path is either:
1. **Bridge approach** — Use platform channels / FFI to call the JS core running in a JS engine (Hermes, JSC, V8).
2. **Protocol re-implementation** — Port the cache protocol (strategies, eviction, storage interface) natively with interop at the cache-key and manifest level.

Optional add-on modules (import only what you need):

```
media-cache-core/hls          ← HLS manifest parser + segment caching
media-cache-core/dash         ← DASH MPD parser + segment caching
media-cache-core/video        ← moov atom detection, keyframe index, codec helpers
media-cache-core/metrics      ← metrics collection + reporter integration
media-cache-core/integrity    ← SHA-256 hash verification
media-cache-react/adapters    ← HTML5 video adapter
media-cache-react-native/adapters  ← react-native-video + expo-video adapters
```

## Tree-Shaking

All exports use ES module named exports. Unused modules are eliminated by bundlers:

```javascript
// only pulls in core cache + React hooks (~11KB)
import { createMediaCache } from "media-cache-core"
import { useCachedMedia } from "media-cache-react"

// HLS, DASH, video codecs, metrics — NOT included in bundle
```

```javascript
// pulls in core + HLS + React hooks (~18KB)
import { createMediaCache } from "media-cache-core"
import { enableHLS } from "media-cache-core/hls"
import { useCachedVideo } from "media-cache-react"

const cache = createMediaCache({ plugins: [enableHLS()] })
```

## Plugin Architecture

Advanced features register via plugins:

```javascript
import { createMediaCache } from "media-cache-core"
import { hlsPlugin } from "media-cache-core/hls"
import { dashPlugin } from "media-cache-core/dash"
import { metricsPlugin } from "media-cache-core/metrics"
import { integrityPlugin } from "media-cache-core/integrity"

const cache = createMediaCache({
  plugins: [
    hlsPlugin(),
    dashPlugin(),
    metricsPlugin({ reportInterval: 60_000 }),
    integrityPlugin({ algorithm: "sha256" })
  ]
})
```

Plugins hook into the cache lifecycle:

- `onBeforeRequest` — intercept before network request (HLS/DASH manifest parsing)
- `onAfterDownload` — post-process after download (integrity check)
- `onCacheHit` / `onCacheMiss` — record metrics
- `onEviction` — cleanup plugin state

## Bundle Size Targets

| Import | Approximate gzipped size |
|---|---|
| `media-cache-core` only | ~8KB |
| + `media-cache-react` | ~11KB |
| + `media-cache-react-native` | ~13KB |
| + HLS plugin | ~18KB |
| + DASH plugin | ~20KB |
| + metrics plugin | ~21KB |
| + all plugins | ~25KB |

For comparison: `react-native-fast-image` is ~12KB, `expo-image` is much larger (native binary). MediaCache core is competitive in size while doing significantly more.

---

# 30. Testing Strategy & Test Utilities

A caching library must be heavily tested — and must provide tools for consumers to test their own code against it.

## How MediaCache Is Tested

### Unit Tests

Every module has isolated unit tests:

- Cache strategies (cache-first, network-first, stale-while-revalidate, etc.)
- Eviction policies (LRU, TTL, size-based, combined)
- Cache key generation and normalization
- Range merging and gap detection
- Metadata serialization/deserialization
- Priority queue ordering
- Deduplication registry
- Checksum computation

### Integration Tests

End-to-end tests with real (or simulated) storage backends:

- IndexedDB (browser, via jsdom or real browser)
- Filesystem (Node.js)
- Memory adapter (all platforms)
- react-native-fs (mocked or real device)

### Network Simulation Tests

- Interrupted downloads → verify resume
- Slow connections → verify timeout + retry
- 206 Partial Content → verify range caching
- 304 Not Modified → verify revalidation
- CORS errors → verify error handling
- Connection drops mid-download → verify partial file cleanup

### Platform Tests

- React hook tests (React Testing Library)
- React Native adapter tests (on real devices via Detox or Appium)
- SSR passthrough tests (Next.js, Remix)
- Service Worker tests (browser Cache API)

## Test Utilities for Consumers

MediaCache exports test helpers so developers can test their own components without real network or storage:

### In-Memory Cache (for tests)

```javascript
import { createTestCache } from "media-cache-core/testing"

const cache = createTestCache()

// pre-populate cache for specific test scenarios
cache.seed("https://cdn.example.com/hero.jpg", {
  data: Buffer.from("fake-image-data"),
  metadata: { size: 1024, contentType: "image/jpeg" }
})

// use in component tests
const { uri } = useCachedMedia("https://cdn.example.com/hero.jpg")
// → returns seeded data, no network request
```

### Mock Network Adapter

```javascript
import { createMockNetwork } from "media-cache-core/testing"

const network = createMockNetwork()

// simulate responses
network.onGet("https://cdn.example.com/video.mp4").respond({
  status: 200,
  headers: { "Content-Length": "1000000" },
  body: generateFakeVideoBytes(1_000_000)
})

// simulate failures
network.onGet("https://cdn.example.com/broken.mp4").fail(new Error("Network error"))

// simulate slow responses
network.onGet("https://cdn.example.com/slow.mp4").delay(5000).respond({ ... })

const cache = createMediaCache({
  request: network.fetch    // use mock instead of real fetch
})
```

### Cache State Assertions

```javascript
import { createTestCache } from "media-cache-core/testing"

const cache = createTestCache()

await cache.get("https://cdn.example.com/hero.jpg")

// assertions
expect(cache.hasEntry("https://cdn.example.com/hero.jpg")).toBe(true)
expect(cache.getEntryMetadata("https://cdn.example.com/hero.jpg").size).toBe(1024)
expect(cache.getDownloadCount()).toBe(1)
expect(cache.getHitCount()).toBe(0)    // first request was a miss
```

### React Hook Test Wrapper

```javascript
import { CacheProvider } from "media-cache-react/testing"
import { createTestCache } from "media-cache-core/testing"
import { renderHook } from "@testing-library/react-hooks"

const cache = createTestCache()
cache.seed("https://cdn.example.com/hero.jpg", { ... })

const { result } = renderHook(
  () => useCachedMedia("https://cdn.example.com/hero.jpg"),
  { wrapper: ({ children }) => <CacheProvider cache={cache}>{children}</CacheProvider> }
)

expect(result.current.uri).toBe("memory://hero_abc123.jpg")
expect(result.current.status).toBe("cached")
```

---

# 31. Native Platform Implementations (Optional)

For maximum performance, MediaCache supports **optional native modules** on Android and iOS that work independently alongside the JS layer.

## Architecture

```
┌─────────────────────────────────────┐
│         React Native App            │
├─────────────────────────────────────┤
│     media-cache-react-native        │  ← JS bindings + hooks
├──────────┬──────────────────────────┤
│  Bridge  │  (JSI / TurboModules)    │
├──────────┴──────────────────────────┤
│  media-cache-android (Kotlin)       │  ← standalone Android library
│  media-cache-ios (Swift)            │  ← standalone iOS library
└─────────────────────────────────────┘
```

## Why Native?

JS-only caching works but has limits:

| Concern | JS-only | Native |
|---|---|---|
| Background downloads | limited (app suspend kills tasks) | OS-managed, survives background |
| Download speed | single-threaded JS bridge | parallel native threads |
| Disk I/O | async bridge overhead | direct filesystem access |
| Range request stitching | manual in JS | native stream APIs |
| Large file handling | memory pressure in JS | native memory management |
| Video streaming | relies on RN player URI | can intercept at player level |

## Android Native Library (`media-cache-android`)

Standalone Kotlin library, usable in **any Android app** (not just React Native).

Features:

- `OkHttp` interceptor for transparent caching
- `WorkManager` for background / retry downloads
- Range-aware partial file caching
- LRU disk cache with configurable size
- Connectivity-aware retry via `ConnectivityManager`
- Signed URL refresh callback support
- Kotlin coroutines for async operations

```kotlin
val cache = MediaCache.Builder(context)
    .maxSize(2.GB)
    .storage(CacheStorage.INTERNAL)
    .retryOnReconnect(true)
    .build()

val uri = cache.get("https://cdn.example.com/video.mp4")
```

## iOS Native Library (`media-cache-ios`)

Standalone Swift library, usable in **any iOS/macOS app** (not just React Native).

Features:

- `URLSession` background download support
- `AVAssetResourceLoaderDelegate` for video stream interception
- Range-aware partial file caching
- LRU disk cache with configurable size
- `NWPathMonitor` for connectivity-aware retry
- Signed URL refresh callback support
- Swift concurrency (`async/await`)

```swift
let cache = MediaCache(
    maxSize: .gigabytes(2),
    storage: .cacheDirectory
)

let url = try await cache.get("https://cdn.example.com/video.mp4")
```

## React Native Bridge

The React Native package detects native modules at runtime:

```javascript
import { createMediaCache } from "media-cache-react-native"

const cache = createMediaCache({
  preferNative: true   // auto-detect + use native if available
})
```

Detection logic:

```
native module available?
├── yes → use native Android/iOS implementation
└── no  → fall back to JS-only (react-native-fs + fetch)
```

## JS-Only Fallback (Always Available)

The JS-only implementation is the **default** and requires no native dependencies.

It works everywhere:

- React Native (without native modules)
- Expo (managed workflow)
- Web browsers
- Node.js

Trade-offs:

- No background downloads when app is suspended
- Slightly higher overhead for large files
- No native video stream interception
- Still fully functional for most use cases

## When to Use Each

| Scenario | Recommended |
|---|---|
| Expo managed workflow | JS-only |
| Simple image caching | JS-only |
| Video-heavy app (TikTok-style) | Native |
| Offline-first with large files | Native |
| Background sync required | Native |
| Web + React Native shared code | JS-only (universal) |
| Maximum performance on mobile | Native |
| Quick prototyping | JS-only |

---

# 32. Advanced Architecture Features

## Request Deduplication

Multiple components may request the same media simultaneously.

Without deduplication:

```
Component A → download video.mp4
Component B → download video.mp4
Component C → download video.mp4
```

Result: **3 downloads of the same file**.

MediaCache maintains an **in-flight request registry** (see Section 10). Only one network request occurs; all requesters receive the same result.

---

## Cross-Screen Cache Hydration (React Native)

React Native apps frequently navigate between screens.

Example:

- Home screen loads campaign images
- Campaign detail screen loads same images again

Without hydration:

- each screen re-requests the asset

With MediaCache:

- cache state persists across navigation
- memory cache can hydrate components instantly

```
Screen A loads image
  → cached in memory + disk
  → Screen B requests same image
  → immediate memory response
```

---

## Predictive Prefetch + Streaming Window (Netflix/TikTok-style)

Advanced architecture trick for video feeds:

- **Predictive prefetch**: pre-download next N items in a feed
- **Streaming window caching**: cache only the segments likely to be watched soon

Example:

1. User watches video #3
2. Preload first few MB of video #4 and #5
3. Only cache necessary byte ranges to save storage
4. Evict older, watched segments automatically

Benefits:

- Seamless scrollable video feeds
- Low bandwidth consumption
- Instant playback for predicted videos
- Works well for **TikTok-style infinite scroll**


---

# Part VIII — Reference & Positioning

---

# 33. Offline Mode

The cache layer allows apps to run **offline-first**.

Example behaviour:

```
network unavailable
  → return cached file
  → or error if unavailable
```

## Cache Strategies in Offline Mode

| Strategy | Offline behaviour |
|---|---|
| `cache-first` | Returns cached file. No network attempt. |
| `network-first` | Network fails → falls back to cache if available. |
| `stale-while-revalidate` | Returns cached file immediately. Background revalidation fails silently. |
| `cache-only` | Always returns cache. Identical to cache-first. |
| `network-only` | Fails. No cache fallback. |

## Offline Detection

MediaCache detects offline state and adjusts behaviour automatically:

```javascript
createMediaCache({
  offlineMode: {
    fallbackToCache: true,      // always try cache when offline (default: true)
    queueForSync: true          // queue failed requests for retry when online
  }
})
```

---

# 34. Example Usage

Basic example:

```javascript
const cache = createMediaCache({
  storage: "filesystem",
  maxCacheSize: "2GB",
  cleanupInterval: 3600
})

const uri = await cache.get(url)
```

Example with policy:

```javascript
await cache.get(url, {
  strategy: "stale-while-revalidate",
  ttl: 86400
})
```

Example with custom filename:

```javascript
await cache.get(url, {
  filename: "campaign-video.mp4"
})
```

Example privacy mode:

```javascript
await cache.get(url, {
  naming: "uuid"
})
```

Example with priority and tags:

```javascript
await cache.get(url, {
  priority: "high",
  tags: ["hero-images", "campaign-q4"]
})
```

---

# 35. Why This Library Would Be Valuable

Current ecosystem problems:

React Native caching libraries are:

- incomplete
- image-only
- platform-specific
- lack streaming support

A **general streaming cache layer** would solve:

- video playback optimization
- signed URL caching
- offline apps
- kiosks
- low bandwidth apps

## Future Features

### CDN-style prefetching

```javascript
cache.prefetch(url)
```

### Priority downloads

- high
- normal
- background

### Download progress hooks

```javascript
useDownloadProgress(url)
```

### React Native background downloads

Using native OS download services.

### Peer caching

Devices share media locally via:

- Bluetooth
- LAN

Useful for kiosk clusters.

---

# 36. Cache-Transparent URI Scheme & Debug Overlay (Post-v1)

> **Note**: This is a post-v1 exploration idea. It's included here as a north-star concept that could differentiate MediaCache once the core library is proven.

If designed right, this library could become a **universal media proxy**.

Instead of:

```html
<Image src="https://server/file.jpg" />
```

Developers would use:

```html
<Image src="cache://https://server/file.jpg" />
```

The library intercepts the request and handles:

- network
- streaming
- caching
- validation

This would enable **drop-in automatic caching for most apps**.

### Visual Cache Priority (Debug Tool Concept)

A companion React Native debug overlay that visualises cache state in real-time:

- Colour-coded borders around cached images (green = cached, yellow = downloading, red = failed)
- Tap any media element to see its cache metadata (size, TTL, strategy, age)
- Priority queue visualisation showing download order

This would be a separate package (`media-cache-devtools`) and only included in development builds.

**Again — this is post-v1.** The v1 focus is on getting the core cache engine right. Note that **prefetching** (`cache.prefetch()`) is part of the core v1 implementation — see §17 (Smart Prefetch & Pause-Aware Downloading). The `cache://` URI scheme described above is the aspirational layer on top.


---

# 37. Competitive Landscape — How MediaCache Compares to What Exists

There is no library today that does what MediaCache proposes. The existing ecosystem is **fragmented by media type, platform, and abstraction level**. Every solution solves a piece of the puzzle — none assembles it.

---

## The Current Landscape at a Glance

```
                         Image          Video          Files          HTTP/Data
                     ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────┐
React Native         │FastImage │  │ (nothing) │  │blob-util │  │ (nothing) │
                     │expo-image│  │           │  │expo-fs   │  │           │
                     └──────────┘  └──────────┘  └──────────┘  └──────────┘
Web (JS)             │ browser  │  │ (nothing) │  │Cache API │  │SWR/RQuery│
                     │ next/img │  │           │  │Workbox   │  │axios     │
                     └──────────┘  └──────────┘  └──────────┘  └──────────┘
Android (Native)     │ Glide    │  │ ExoPlayer │  │ OkHttp   │  │ Retrofit │
                     │ Coil     │  │ cache     │  │ cache    │  │          │
                     └──────────┘  └──────────┘  └──────────┘  └──────────┘
iOS (Native)         │SDWebImage│  │ (manual)  │  │URLCache  │  │Alamofire │
                     │Kingfisher│  │           │  │          │  │          │
                     └──────────┘  └──────────┘  └──────────┘  └──────────┘

MediaCache         │ all      │  │ all       │  │ all      │  │ all      │
(proposed)           │ platforms│  │ platforms  │  │ platforms│  │ platforms│
                     └──────────┘  └──────────┘  └──────────┘  └──────────┘
```

---

## Image Caching Libraries

### react-native-fast-image (React Native)

**What it is**: Drop-in `<Image>` replacement backed by Glide (Android) and SDWebImage (iOS).

**What it does well**: Aggressive disk + memory caching, priority queues, auth headers, preload API, GIF support.

**What it doesn't do**: Only images — no video, no audio, no arbitrary files. React Native only. No eviction control. **Unmaintained** — last publish 3+ years ago.

**How MediaCache differs**: MediaCache doesn't replace the image component — it sits _below_ it, providing a local URI. You can use FastImage _with_ MediaCache.

---

### expo-image (React Native + Web)

**What it is**: Modern cross-platform image component by Expo, backed by SDWebImage (iOS) and Glide-like decoding (Android).

**What it does well**: Blurhash + thumbhash placeholders, transition animations, disk + memory cache policies, prefetch API, web support.

**What it doesn't do**: Only images. No cache strategies (cache-first, network-first, stale-while-revalidate). No byte-range caching. No background download queues. No Node.js support.

**How MediaCache differs**: expo-image is an _image component with caching built in_. MediaCache is a _cache layer that serves any component_.

---

### SDWebImage (iOS) / Glide (Android) / Kingfisher / Coil

The gold-standard native image loading libraries. Most RN image libraries are wrappers around these. Image-only, platform-specific. No video, audio, files, cross-platform, or JS API.

---

## Video Caching Libraries

### The short answer: there aren't any good ones

This is the biggest gap in the ecosystem and the primary motivation for MediaCache.

**React Native**: There is **no dedicated video caching library**. People use `react-native-blob-util` to download the full file, then point `react-native-video` at the local path. No streaming, no partial caching, no range requests.

**Web**: The browser's HTTP cache handles video to some extent, but there's no JS library that provides smart byte-range caching, prefetch windows, or offline video access.

**ExoPlayer (Android)**: The one exception. `CacheDataSourceFactory` enables LRU disk cache, byte-range caching, background pre-caching. But it's Android-only, Kotlin-only, and tightly coupled to ExoPlayer.

**AVPlayer (iOS)**: No built-in cache. Requires custom `AVAssetResourceLoaderDelegate` implementation.

**This is MediaCache's strongest unique value proposition.** Nobody has built a cross-platform, pluggable video cache with streaming support.

---

## File Download / Filesystem Libraries

### react-native-blob-util (React Native)

**What it is**: Swiss Army knife for file operations in React Native. 636K weekly downloads.

**What it does well**: Download files with progress, upload files, file stream API, session-based cache management, Android Download Manager integration.

**What it doesn't do**: No intelligent caching — it's download + filesystem, not cache. No strategies, no eviction, no deduplication, no prefetch, no cross-platform.

**How MediaCache differs**: `blob-util` is _plumbing_. MediaCache is _intelligence on top of plumbing_. MediaCache could use `blob-util` as its networking + storage backend on React Native.

---

### Service Worker Cache API / Workbox (Web)

**What Workbox provides**: Cache strategies (CacheFirst, NetworkFirst, StaleWhileRevalidate, CacheOnly, NetworkOnly), expiration plugin, background sync, range requests plugin, precaching, cacheable-response filtering, broadcast-update notifications, stream concatenation.

**What it doesn't do**: Web only (Service Worker context). No React Native, no Node.js. No video-specific intelligence. No player integration. No React hooks. No download progress. No priority queues. No cache budgets.

**How MediaCache compares**: Workbox is the closest existing thing to MediaCache's strategy layer — but only on web, and only at the HTTP-response level. MediaCache extends this to all platforms and adds media-specific intelligence. See **§38 — Workbox Analysis** for a thorough comparison and the design patterns we take inspiration from.

---

## HTTP / Data Caching Libraries

### TanStack Query / SWR

Data fetching + caching for React. They cache JSON responses in memory. No binary data, no file downloads, no streaming, no media playback. Zero overlap.

---

## The Comparison Matrix

| Capability | FastImage | expo-image | blob-util | ExoPlayer cache | Workbox | TanStack Query | **MediaCache** |
|---|---|---|---|---|---|---|---|
| **Image caching** | Yes | Yes | Manual | No | Yes | No | Yes |
| **Video streaming cache** | No | No | No | Yes | Partial | No | **Yes** |
| **Audio caching** | No | No | Manual | Yes | Yes | No | Yes |
| **Arbitrary file cache** | No | No | Manual | No | Yes | No | Yes |
| **Cache strategies** | Basic | Basic | None | LRU | **5 strategies** | Stale time | **5 strategies** |
| **Byte-range caching** | No | No | No | Yes | Plugin | No | **Yes** |
| **Eviction (LRU/TTL/size)** | Delegated | Size only | None | LRU + size | Entries + age | TTL (memory) | **LRU + TTL + size** |
| **Prefetch** | Yes | Yes | No | Yes | Yes | Prefetch query | **Yes** |
| **Background download** | No | No | Yes | Yes | Sync | No | **Yes** |
| **Download progress** | No | Yes | Yes | No | No | No | **Yes** |
| **Offline-first** | Partial | Partial | No | Yes | Yes | Persist plugin | **Yes** |
| **Deduplication** | No | No | No | Yes | Yes | Yes | **Yes** |
| **Pluggable storage** | No | No | No | No | No | Persist adapter | **Yes** |
| **Pluggable networking** | No | No | No | No | No | Custom fetcher | **Yes** |
| **Player integration** | N/A | N/A | No | Tight | No | No | **Adapter pattern** |
| **React hooks** | Component | Component | No | No | No | Yes | **Yes** |
| **React Native** | Yes | Yes | Yes | No | No | Yes | **Yes** |
| **Web** | No | Yes | No | No | Yes | Yes | **Yes** |
| **Node.js** | No | No | No | No | No | Yes | **Yes** |
| **Android native** | No | No | No | Yes | No | No | **Optional** |
| **iOS native** | No | No | No | No | No | No | **Optional** |
| **Tree-shakeable** | No | No | No | No | Yes | Yes | **Yes** |
| **Test utilities** | No | No | No | No | No | Yes | **Yes** |
| **Metrics built-in** | No | No | No | No | No | DevTools | **Yes** |

---

## What Nobody Has Built

The gap becomes obvious when you look at what a media-heavy React Native app needs today:

```
Current approach (5+ libraries stitched together):

images:     expo-image (component + its own cache)
video:      react-native-video + react-native-blob-util (manual download-then-play)
audio:      expo-av + manual file management
files:      react-native-blob-util or expo-file-system
prefetch:   custom logic per media type
offline:    custom logic per media type
eviction:   hope for the best

Each has its own cache, own storage, own eviction, own API.
Total disk usage? Unknown. Priority between media types? None.
Shared cache across screens? Build it yourself.
```

```
MediaCache approach (1 library):

all media:  cache.get(url) → local URI → pass to any component
prefetch:   cache.prefetch([urls])
offline:    automatic (it's cached)
eviction:   single policy across all media
disk usage: one budget, one LRU, shared across everything

Image component, video player, audio player all receive local URIs.
They don't know (or care) they're using a cache. They just get fast local files.
```

---

## Where Existing Libraries Are Better

MediaCache isn't better at everything. Existing solutions win in specific areas:

| Area | Better solution | Why |
|---|---|---|
| **Image rendering** | expo-image, FastImage | Blurhash, transitions, resize, decode pipeline |
| **Image format optimization** | next/image, Cloudinary | Server-side format conversion, CDN optimization |
| **Video playback** | ExoPlayer, AVPlayer | Actual playback engine — MediaCache feeds bytes, doesn't decode |
| **Android video cache** | ExoPlayer CacheDataSourceFactory | Deeply integrated with ExoPlayer's media source pipeline |
| **Web HTTP caching** | Workbox | Battle-tested at Google scale, rich plugin ecosystem |
| **JSON/API data** | TanStack Query, SWR | Optimistic updates, pagination, infinite scroll |
| **Low-level file I/O** | react-native-blob-util | Upload, stream, file transform, Android Media Store |

**MediaCache's position**: It's the **orchestration layer** that sits between these specialized tools and provides a unified caching strategy across all media types and platforms. It doesn't replace your image component or your video player — it makes them faster by ensuring the data is already local.

---

## Positioning Summary

```
"What Workbox is for web assets, MediaCache is for media — on every platform."
```

- From **Workbox** (inspiration): plugin lifecycle hooks, strategy-as-class pattern, versioned manifests
- From **ExoPlayer cache**: byte-range caching, streaming, video intelligence
- From **expo-image**: prefetch, cache policies, developer experience
- From **react-native-blob-util**: download progress, background download, file management
- **New**: unified cross-platform API, pluggable everything, player adapter pattern, moov atom handling, tiered event system, modular plugins, test utilities, metrics built-in

What doesn't exist today: a single library that caches images, video, audio, and files with intelligent strategies, works on web + React Native + Node.js, integrates with video players via adapters, and provides a React hook API.

That's MediaCache.

---

# 38. Workbox Analysis — Design Inspiration Reference

Workbox is the most mature caching library in the JS ecosystem. MediaCache will **not** use it, depend on it, or coexist with it — but there are specific design patterns worth studying and adapting. This section documents what was learned and what to take away.

> **Decision**: Workbox is **inspiration only**. No dependency, no integration, no side-by-side.

---

## What Workbox Is (and Isn't)

Workbox is a set of **modular libraries for Service Worker development**, maintained by the Chrome DevRel team at Google. It simplifies the most common Service Worker patterns: routing, caching strategies, background sync, precaching, and range requests.

**Fundamental constraint**: Workbox runs **exclusively inside a Service Worker**. It intercepts `fetch` events and controls how responses are cached and served. It cannot run in the main thread, in React Native, in Node.js, or outside the browser.

### Workbox Module Map

| Module | Purpose | Inspiration Value |
|---|---|---|
| `workbox-strategies` | 5 cache strategies (CacheFirst, NetworkFirst, StaleWhileRevalidate, CacheOnly, NetworkOnly) | **High** — identical strategy names, clean class-per-strategy pattern |
| `workbox-range-requests` | Serve byte ranges from cached full responses | **Low** — fundamentally different approach (slices full cached responses, can't do sparse/progressive) |
| `workbox-streams` | Concatenate multiple sources into a single ReadableStream response | **Low** — response composition, not download streaming |
| `workbox-expiration` | maxEntries + maxAgeSeconds with LRU-like eviction (uses IndexedDB for timestamps) | **Medium** — clean API, but too simple for media (no size-based budget) |
| `workbox-cacheable-response` | Filter which responses get cached by status code / headers | **Low** — trivial logic |
| `workbox-background-sync` | Queue failed requests in IndexedDB, replay on `sync` event | **Low** — solves POST retry, not download resume |
| `workbox-precaching` | Pre-populate cache with versioned assets during SW install | **Medium** — versioned manifest concept |
| `workbox-routing` | URL pattern matching to route fetch events to strategies | **Medium** — clean matcher pattern |
| `workbox-broadcast-update` | Notify the main thread when a cached response is updated | **Medium** — BroadcastChannel notification pattern |
| `workbox-window` | Main-thread helper for SW registration and lifecycle events | **Low** |

---

## Why Workbox Is Not a Fit

### 1. Abstraction Mismatch

Workbox caches HTTP `Response` objects via the Cache API. MediaCache needs to cache byte ranges, sparse file maps, metadata, and arbitrary binary data. The abstraction levels are fundamentally different — wrapping MediaCache around Workbox would be like building a database on top of a key-value cache.

### 2. Platform Lock-in

Workbox requires a Service Worker → browser only. MediaCache needs React Native, Node.js, and main-thread web operation. A Workbox dependency eliminates 2 of 3 target platforms.

### 3. Media Ignorance

Workbox's own docs for serving cached audio/video reveal the limitation: _"Caching the media asset as it's streamed at runtime won't work, as only partial content is fetched from the network during playback."_ You must **precache the entire file** before range requests work. For a 2GB video, non-starter.

### 4. Range Requests — Fundamentally Different Problem

**Workbox**: Slices an **already-cached full Response** by Range header → `206`. Read-time optimization only.

**MediaCache**: Downloads and caches **partial byte ranges incrementally**. Tracks sparse byte maps. Serves what's available, fetches what's missing. The file is never required to be fully cached.

```
Workbox:       [full file in cache] → slice on read → 206
MediaCache:  [0-500KB, 1MB-1.5MB] → serve cached ranges, fetch gaps → progressive fill
```

### 5. Plugin Model Mismatch

Workbox plugins: `fetch → cache → respond` lifecycle.
MediaCache plugins: `download → parse → transform → cache → stream-to-player` lifecycle. The hooks don't align.

---

## What to Take Inspiration From

### ✅ Plugin Lifecycle Hook Pattern

Workbox's 12-hook plugin system is its best design contribution:

```
requestWillFetch     → mutate request before network
fetchDidSucceed      → inspect successful response
fetchDidFail         → react to network failure
cacheKeyWillBeUsed   → transform cache key
cachedResponseWillBeUsed → filter/transform cached response
cacheWillUpdate      → filter before cache write
cacheDidUpdate       → react after cache write
handlerWillStart     → before strategy starts
handlerWillRespond   → before strategy returns response
handlerDidRespond    → after response sent
handlerDidComplete   → after all work done
handlerDidError      → fallback when strategy fails
```

**Takeaway for MediaCache**: Adopt a similar hook-based plugin architecture, but mapped to our lifecycle:

```
downloadWillStart    → mutate request, set priority, check quota
downloadDidProgress  → progress reporting, bandwidth tracking
downloadDidComplete  → integrity check, metadata extraction
downloadDidFail      → retry logic, fallback strategy
cacheKeyWillResolve  → transform/normalize cache key
cacheWillWrite       → filter, transform, split into byte ranges
cacheDidWrite        → trigger prefetch of next item, update metrics
cacheWillEvict       → custom eviction logic, protect pinned items
streamWillStart      → player adapter setup, codec check
streamDidProvide     → buffer level tracking, quality metrics
handlerDidError      → fallback to lower quality, offline placeholder
```

This is the single most valuable design pattern from Workbox.

### ✅ Strategy-as-Class Pattern

Each strategy is a standalone class with a `handle()` method. Clean, testable, extensible:

```ts
// Workbox pattern (inspiration)
class CacheFirst extends Strategy {
  async _handle(request, handler) { ... }
}

// MediaCache adaptation
class CacheFirstStrategy implements MediaStrategy {
  async resolve(key: string, options: ResolveOptions): Promise<CacheResult> { ... }
}
```

### ✅ StrategyHandler — Scoped Context per Request

Workbox creates a `StrategyHandler` per request that provides scoped methods (`fetch`, `cacheMatch`, `cachePut`, `fetchAndCachePut`). This keeps strategy logic clean and testable.

**Takeaway**: MediaCache should create a per-request context object that provides `download()`, `cacheRead()`, `cacheWrite()`, `streamTo()` — scoped to the current operation with automatic cleanup.

### ✅ Broadcast Update Pattern

`workbox-broadcast-update` uses `BroadcastChannel` to notify the main thread when a cached response changes. Simple, decoupled.

**Takeaway**: If MediaCache ever uses a Service Worker or Web Worker for background operations, use `BroadcastChannel` or `postMessage` for cache-state notifications rather than polling.

### ✅ Versioned Precache Manifests

Workbox precaching uses `{ url, revision }` pairs to know when cached content is stale. Smart approach for cache invalidation without relying on HTTP headers.

**Takeaway**: MediaCache's cache invalidation could support an optional content-hash-based revision check, especially for HLS/DASH manifests that change without URL changes.

---

## Workbox Feature-by-Feature Disposition

| Workbox Feature | MediaCache Position | Rationale |
|---|---|---|
| Strategy class pattern | **Take inspiration** | Clean per-strategy classes with `handle()`. Adapt for byte-level resolution. |
| Plugin lifecycle hooks | **Take inspiration** | Best part of Workbox. Adapt hooks to download→cache→stream lifecycle. |
| `StrategyHandler` scoped context | **Take inspiration** | Per-request context object. Adapt for MediaCache operations. |
| BroadcastChannel notifications | **Take inspiration** | Useful pattern if we use workers. Implement directly, not via Workbox. |
| Versioned cache manifests | **Take inspiration** | Content-hash invalidation. Useful for HLS/DASH manifest caching. |
| Range request slicing | **Don't use** | Workbox slices full cached responses. We do sparse progressive caching. Fundamentally different. |
| Stream concatenation | **Don't use** | Response composition ≠ download streaming. Different problem. |
| Expiration (count + TTL) | **Don't use** | Too simple. We need size-based budgets, per-type priorities, memory pressure. |
| Background sync | **Don't use** | Solves POST retry, not download resume. We have our own retry/resume. |
| Routing/URL matching | **Don't use** | Web-only SW concept. MediaCache uses explicit `cache.get(url)` calls. |

---

## Service Workers — Benefits and Drawbacks for MediaCache

Workbox is built entirely on Service Workers. Even though we won't use Workbox, the question remains: **should MediaCache itself use a Service Worker on web?**

### Benefits of a Service Worker

**1. Off-main-thread network and cache I/O**
The biggest potential win. A Service Worker runs on its own thread. All `fetch()` calls, Cache API reads/writes, and IndexedDB operations happen **without blocking the main thread**. For a media-heavy page doing simultaneous downloads, cache lookups, and eviction calculations, this is significant.

However: `fetch()` initiated from the main thread already runs off-thread at the browser level. The SW intercepts it, but the actual network I/O was never on the main thread anyway. What the SW *does* offload is the **cache decision logic** — the strategy evaluation, cache reads, cache writes. For simple cache-first checks this is negligible. For complex operations (sparse byte-map lookups, IndexedDB metadata queries, integrity hashing) it could matter.

**2. Transparent interception**
A SW can intercept requests from `<video src="...">` and `<audio src="...">` elements **without the app rewriting URLs**. Without a SW, MediaCache must provide blob URLs or use `MediaSource` to feed cached bytes to players. With a SW, the player can use the original URL and the SW serves cached bytes transparently.

This is genuinely useful — it simplifies the player integration story on web. No blob URL lifecycle management, no `MediaSource` complexity, no `URL.createObjectURL` / `URL.revokeObjectURL` dance.

**3. Background operation**
A SW can continue running briefly after the page is closed (during the `waitUntil` window). This allows completing in-progress cache writes even if the user navigates away. Without a SW, an in-progress download is aborted when the page unloads.

**4. Shared across tabs**
A single SW instance serves all tabs on the same origin. Cache state is automatically shared — if Tab A downloads a video, Tab B can serve it from cache immediately. Without a SW, each tab would need its own MediaCache instance sharing state via IndexedDB (which works, but requires coordination).

### Drawbacks of a Service Worker

**1. Lifecycle complexity**
Service Workers have a notoriously complex lifecycle: `install → waiting → activate → fetch`. Updates require the new SW to wait until all tabs using the old one are closed (unless you `skipWaiting`). Cache versioning between SW versions is error-prone. This is **the** biggest source of bugs in PWAs.

For a library like MediaCache, forcing users to manage a SW lifecycle just to cache media is a significant adoption barrier. Many apps don't want or need a SW.

**2. Registration requirement**
The SW must be registered before it can intercept requests. On first page load, there's no SW — all requests go straight to the network. The SW only starts intercepting on subsequent navigations. This means first-visit caching doesn't benefit from SW interception.

**3. Scope restrictions**
A SW can only intercept requests from pages within its scope (URL path). A SW registered at `/app/` can't intercept requests from `/`. This can cause surprises if media URLs are on CDN subdomains (SW can't intercept cross-origin fetches unless the SW is registered on that origin).

**4. No React Native, no Node.js**
This is the killer constraint. A SW-based architecture is web-only. Any code that runs in the SW can't be shared with React Native or Node.js. This means either:
- Duplicating all caching logic (main-thread version + SW version), or
- Running everything on main thread and losing SW benefits

Both options are worse than a single main-thread-first architecture that works everywhere.

**5. Debugging difficulty**
SW code is harder to debug than main-thread code. Chrome DevTools has SW-specific panels, but breakpoints, console logs, and state inspection are split across threads. Errors in SW fetch handlers can silently break page loading with no visible error in the main console.

**6. Storage API differences**
Inside a SW, you have access to Cache API and IndexedDB but **not** localStorage, sessionStorage, or DOM APIs. If MediaCache uses any DOM-dependent patterns (like reading `navigator.connection` for bandwidth adaptation), those must be communicated from the main thread via `postMessage`.

**7. Extra network hop**
When a SW intercepts a fetch, it adds latency: `main thread → SW thread → (cache check or network) → SW thread → main thread`. For cache hits this adds ~1-5ms. For small images this overhead can exceed the benefit. For large media files the overhead is negligible relative to download time.

**8. Cache API stores Response objects**
The Cache API (the native storage available in SWs) stores `Request → Response` pairs. It doesn't support storing arbitrary byte ranges, sparse file maps, or non-HTTP data. For MediaCache's byte-range caching, we'd still need IndexedDB inside the SW — at which point the Cache API provides no benefit over IndexedDB from the main thread.

### Verdict: No Service Worker Dependency

MediaCache should **not** require or default to a Service Worker. The architecture should be:

```
Default: Main thread only
  ├── Works on web, React Native, Node.js
  ├── Uses IndexedDB (web) or filesystem (RN/Node) directly
  ├── Provides blob URLs or MediaSource for player integration
  └── Zero registration, zero lifecycle complexity

Future (optional, web only): SW module as an enhancement
  ├── Transparent interception (no blob URL rewriting)
  ├── Off-thread cache operations for complex scenarios
  ├── Tab-shared cache state
  └── Opt-in, not default
```

The main-thread-first approach ensures:
- **Cross-platform parity** — same code path on web, React Native, Node.js
- **Zero setup** — no SW registration needed, works on first page load
- **Simple debugging** — all code in one thread, standard DevTools
- **No lifecycle surprises** — no install/activate/waiting states

The transparent-interception benefit of SWs is real, but the cost (platform lock-in, lifecycle complexity, debugging difficulty, no first-visit benefit) outweighs it for a cross-platform library. Blob URLs and `MediaSource` are adequate for player integration on web.

---

## Summary

**Workbox is excellent at what it does** — making Service Worker development easier for web applications. It's battle-tested, modular, and well-maintained.

**Workbox is not for MediaCache** — not as a dependency, not side-by-side, not as a foundation. The abstraction levels don't match, the platform constraints conflict, and the media-specific requirements (sparse byte-range caching, progressive streaming, player integration) are outside Workbox's design scope entirely.

**What we take from it**:
- Plugin lifecycle hook architecture (the best pattern in Workbox)
- Strategy-as-class design with scoped per-request context
- BroadcastChannel notification pattern (for future worker-based optimizations)
- Versioned manifest concept (for HLS/DASH cache invalidation)

**Service Workers**: useful concept, wrong default for a cross-platform library. MediaCache runs on main thread first, everywhere. SW-based enhancement is a possible future optimization for web-only scenarios, not a core architectural choice.

**Tagline**: Rather than "Workbox for all platforms", the accurate positioning is: **"What Workbox is for web assets, MediaCache is for media — on every platform. Inspired by Workbox's plugin architecture, implemented from scratch for byte-level media intelligence."**
