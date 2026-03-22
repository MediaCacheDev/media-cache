# MediaCache

**Cross-platform streaming media cache — images, video, audio, any file.**

One cache engine, every platform. A shared C++ core (`libmediacache`) with native bindings for iOS, Android, Web, React Native, and Flutter. Byte-range aware. Stream-while-caching. Offline-ready.

---

- [Architecture](#architecture)
- [Platforms & Bindings](#platforms--bindings)
- [Quick Start — iOS](#quick-start--ios)
- [Quick Start — Android](#quick-start--android)
- [Quick Start — Web (TypeScript)](#quick-start--web-typescript)
- [Quick Start — React Native](#quick-start--react-native)
- [C++ Core (libmediacache)](#c-core-libmediacache)
- [Cache Strategies](#cache-strategies)
- [Video Streaming](#video-streaming)
- [Video Prefetch Strategies](#video-prefetch-strategies)
- [Eviction & Expiry](#eviction--expiry)
- [Cache Invalidation](#cache-invalidation)
- [Event System](#event-system)
- [Metrics & Observability](#metrics--observability)
- [C API Reference](#c-api-reference)
- [Repository Structure](#repository-structure)
- [Building](#building)
- [License](#license)

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        Your Application                         │
├──────────┬────────────┬────────────┬────────────┬───────────────┤
│  SwiftUI │  Jetpack   │   React    │  Flutter   │  Vanilla JS   │
│  / UIKit │  Compose   │   Native   │            │  / React /    │
│          │            │            │            │  Vue / Svelte  │
├──────────┴────────────┴────────────┴────────────┴───────────────┤
│              Platform Bindings (native per-platform)            │
│                                                                 │
│  ┌──────────────┐ ┌───────────────┐ ┌─────────────────────────┐ │
│  │ MediaCacheKit│ │ mediacache-   │ │  media-cache (npm)      │ │
│  │  (Swift)     │ │ android (JNI) │ │  TypeScript + WASM      │ │
│  │  AVPlayer    │ │ ExoPlayer     │ │  MSE / HLS / DASH       │ │
│  │  integration │ │ DataSource    │ │  IndexedDB / FS         │ │
│  └──────┬───────┘ └──────┬────────┘ └────────────┬────────────┘ │
│         │                │                       │              │
├─────────┴────────────────┴───────────────────────┴──────────────┤
│                    libmediacache (C++17)                         │
│                                                                 │
│  ┌───────────┐ ┌──────────────┐ ┌──────────┐ ┌──────────────┐  │
│  │ RangeStore│ │DownloadMgr   │ │ Strategy │ │  Eviction    │  │
│  │ (mmap I/O)│ │(priority q)  │ │  Engine  │ │  (LRU/TTL)  │  │
│  └───────────┘ └──────────────┘ └──────────┘ └──────────────┘  │
│  ┌───────────┐ ┌──────────────┐ ┌──────────┐ ┌──────────────┐  │
│  │ Blocking  │ │ CacheIndex   │ │  Event   │ │  Metrics     │  │
│  │ Reader    │ │ (persistent) │ │  Emitter │ │  Collector   │  │
│  └───────────┘ └──────────────┘ └──────────┘ └──────────────┘  │
│  ┌───────────┐ ┌──────────────┐ ┌──────────┐                   │
│  │ Streaming │ │  MP4 Parser  │ │ Adaptive │                   │
│  │ Session   │ │              │ │ Prefetch │                   │
│  └───────────┘ └──────────────┘ └──────────┘                   │
├─────────────────────────────────────────────────────────────────┤
│                   PlatformHttp Interface                        │
├──────────┬──────────────┬──────────────┬────────────────────────┤
│NSURLSess.│   OkHttp     │  fetch/XHR   │      Custom            │
│  (iOS)   │  (Android)   │   (Web)      │                        │
└──────────┴──────────────┴──────────────┴────────────────────────┘
```

The C++ core is platform-independent. Each platform provides a `PlatformHttp` implementation for network I/O. The core handles caching, byte-range management, eviction, download scheduling, and blocking reads — identically on every platform.

---

## Platforms & Bindings

| Platform | Binding | Player Integration | HTTP Backend | Status |
|----------|---------|-------------------|--------------|--------|
| **iOS / macOS** | `MediaCacheKit` (Swift Package) | `AVPlayer` via `AVAssetResourceLoaderDelegate` | `NSURLSession` | Production |
| **Android** | `mediacache-android` (Kotlin) | ExoPlayer via `CacheDataSource` | OkHttp | Production |
| **Web** | `media-cache` (npm) | MSE, hls.js, dash.js, Video.js | `fetch` | Production |
| **React Native** | `media-cache/react-native` + optional `media-cache-react-native` | Per-platform (AVPlayer / ExoPlayer) | Per-platform | Production |
| **Flutter** | `flutter_media_cache` | Per-platform | Per-platform | In progress |
| **Desktop (C++)** | Direct `libmediacache` | Custom | Custom `PlatformHttp` | Example |

---

## Quick Start — iOS

Add `MediaCacheKit` as a local Swift Package dependency pointing to the `MediaCacheKit/` directory.

```swift
import MediaCacheKit

// Create a cache (defaults to ~/Library/Caches/MediaCache, 500MB)
let cache = MediaCache(config: CacheConfig(maxSizeBytes: 100_000_000))

// Fetch through the cache
let result = try cache.get("https://cdn.example.com/image.jpg")
print(result.uri)       // local file path
print(result.fromCache) // true on subsequent calls

// Stream video through AVPlayer
let item = cache.playerItem(for: videoURL, prefetchStrategy: .fullPrefetch)
let player = AVPlayer(playerItem: item)
player.play()
```

### AVPlayer Integration

```swift
// Progressive — download only what the player needs (saves bandwidth)
let item = cache.playerItem(for: url, prefetchStrategy: .progressive)

// Full Prefetch — download the entire file for offline caching
let item = cache.playerItem(for: url, prefetchStrategy: .fullPrefetch)
```

The `CacheResourceLoaderDelegate` intercepts AVPlayer's byte-range requests via a custom `mediacache://` URL scheme, resolves the content length with a HEAD request, and serves data in 256KB chunks from the C++ range store. In full-prefetch mode, the entire file downloads in the background from byte 0 while AVPlayer reads from the cache.

---

## Quick Start — Android

Add the `mediacache-android` module as a dependency.

```kotlin
import com.mediacache.*

// Create a cache
val cache = MediaCache(
    CacheConfig(basePath = context.cacheDir.resolve("mediacache").absolutePath)
)

// Fetch through the cache
val result = cache.get("https://cdn.example.com/image.jpg")
println(result.uri)       // local file path
println(result.fromCache) // true on subsequent calls

// Stream video through ExoPlayer
val factory = cache.dataSourceFactory(VideoPrefetchStrategy.FULL_PREFETCH)
val player = ExoPlayer.Builder(context)
    .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
    .build()
player.setMediaItem(MediaItem.fromUri(videoUrl))
player.prepare()
player.play()
```

### ExoPlayer Integration

```kotlin
// Full Prefetch — download the entire file from byte 0 (default)
val factory = cache.dataSourceFactory(VideoPrefetchStrategy.FULL_PREFETCH)

// Progressive — download only what ExoPlayer reads
val factory = cache.dataSourceFactory(VideoPrefetchStrategy.PROGRESSIVE)
```

The `CacheDataSource` implements ExoPlayer's `DataSource` interface. In `open()`, it calls `requestRange` to trigger downloads through the C++ core. In `read()`, it uses the blocking reader to serve bytes from the mmap-backed range store as they arrive on disk.

---

## Quick Start — Web (TypeScript)

```bash
npm install media-cache
```

```typescript
import { createMediaCache } from "media-cache"
import { IndexedDBStorageAdapter } from "media-cache/web"

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter({ dbName: "my-cache" }),
  maxCacheSize: 500 * 1024 * 1024,
  defaultStrategy: "cache-first",
})

const result = await cache.get("https://cdn.example.com/hero.jpg")
img.src = result.uri

// Video streaming with MSE
import { createVideoSession } from "media-cache/video"
const session = createVideoSession(cache, videoUrl)
session.attachTo(videoElement)
```

Framework bindings available for React, Vue, Svelte, Preact, and Angular via sub-path imports.

---

## Quick Start — React Native

React Native supports two backends behind a unified `MediaCacheBackend` interface:

| Backend | Package | When to use |
|---------|---------|-------------|
| **JS Backend** | `media-cache/react-native` | Web, or when native compilation isn't needed |
| **Native Backend** | `media-cache-react-native` (optional) | iOS / Android — C++ core via JSI or Native Modules |

### Installation

```bash
# Always required — JS engine, hooks, storage adapters, factory
npm install media-cache

# Optional — native C++ backend (adds native build step)
npm install media-cache-react-native
```

### Per-platform backend selection

```typescript
import { createReactNativeCache, BlobUtilStorageAdapter } from "media-cache/react-native";
import { createNativeBackend } from "media-cache-react-native"; // optional

const cache = createReactNativeCache({
  backends: {
    // Web uses the JS engine
    web: "js",
    // iOS and Android use the native C++ backend
    ios: createNativeBackend({ maxSizeBytes: 500 * 1024 * 1024 }),
    android: createNativeBackend({ maxSizeBytes: 500 * 1024 * 1024 }),
  },
  // JS engine config (used when a platform resolves to "js")
  jsConfig: {
    storage: new BlobUtilStorageAdapter({ fs: ReactNativeBlobUtil.fs }),
    maxCacheSize: 500 * 1024 * 1024,
  },
});
```

### Using hooks

```typescript
import { useCachedVideo } from "media-cache/react-native";

function VideoPlayer({ url }: { url: string }) {
  const { uri, loading, percent, error } = useCachedVideo(cache, url);

  if (loading) return <Progress value={percent} />;
  if (error) return <Text>{error.message}</Text>;
  return <Video source={{ uri: uri! }} />;
}
```

The `MediaCacheBackend` interface ensures hooks and components work identically regardless of which backend is active. The factory resolves the correct backend at runtime based on `Platform.OS`.

---

## C++ Core (libmediacache)

The core is a standalone C++17 library with no platform dependencies. It provides:

- **RangeStore** — Sparse byte-range storage with mmap-backed I/O. Writes stream directly to disk; reads are zero-copy via memory mapping.
- **DownloadManager** — Priority queue with configurable concurrency. Streams HTTP response bodies chunk-by-chunk to the RangeStore without buffering the full response.
- **BlockingReader** — Condition-variable-based reader that blocks until a requested byte range is available on disk, with configurable timeout. Wakes immediately when new data arrives.
- **StreamingSession** — Manages a single asset's download state, tracks total size, supports range requests and MP4 layout probing.
- **StrategyEngine** — Implements cache-first, network-first, stale-while-revalidate, cache-only, and network-only strategies.
- **CacheIndex** — Persistent metadata index tracking keys, URLs, sizes, timestamps, and tags.
- **EvictionManager** — LRU eviction with configurable size limits and TTL expiry.
- **EventEmitter** — Type-safe event system for download progress, cache hits/misses, eviction, errors.
- **MetricsCollector** — Hit rates, bandwidth saved, latency, error counts.
- **MP4 Parser** — Lightweight parser for moov/mdat layout detection and keyframe indexing.
- **Adaptive Prefetch** — Heuristic prefetch window sizing based on playback patterns.

### PlatformHttp Interface

The core defines a `PlatformHttp` abstract class. Each platform provides an implementation:

| Platform | Implementation | File |
|----------|---------------|------|
| iOS/macOS | `URLSessionPlatformHttp` (Obj-C++) | `MediaCacheKit/Sources/CMediaCache/platform/URLSessionPlatformHttp.mm` |
| Android | `OkHttpPlatformHttp` (C++ via JNI) | `mediacache-android/src/main/cpp/platform_http_okhttp.cpp` |
| Desktop | Custom (user-provided) | — |

Both native implementations use streaming delegates (`NSURLSessionDataDelegate` / OkHttp streaming body) to forward chunks directly to the C++ `onChunk` callback without buffering the full response in memory.

---

## Cache Strategies

| Strategy | Behaviour |
|----------|-----------|
| **Cache First** | Return cached data if available; fetch from network only on miss. |
| **Network First** | Always fetch from network; fall back to cache on failure. |
| **Stale While Revalidate** | Return stale cache immediately; refresh in background. |
| **Cache Only** | Return cached data or throw an error. Never hits the network. |
| **Network Only** | Always fetch from network. Never reads from cache. |

```swift
// iOS
let result = try cache.get(url, strategy: .cacheFirst)
let result = try cache.get(url, strategy: .cacheOnly) // throws CacheOnlyMissError on miss
```

```kotlin
// Android
val result = cache.get(url, strategy = CacheStrategy.CACHE_FIRST)
```

---

## Video Streaming

MediaCache provides stream-while-caching on all platforms. The player reads from the cache; the cache fetches from the network. Seeking to an uncached position triggers a new range request — the blocking reader wakes as soon as those bytes land on disk.

### How It Works

1. **Player requests bytes** — AVPlayer (iOS) or ExoPlayer (Android) asks for a byte range.
2. **Cache checks disk** — The range store checks if those bytes exist on disk via the range map.
3. **Download if missing** — If the range is missing, the download manager issues an HTTP range request.
4. **Stream to disk** — Response bytes stream directly to disk via the range store (no full-body buffering).
5. **Wake the reader** — The blocking reader is notified via condition variable and returns the bytes to the player.
6. **Player decodes** — The player receives data and continues playback.

Seeking ahead of the download creates a second cached range. The download manager handles sparse/non-contiguous ranges natively.

---

## Video Prefetch Strategies

Both platforms support configurable prefetch behaviour:

| Strategy | Behaviour | Use Case |
|----------|-----------|----------|
| **Full Prefetch** | Downloads the entire file from byte 0 in the background while the player streams from the cache. | Offline caching, ensuring the full video is available for future playback. |
| **Progressive** | Downloads only the byte ranges the player requests on demand. | Bandwidth-sensitive scenarios where the user may not watch the entire video. |

```swift
// iOS — full prefetch (downloads entire file)
cache.playerItem(for: url, prefetchStrategy: .fullPrefetch)

// iOS — progressive (on-demand ranges only)
cache.playerItem(for: url, prefetchStrategy: .progressive)
```

```kotlin
// Android — full prefetch (downloads entire file)
cache.dataSourceFactory(VideoPrefetchStrategy.FULL_PREFETCH)

// Android — progressive (on-demand ranges only)
cache.dataSourceFactory(VideoPrefetchStrategy.PROGRESSIVE)
```

---

## Eviction & Expiry

- **Size-based LRU** — When the cache exceeds `maxCacheSize`, the least-recently-accessed entries are evicted.
- **TTL expiry** — Entries can be given a time-to-live; expired entries are evicted on next access.
- **Manual invalidation** — Invalidate by key, by tag, or clear the entire cache.

---

## Cache Invalidation

```swift
// iOS
cache.invalidate("https://cdn.example.com/image.jpg")
cache.invalidateByTag("user-avatars")
cache.clear()
```

```kotlin
// Android
cache.invalidate("https://cdn.example.com/image.jpg")
cache.invalidateByTag("user-avatars")
cache.clear()
```

---

## Event System

Subscribe to real-time cache events:

| Event | Fired When |
|-------|-----------|
| `downloadStarted` | A new download begins. |
| `downloadProgress` | Bytes received during a download. |
| `downloadCompleted` | A download finishes successfully. |
| `downloadFailed` | A download fails. |
| `cacheHit` | A request is served from cache. |
| `cacheMiss` | A request is not found in cache. |
| `cacheEvicted` | An entry is evicted (LRU/TTL). |
| `cacheCleared` | The entire cache is cleared. |

```swift
// iOS
let cancel = cache.on(.downloadProgress) { event in
    print("\(event.key): \(event.percent)%")
}
```

```kotlin
// Android
cache.onEvent(EventType.DOWNLOAD_PROGRESS) { key, sizeBytes, percent ->
    println("$key: $percent%")
}
```

---

## Metrics & Observability

```swift
// iOS
let m = cache.metrics
print("Hit rate: \(m.hitRate)")
print("Bandwidth saved: \(m.bandwidthSaved) bytes")
print("Avg cache latency: \(m.avgCacheLatencyMs)ms")
```

```kotlin
// Android
val m = cache.metrics()
println("Hit rate: ${m.hitRate}")
println("Bandwidth saved: ${m.bandwidthSaved}")
```

---

## C API Reference

The C API (`mediacache.h`) is the universal interface used by all platform bindings.

### Lifecycle

```c
mc_cache_t mc_create(const char* base_path, int64_t max_size_bytes);
void mc_destroy(mc_cache_t cache);
```

### Get / Has

```c
mc_get_result_t mc_get(mc_cache_t cache, const char* url, int strategy, int64_t ttl);
int mc_has(mc_cache_t cache, const char* key);
```

### Streaming

```c
mc_session_t mc_create_session(mc_cache_t cache, const char* key, const char* url);
void mc_destroy_session(mc_session_t session);
void mc_request_range(mc_session_t session, int64_t start, int64_t end);
int mc_read_blocking(mc_cache_t cache, const char* key, int64_t start, int64_t end,
                     uint8_t* buffer, size_t buffer_size);
int mc_get_buffered_ranges(mc_cache_t cache, const char* key,
                           int64_t* out_ranges, int max_ranges);
```

### Downloads

```c
void mc_enqueue_download(mc_cache_t cache, const char* key, const char* url,
                         int64_t range_start, int64_t range_end, int priority);
void mc_cancel_download(mc_cache_t cache, const char* key);
```

### Invalidation

```c
void mc_invalidate(mc_cache_t cache, const char* key);
int mc_invalidate_by_tag(mc_cache_t cache, const char* tag);
void mc_clear(mc_cache_t cache);
```

### Stats / Metrics / Events

```c
mc_stats_t mc_get_stats(mc_cache_t cache);
mc_metrics_t mc_get_metrics(mc_cache_t cache);
int mc_on_event(mc_cache_t cache, int event_type, mc_event_callback_t cb, void* user_data);
void mc_remove_event(mc_cache_t cache, int listener_id);
```

---

## Repository Structure

```
media-cache/
├── libmediacache/              C++17 core library
│   ├── include/mediacache/       Public headers
│   ├── src/                      Implementation
│   └── tests/                    Unit tests
│
├── MediaCacheKit/              Swift Package (iOS / macOS)
│   └── Sources/
│       ├── CMediaCache/          C++ sources + URLSession HTTP + C API header
│       └── MediaCacheKit/        Swift API, AVPlayer integration
│
├── mediacache-android/         Android library (Kotlin + JNI)
│   └── src/main/
│       ├── cpp/                  JNI bridge + OkHttp platform HTTP
│       └── java/com/mediacache/  Kotlin API, ExoPlayer CacheDataSource
│
├── packages/
│   └── media-cache/            Main npm package (single monolith)
│       └── src/
│           ├── index.ts            Core cache engine + createMediaCache()
│           ├── web/                IndexedDB storage, service worker
│           ├── node/               Node.js filesystem adapter
│           ├── react/              React hooks, CacheProvider, Redux/Zustand
│           ├── react-native/       RN hooks, storage adapters, backend interface
│           │   ├── backend.ts        MediaCacheBackend interface
│           │   ├── js-backend.ts     JsBackend (wraps JS engine)
│           │   ├── factory.ts        createReactNativeCache() factory
│           │   ├── hooks.ts          useCachedVideo, useBackendEvents
│           │   ├── storage/          BlobUtil, RNFS, Expo adapters
│           │   └── adapters/         Player adapters (rn-video, expo-video)
│           ├── vue/                Vue composables + Vuex/Pinia plugins
│           ├── svelte/             Svelte stores
│           ├── preact/             Preact hooks
│           ├── angular/            Angular service + signals
│           ├── video/              MSE sessions, streaming adapter
│           ├── hls/                HLS manifest parser
│           └── dash/               DASH manifest parser
│
├── media-cache-react-native/   React Native native module (optional)
│   └── src/
│       ├── index.ts              Native MediaCache (JSI / Native Modules)
│       └── native-backend.ts     NativeBackend implementing MediaCacheBackend
│
├── flutter_media_cache/        Flutter plugin
├── desktop_example/            C++ desktop usage example
│
├── test-app-ios/               iOS demo app (SwiftUI, 5 tabs)
├── test-app-android/           Android demo app (Jetpack Compose, 5 tabs)
├── test-app-rn/                React Native demo app
├── test-app-flutter/           Flutter demo app
│
└── docs/                       Additional documentation
```

---

## Building

### C++ Core

```bash
cd libmediacache
mkdir build && cd build
cmake .. -DCMAKE_BUILD_TYPE=Release
make -j$(nproc)
```

### iOS (Swift Package)

```bash
cd test-app-ios
xcodegen generate
xcodebuild -project MediaCacheDemo.xcodeproj \
  -scheme MediaCacheDemo \
  -destination 'platform=iOS Simulator,name=iPhone 16 Pro' \
  build
```

Or open `MediaCacheKit/Package.swift` in Xcode directly.

### Android

```bash
cd test-app-android
./gradlew :app:assembleDebug
```

### Web (TypeScript)

```bash
pnpm install
pnpm build
```

---

## License

MIT
