# MediaCache — Follow-Up Instructions (Session 2)

These are follow-up tasks for the MediaCache project. The initial implementation is complete — this session addresses gaps, refinements, expanded platform support, and a comprehensive test project.

Read the design specification (`media-cache-design.md`) and the existing codebase before proceeding.

---

## 1. Cache-and-Play (Simultaneous Streaming + Caching)

Verify and ensure the library supports **cache-and-play**: the ability to start playing media immediately while simultaneously writing it to cache. The stream should fork — one branch goes to the player, one branch goes to storage. Future playback should serve entirely from cache.

If this is not yet implemented, implement it. If it is, show where in the code this happens and confirm it works for both browser and React Native.

---

## 2. Per-Platform Storage Configuration in React Native

React Native can target **Android**, **iOS**, **Web** (via react-native-web), and **desktop** (macOS, Windows).

Each platform may need a **different storage backend**:

- **Android / iOS**: RNFS (filesystem)
- **Web**: IndexedDB (or Cache API)
- **macOS / Windows**: Filesystem (different paths)

The library should allow configuring **different storage adapters per platform** within a single React Native project. Example API shape:

```typescript
createMediaCache({
  storage: {
    native: { adapter: "rnfs", location: "cache" },      // Android + iOS
    web: { adapter: "indexeddb" },                         // react-native-web
    desktop: { adapter: "filesystem", basePath: "..." },   // macOS / Windows
  }
})
```

The library should detect the current platform and use the appropriate adapter automatically.

---

## 3. Cache Synchronisation — External File Deletion

Files in the cache may be deleted outside the library's knowledge — by the OS (cache clearing), by the user, or by other processes. The cache index can become stale.

Implement **cache synchronisation** that reconciles the index with actual storage:

- **On startup**: Optionally verify that all indexed files still exist on disk/storage.
- **Manual trigger**: `cache.sync()` — re-scan storage and remove orphaned index entries.
- **Periodic**: Configurable interval to run sync automatically.

All sync behaviour should be **configurable and disableable**:

```typescript
createMediaCache({
  sync: {
    onStartup: true,           // run sync when cache initialises (default: false)
    periodic: true,            // enable periodic sync (default: false)
    intervalMs: 60_000,        // sync every 60 seconds (only if periodic: true)
    enabled: true,             // master switch — set false to disable all sync
  }
})
```

- `enabled: false` disables all automatic sync (startup + periodic). Manual `cache.sync()` still works.
- `onStartup: true` runs a full sync when `createMediaCache()` initialises. This adds startup latency so it should be opt-in.
- `periodic: true` + `intervalMs` controls the background sync interval. Reasonable default if enabled: 5 minutes.
- All options are optional — sensible defaults should apply if omitted.

When a file is missing from storage but present in the index, remove the index entry and emit an event (`cacheSyncOrphaned`). When files exist on disk but are not in the index (truly orphaned files), optionally clean them up too (configurable: `sync.removeOrphanedFiles: true`).

---

## 4. Index Storage — Persistence and Configurability

The cache index (metadata about all cached items) must be **persisted to storage** — not just held in memory. If the app restarts, the index must survive.

Allow the user to **choose where the index is stored**. Good candidates for key/value metadata:

- **MMKV** (fast, synchronous, React Native)
- **AsyncStorage** (React Native)
- **IndexedDB** (browser)
- **localStorage** (browser, small caches only)
- **Filesystem JSON** (Node)

The index storage should use the same pluggable adapter pattern as the main file storage, but optimised for key/value metadata rather than large binary files.

```typescript
createMediaCache({
  storage: { adapter: "rnfs", location: "cache" },
  indexStorage: { adapter: "mmkv" }    // separate from file storage
})
```

---

## 5. Additional Storage Adapters

Implement a storage adapter for **react-native-blob-util** (`https://www.npmjs.com/package/react-native-blob-util`).

This is a popular alternative to RNFS in React Native with good support for:

- File downloads with progress
- File system access
- Blob/binary handling

Implement it as a pluggable `StorageAdapter` so users can choose it instead of RNFS.

---

## 6. Comprehensive Test Project

Create a **full test project** that demonstrates and tests every feature of MediaCache.

### Structure

The test project should include:

- **A test server** — serves media files (images, videos, audio, documents), supports range requests, simulates signed URLs (similar to S3 pre-signed URLs but without depending on S3), supports configurable latency/error simulation
- **React Native client** — tested on Android, iOS, and Web (react-native-web)
- **React (web) client** — standalone React app
- **Node client** — CLI/script demonstrating Node usage

### Requirements

- The app should be **fully functional** — a user should be able to explore it and interact with all caching functionality: streaming, cache-and-play, diagnostics, state inspection, eviction controls, offline mode, prefetching, buffer visualisation, etc.
- **Signed URL simulation**: The test server should issue time-limited signed URLs (JWT or HMAC-based) that expire, requiring the client to resolve fresh URLs — mimicking S3 pre-signed URL behaviour without depending on AWS.
- **Automated integration tests**: Use **Playwright** (for browser/web tests) and appropriate mobile testing tools. Tests should cover every feature end-to-end.
- Demonstrate: cache hits/misses, eviction, range caching, streaming, signed URL refresh, offline mode, concurrent deduplication, priority queue, cache sync, integrity verification, event system, state manager integration.

---

## 7. Separate Cache Key from URL

Ensure the user can provide a **custom cache key** that is separate from the URL.

This is critical for signed URLs where the URL changes on every request (due to signature/expiry params) but the underlying resource is the same. The key should remain stable while the URL may vary.

```typescript
cache.get(url, {
  cacheKey: "products/hero-image.jpg"    // stable key
})
```

If no `cacheKey` is provided, the URL should be used as the key by default. Clarify the relationship between `cacheKey`, `url`, and `filename` in the API.

---

## 8. Signed URL Flow Clarification

Clarify and implement the signed URL resolution flow:

- The **user provides**: a `cacheKey` (stable identifier) and a `resolveSignedUrl` function.
- The **user does NOT provide** the signed URL itself — it comes from `resolveSignedUrl`.
- The `resolveSignedUrl` function is called by the library when it needs a fresh URL (initial fetch, or when the previous signed URL has expired).

The `originalUrl` concept may not be needed — evaluate whether it serves a purpose. The flow should be:

```typescript
cache.get({
  cacheKey: "products/hero.jpg",
  resolveSignedUrl: async () => {
    const response = await fetch("/api/sign?file=products/hero.jpg")
    const { signedUrl, expiresAt } = await response.json()
    return { url: signedUrl, expiresAt }
  }
})
```

The library handles when to call `resolveSignedUrl` — the user never manages signed URLs directly.

---

## 9. Browser Cache API Storage Adapter

Implement a storage adapter for the **browser Cache API** (`caches.open()` / `caches.match()`), in addition to the existing IndexedDB adapter.

The Cache API is well-suited for HTTP response caching and is available in browsers and service workers. Implement it as a `StorageAdapter` so users can choose between IndexedDB and Cache API.

---

## 10. Metadata in State Manager

Allow the cache metadata (index) to optionally reside in a **state manager** (Redux, MobX, Zustand, etc.) rather than — or in addition to — separate storage.

This lets the user have all cache metadata available in their application state. Benefits:

- Render a list of cached items directly from Redux state
- Delete cache entries from the UI
- Show download progress in the UI reactively
- Similar pattern to how `react-navigation` can integrate with Redux for navigation state

```typescript
createMediaCache({
  storage: { adapter: "rnfs" },
  metadataStore: reduxMetadataAdapter(store, "mediaCache")
})
```

The metadata adapter should keep the state manager in sync with cache operations (add, remove, update progress, etc.).

---

## 11. Configurable Retry Logic

Implement a configurable retry system with **sensible defaults**. Key considerations:

### Default Behaviour

- **Retries should be disabled by default** — to prevent flooding the backend with unnecessary requests.
- If the device has **no internet connection**, do NOT retry. Queue the request and resume only **after reconnecting**.
- Only retry when connected and the fetch genuinely fails (e.g., timeout, 5xx).

### Per-Status-Code Configuration

Allow configuring retry behaviour per HTTP status code:

```typescript
createMediaCache({
  retry: {
    enabled: false,                    // global default: off
    maxAttempts: 3,
    backoff: "exponential",
    perStatusCode: {
      403: { retry: false },           // never retry Forbidden
      404: { retry: false },           // never retry Not Found
      429: { retry: true, backoffMs: 1000 },  // rate limit: retry with backoff
      500: { retry: true },            // server error: retry
      502: { retry: true },
      503: { retry: true },
    }
  }
})
```

### Special Case: Signed URL Expiry

When a signed URL returns 403 (access denied / expired), this may be a **stale signed URL** rather than a genuine 403. The library should:

1. Call `resolveSignedUrl` to get a fresh URL
2. Retry with the new URL
3. If it still fails, treat it as a genuine access denied

This should happen automatically when `resolveSignedUrl` is configured, regardless of the global retry setting.

### Connectivity-Aware Retry

- Detect connectivity state (online/offline).
- When offline: do not retry, queue for later.
- When reconnected: retry only items that are still "alive" (i.e., the requesting component is still mounted / the request hasn't been cancelled).
- Items requested by components that are no longer on screen should NOT be retried on reconnection.

---

## 12. Signed URL Expiry Tracking

Store the **signed URL expiry time** (`expiresAt`) in cache metadata when provided by `resolveSignedUrl`.

### Where does the expiry come from?

The expiry can come from multiple sources depending on the setup:

1. **The signed URL itself** — S3 pre-signed URLs embed the expiry in the query string (e.g., `X-Amz-Expires` or `X-Amz-Date` + duration). The library could optionally **parse known signed URL formats** (AWS S3, GCS, Azure Blob) to extract expiry automatically.
2. **The backend response** — When the backend calls S3's `getSignedUrl()`, S3 returns the signed URL with the expiry baked in. The backend can extract and forward the `expiresAt` alongside the URL in its API response.
3. **Explicitly provided by the user** — The `resolveSignedUrl` function returns `{ url, expiresAt }` where `expiresAt` is whatever the user/backend provides.

The library should support all three approaches in priority order:

1. If `resolveSignedUrl` returns an explicit `expiresAt`, use that.
2. If no `expiresAt` is returned, optionally attempt to parse the signed URL query string for known expiry parameters (`X-Amz-Date`, `X-Amz-Expires`, `X-Goog-Expires`, `se` for Azure SAS tokens, etc.).
3. If neither is available, the library has no knowledge of expiry — just try the URL, and if it returns 403, attempt to resolve a fresh URL.

### Expiry Check Flow

Before making a request with a signed URL:

1. Check if the stored signed URL has expired (compare `expiresAt` to current time, with a small buffer — e.g., refresh 30 seconds before actual expiry to avoid race conditions).
2. If expired: call `resolveSignedUrl` to get a fresh URL before fetching.
3. If not expired: reuse the existing signed URL.
4. If no `expiresAt` was available: just try the URL. If it fails with 403, fall back to the signed URL retry flow (see item 11).
5. If repeated refreshes keep failing: treat as genuine access denied, stop retrying.

---

## 13. Test Media Files

Prepare test media files for the test project. Use FFmpeg to re-encode a source video into the formats needed for testing:

- MP4 (H.264 + AAC) — standard web/mobile video
- WebM (VP9 + Opus) — browser alternative
- HLS segments (.m3u8 + .ts) — adaptive streaming
- DASH segments (.mpd + .m4s) — adaptive streaming
- Various image formats: JPEG, PNG, WebP, AVIF
- Audio: MP3, AAC, OGG
- A large file (100MB+) for range request testing
- A small file for quick cache hit testing

Include a script that generates all test media from a single source file.

---

## 14. Expand Framework Support

Once the core functionality is end-to-end tested, expand to additional frameworks:

- **Vue** — adapter + composables (`useMediaCache`)
- **Angular** — adapter + service
- **Svelte** — adapter + stores
- **Next.js** — test with SSR to verify the SSR guard works correctly (Next.js is React but with SSR, so MediaCache must not initialise on the server)

Each framework adapter should follow the same pattern: thin wrapper around `media-cache-core` with framework-idiomatic APIs.

---

## 15. Full URL with Query String and Headers as Cache Key

### Important: Always Store the Full URL

The **full URL including query string** must always be stored in metadata, regardless of cache key strategy. The query string may contain anything — access tokens, format parameters, pagination, CDN parameters — and the library needs the complete URL to make requests. Never strip the query string from the stored URL.

The cache key question is **separate** from URL storage: the cache key determines how items are **deduplicated and looked up**, but the full URL is always preserved for the actual HTTP request.

### Cache Key Strategy

Consider whether the **cache key derivation** should include:

- **Query string parameters**: e.g., `?page=2`, `?width=800`, `?format=webp`
- **Request headers**: e.g., `Accept: image/webp` (content negotiation)

This should be configurable at two levels:

- **Global**: default cache key strategy for the whole cache
- **Per-request**: override for individual requests

```typescript
createMediaCache({
  cacheKeyStrategy: {
    includeQueryString: true,         // default: true
    includeHeaders: ["Accept"],       // headers to include in key derivation
  }
})

// Per-request override
cache.get(url + "?page=2", {
  cacheKeyStrategy: {
    includeQueryString: true,
    includeHeaders: ["Accept"]
  }
})

// Or provide an explicit key (overrides all strategy)
cache.get(url + "?token=abc123&page=2", {
  cacheKey: "products-page-2"        // explicit key, ignores URL entirely
})
```

If `includeQueryString` is true, `?page=1` and `?page=2` are different cache entries. If false, they share a key (just the base URL path). An explicit `cacheKey` always takes precedence over any strategy.

**Note**: For signed URLs where the query string contains ephemeral tokens (signatures, expiry params), users should either provide an explicit `cacheKey` or use `resolveSignedUrl` (which already separates the key from the URL). Otherwise the cache key changes every time the signature changes, defeating the cache.

---

## 16. Logging — No Error Swallowing, Custom Logger

Verify that **no errors are silently swallowed** anywhere in the codebase. All errors must be logged at appropriate levels.

Implement a configurable logger with the following interface and defaults:

```typescript
export type LogLevel = "debug" | "info" | "warn" | "error"

export interface Logger {
  debug?: (...args: any[]) => void
  info?: (...args: any[]) => void
  warn?: (...args: any[]) => void
  error?: (...args: any[]) => void
}

const defaultLogger: Logger = {
  debug: console.debug?.bind(console) ?? console.log.bind(console),
  info: console.log.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
}

let logger: Logger = defaultLogger

export function setLogger(custom: Logger) {
  logger = { ...logger, ...custom }
}
```

### Debug Namespace Filtering

Implement debug namespace filtering (similar to the `debug` npm package) so users can selectively enable verbose logging for specific subsystems:

```typescript
let enabledNamespaces: string[] | null = null

function loadDebugSetting() {
  if (enabledNamespaces !== null) return

  let value: string | undefined

  if (typeof process !== "undefined" && process?.env?.CACHE_DEBUG) {
    value = process.env.CACHE_DEBUG
  } else if (typeof localStorage !== "undefined") {
    value = localStorage.getItem("CACHE_DEBUG") ?? undefined
  }

  if (value) {
    enabledNamespaces = value.split(",").map((s) => s.trim())
  } else {
    enabledNamespaces = []
  }
}

function isDebugEnabled(namespace: string) {
  loadDebugSetting()
  return (
    enabledNamespaces!.includes("*") ||
    enabledNamespaces!.includes(namespace)
  )
}
```

### Logger Factory

Each module should create its own namespaced logger:

```typescript
export function createLogger(namespace: string) {
  const prefix = `[cache:${namespace}]`

  return {
    debug: (...args: any[]) => {
      if (!isDebugEnabled(namespace)) return
      logger.debug?.(prefix, ...args)
    },
    info: (...args: any[]) => {
      logger.info?.(prefix, ...args)
    },
    warn: (...args: any[]) => {
      logger.warn?.(prefix, ...args)
    },
    error: (...args: any[]) => {
      logger.error?.(prefix, ...args)
    },
  }
}
```

Usage: `CACHE_DEBUG=storage,network` enables debug logging for only those namespaces. `CACHE_DEBUG=*` enables all.

### Audit

Go through the entire codebase and:
- Replace any bare `console.log` / `console.error` with the namespaced logger
- Ensure every `catch` block logs the error (no empty catch blocks)
- Ensure appropriate log levels: `error` for failures, `warn` for degraded behaviour, `info` for lifecycle events, `debug` for verbose/diagnostic output

---

## 17. Sync and Async Versions of All Cache Operations

Every public cache operation must provide **both a synchronous and an asynchronous version**.

The async version is the default API — it returns a `Promise` and is non-blocking. The sync version performs the **same full operation** but blocks until complete. The user decides which behaviour they want.

### Naming Convention

| Async (default) | Sync |
|---|---|
| `cache.get(key)` | `cache.getSync(key)` |
| `cache.has(key)` | `cache.hasSync(key)` |
| `cache.delete(key)` | `cache.deleteSync(key)` |
| `cache.getMetadata(key)` | `cache.getMetadataSync(key)` |
| `cache.getTotalSize()` | `cache.getTotalSizeSync()` |
| `cache.getQueueState()` | `cache.getQueueStateSync()` |

### Behaviour

Both versions perform the **same operation** — the only difference is blocking vs non-blocking:

- **Async versions** (`cache.get()`): Returns a `Promise`. Non-blocking. The standard API for most use cases.
- **Sync versions** (`cache.getSync()`): Blocks the calling thread until the operation completes — including network fetches, disk reads, strategy evaluation, and cache writes. Returns the result directly.

A sync `getSync(url)` on an uncached item **will download the file and block until it's available**. The user is choosing to block — that's their decision.

### Sync Return Types

Sync methods return the value directly (not wrapped in a Promise).

```typescript
// Async — non-blocking, returns a Promise
const uri = await cache.get(url)

// Sync — blocks until the item is available (downloads if needed)
const uri = cache.getSync(url)
```

### When Sync Is Useful

- **Scripts and CLI tools**: A Node.js script that needs a file before proceeding — no async context needed.
- **Initialisation sequences**: Code that must have a resource available before continuing and doesn't want to deal with `await` chains.
- **Simple consumers**: Developers who want straightforward blocking behaviour without Promises.
- **Render-time decisions**: `cache.hasSync(url)` answers instantly whether something is cached.
- **Cache-aware UI**: Displaying a "cached" badge or icon next to items.

### Implementation Notes

- Sync methods must support the **full operation lifecycle** — cache lookup, network fetch (if needed), cache write, and return. They are not a reduced API surface.
- On platforms where true synchronous I/O is not possible (e.g., browser main thread), the sync methods may need to be implemented differently per platform adapter. Document any platform-specific limitations clearly.
- Both sync and async versions should emit the same events, update the same index, and respect the same strategies and policies.

---

## 18. Interactive Demo Site & Playground

Build a **comprehensive demo site** that showcases all MediaCache functionality to potential users. This is a playground — interactive, explorable, and designed to impress. It should make the library's capabilities immediately visible and tangible.

### Architecture

- **Single-page web app** (React, since we already have `media-cache-react`).
- **Service Worker as server simulator**: The demo should include a Service Worker that acts as a fake CDN / media server. It intercepts fetch requests and serves test media (images, video segments, audio) with configurable behaviour:
  - Simulated latency (configurable delay slider)
  - Simulated bandwidth throttling
  - Configurable HTTP headers (`Cache-Control`, `ETag`, `Content-Length`, `Accept-Ranges`)
  - Simulated errors (random 503s, timeouts, dropped connections)
  - Signed URL simulation (URLs that expire after N seconds)
  - Range request support (proper `206 Partial Content` responses)

This means the demo is **fully self-contained** — no external server needed. Clone, install, run.

### Modularised Server Simulator

The server simulation logic (latency, throttling, headers, errors, signed URLs, range responses) should be implemented as a **standalone, platform-agnostic module** — not embedded directly in the Service Worker. The Service Worker and a real Node.js server should both import and use the same module:

```
packages/
  server-simulator/        ← shared logic (pure functions, no platform APIs)
    src/
      latency.ts
      throttle.ts
      headers.ts
      errors.ts
      signed-urls.ts
      range-responses.ts
      index.ts             ← unified API
  demo-site/
    sw.ts                  ← imports server-simulator, runs in Service Worker
    server.ts              ← imports server-simulator, runs in Node.js
```

This way the simulation behaviour is **implemented once and reused** in both contexts. The demo site uses the SW version (fully self-contained, no backend). The test project (item 6) can use the Node.js version as a real HTTP server for integration tests. Same logic, two runtimes.

### Global Cache State Tracker (Drawer)

A **persistent drawer / sidebar** that is visible from every section of the demo. It shows the live state of the cache at all times:

- **Total cached size** (with a visual bar showing usage vs budget)
- **Number of cached items** by type (images, video, audio, other)
- **Active downloads** with progress bars, priority labels, and cancel buttons
- **Download queue** — queued items with their priority, position, and an option to escalate
- **Recent events** — a live-scrolling event log showing cache hits, misses, evictions, downloads, errors
- **LRU order** — visual list of items sorted by last access time, showing which would be evicted first

The drawer should be **collapsible** but always accessible (e.g., a floating button or edge tab).

### Section-Based Functionality Demos

Each major feature gets its own section/page with dedicated UI:

#### Cache Strategies
- Buttons to fetch the same resource using each strategy: `cache-first`, `network-first`, `stale-while-revalidate`, `cache-only`, `network-only`
- Visual timeline showing what happened: cache check → network fetch → cache write → response
- Side-by-side comparison of response times per strategy

#### Storage Explorer
- Browse all cached items in a **file-explorer-like UI**
- Show per-item metadata: key, size, TTL, last accessed, tags, integrity hash, byte ranges (for video)
- **Delete individual items** with a button — watch the cache state update in real-time
- **Bulk delete** — by tag, by pattern, by age
- **Clear all** button

#### Download Manager
- Trigger downloads of various sizes (small image, medium audio, large video)
- **Priority controls**: start a download at `low`, escalate to `high`, watch it jump the queue
- **Concurrent download limit**: adjust the slider, watch queued items wait their turn
- **Cancel / pause / resume** buttons per download
- **Bandwidth throttle**: slider to simulate slow connections

#### Streaming & Range Caching
- Video player that demonstrates **cache-and-play** — stream starts immediately, cache fills in background
- Visual **byte-range map** showing which parts of a video are cached (the cache buffer visualisation from the design spec)
- Seek to an uncached position — watch the range request fire and fill the gap
- Show sparse cache state: `[0-500KB ████░░░░ 1.2MB-1.8MB ████░░░░░░]`

#### Eviction Playground
- Set a **tiny cache budget** (e.g., 1MB)
- Rapidly cache items that exceed the budget
- Watch LRU eviction happen in real-time in the drawer
- Toggle between LRU, TTL, and size-based eviction
- Visual animation of items being evicted

#### Signed URL Simulation
- Demonstrate the signed URL flow: fetch → URL expires → library resolves new URL → transparent re-fetch
- Show the expiry countdown on cached items
- Simulate expiry mid-download and show the recovery

#### Offline Mode
- Toggle a **"Kill Network"** switch (tells the SW simulator to reject all fetches)
- Show that cached items still serve perfectly
- Show graceful degradation for uncached items
- Re-enable network, watch pending requests resume

#### Event System
- Live event stream showing all three tiers: `operation` (per-request), `lifecycle` (cache-level), `diagnostic` (debug)
- Filter by tier, by event type, by cache key
- Timestamp + payload inspection for each event

#### Prefetch
- Button to prefetch a list of URLs
- Watch them download in the background with progress
- Then navigate to a "gallery" page that uses them — instant load, zero spinners

#### Invalidation
- Buttons for each invalidation type: key-based, pattern-based, tag-based, versioned
- Watch items disappear from the storage explorer
- Soft vs hard invalidation toggle — show the difference in behaviour

### State & Logs Everywhere

- Every section should show **relevant logs inline** — not just in the drawer. When you trigger a cache-first fetch, show the log output right there: what the library checked, what it decided, what it fetched, how long it took.
- Use the **namespaced logging system** (item 16) — show how `CACHE_DEBUG=storage,network` filters work by letting the user toggle namespaces in the UI.
- Colour-coded log levels: grey for debug, blue for info, orange for warn, red for error.

### Design Principles

- **No external dependencies for the server** — the SW simulator handles everything.
- **Instant startup** — clone, `npm install`, `npm run dev`, open browser. No Docker, no backend, no database.
- **Mobile-responsive** — should work on phone browsers too (since MediaCache targets React Native, showing the web demo on mobile is a good signal).
- **Dark mode** by default (developer tool aesthetic).
- **Shareable URLs** — each section should have its own route so you can link someone directly to e.g. `/demo/streaming` or `/demo/eviction`.
