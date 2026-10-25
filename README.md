<!-- docs:skip -->
<p align="center">
  <a href="https://mediacache.dev"><img src="website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>
<!-- docs:/skip -->

# MediaCache

**Universal media cache for every platform and framework.**

Built for video first: **stream-while-caching** with instant playback, **partial caching** with byte-range and seconds-based requests, **prefetching** to warm the first seconds of a video, support for adaptive streaming (HLS/DASH) - on the web *and* on mobile through the platform players: `<video>`/MSE, AVPlayer, ExoPlayer. Video is just the hardest thing it does, not the only thing. This is not another key-value cache - binary data is first-class, right down to the byte: cache anything - videos, images, API responses, partial byte-range data, any file. **One cache for all of your app's assets** - precise control over everything on disk, and fully capable of running offline. Everything you'd expect from a serious cache: [offline support](#offline-mobile-apps), [stale-while-revalidate and the full set of caching strategies](#cache-strategies), [TTL and cache-header handling](#ttl--cache-headers), [eviction policies](#eviction--expiry) with [storage-pressure response](#storage-pressure-eviction) and [pinning](#pinned-entries), [invalidation by key, batch, or tag](#cache-invalidation), [signed-URL resolution](#signed-urls--custom-cache-keys) for S3-style expiring links, [a rich event system](#event-system) with [framework hooks and state-manager bindings](#hook-layering-picking-the-right-reactive-primitive), [retry and network reconnect](#retry--network-reconnect), [negative caching](#negative-caching) so a broken URL stops being re-requested, [cache plugins](#cache-plugins) for encryption, compression, and audit, [metrics and observability](#metrics--observability), and [pluggable storage and index adapters](#pluggable-storage--index) - every browser storage API is supported out of the box (Cache API, IndexedDB, OPFS, in-memory), the filesystem on native, and the adapter interfaces are public, so you can implement your own.

Two parallel engines power every platform: a **JavaScript core** for web frameworks (React, Vue, Angular, Svelte, Solid, Preact) and a **C++17 core** for native apps (iOS, Android, macOS, Linux, Windows). **React Native** and **Ionic/Capacitor** are hybrid and use both cores (JS on web, C++ on native) behind a single unified API; **Flutter** runs the C++ core natively on all of its non-web targets (Flutter Web is not supported).

---

<!-- docs:skip -->

- [Architecture](#architecture)
- [Platforms & Bindings](#platforms--bindings)
- [Anatomy of MediaCache](#anatomy-of-mediacache)
- [Quick Start](#quick-start)
  - [React](#react)
  - [Vue](#vue)
  - [Angular](#angular)
  - [Svelte](#svelte)
  - [Solid](#solid)
  - [Preact](#preact)
  - [Vanilla JS / TypeScript](#vanilla-js--typescript)
  - [React Native](#react-native)
  - [Flutter](#flutter)
  - [Ionic / Capacitor](#ionic--capacitor)
  - [iOS](#ios)
  - [Android](#android)
  - [C++ / Desktop](#c--desktop)
  - [Electron](#electron)
- [Configuration](#configuration)
- [Per-Request Options](#per-request-options)
- [Reading Cached Data](#reading-cached-data)
- [Checking What's Cached - `has()`](#checking-whats-cached-has)
- [Cache Strategies](#cache-strategies)
  - [Custom C++ strategies](#custom-c-strategies)
- [Prefetching](#prefetching)
- [Pluggable Storage & Index](#pluggable-storage--index)
- [TTL & Cache Headers](#ttl--cache-headers)
- [Handle - `cache.get(...)` cross-platform surface](#handle-cacheget-cross-platform-surface)
- [Signed URLs & Custom Cache Keys](#signed-urls--custom-cache-keys)
- [Hook layering - picking the right reactive primitive](#hook-layering-picking-the-right-reactive-primitive)
  - [Class components - HOC wrappers (`with*`)](#class-components-hoc-wrappers-with)
  - [`handle.on(...)` vs `useCacheDownload(...)` - when to use which](#handleon-vs-usecachedownload-when-to-use-which)
  - [Cross-platform parity](#cross-platform-parity)
- [Multi-Cache - One App, Several Caches](#multi-cache-one-app-several-caches)
- [Event System](#event-system)
  - [Throttling events](#throttling-events)
- [Retry & Network Reconnect](#retry--network-reconnect)
- [Negative Caching](#negative-caching)
- [Networking & HTTP Adapters](#networking--http-adapters)
  - [Avoid double-caching: disable other caches](#avoid-double-caching-disable-other-caches)
- [Cache Invalidation](#cache-invalidation)
- [Logging & Error Handling](#logging--error-handling)
- [Metrics & Observability](#metrics--observability)
- [Eviction & Expiry](#eviction--expiry)
  - [Custom C++ Eviction Policies (iOS & Android)](#custom-c-eviction-policies-ios--android)
- [Proactive Storage Sweep](#proactive-storage-sweep)
- [Idle Cache Decay](#idle-cache-decay)
- [Storage Pressure Eviction](#storage-pressure-eviction)
- [Pinned Entries](#pinned-entries)
- [Storage Layout & Filenaming](#storage-layout--filenaming)
- [The Metadata Index - Adapters, Capability Tiers & Persistence](#the-metadata-index-adapters-capability-tiers--persistence)
- [Inserting Entries Manually - `put()`](#inserting-entries-manually-put)
  - [Wire format on React Native - JSI fast path + bridge fallback](#wire-format-on-react-native-jsi-fast-path--bridge-fallback)
  - [Index & state sharing on React Native - JSI fast path + bridge fallback](#index--state-sharing-on-react-native-jsi-fast-path--bridge-fallback)
  - [Bridge-free downloads on React Native (JS core) - `downloadToStorage`](#bridge-free-downloads-on-react-native-js-core-downloadtostorage)
- [Zero-Copy Mapped Reads](#zero-copy-mapped-reads)
- [Cache maintenance & reconciliation](#cache-maintenance--reconciliation)
- [Service Worker - Do You Need One?](#service-worker-do-you-need-one)
  - [The two serving modes](#the-two-serving-modes)
  - [Rules of thumb](#rules-of-thumb)
  - [Blob URL lifecycle & `release()`](#blob-url-lifecycle--release-without-a-sw)
- [Service Worker](#service-worker)
  - [Setup](#setup-3-steps)
  - [Enriched Handle (SW-aware)](#enriched-handle-sw-aware)
  - [SW Range Video Serving (serve-and-fill)](#sw-range-video-serving-serve-and-fill)
  - [Multiple Cache Instances (SW Routing)](#multiple-cache-instances-sw-routing)
  - [Building an Offline PWA](#building-an-offline-pwa)
- [In-Memory Read Cache (Web / JS)](#in-memory-read-cache-web--js)
- [Video & Streaming Overview](#video--streaming-overview)
- [Video Streaming](#video-streaming)
  - [Web - `cache.stream()` (MSE + Service Worker)](#web-cachestream-mse--service-worker-auto-selected)
  - [Framework video bindings (simple vs streaming)](#framework-video-bindings-simple-vs-streaming)
  - [Component vs hook - do I need both?](#component-vs-hook-do-i-need-both)
  - [TeeBuffer - Zero-Copy Streaming](#teebuffer-zero-copy-streaming)
- [Web Video Playback - Service Worker vs MSE](#web-video-playback-service-worker-vs-mse)
- [Native Video Playback - DataSource & Resource Loader](#native-video-playback-datasource--resource-loader)
- [Composite Entries & Byte-Range Caching](#composite-entries--byte-range-caching)
- [HLS & DASH Streaming](#hls--dash-streaming)
  - [Three tiers: pick your level of control](#three-tiers-pick-your-level-of-control)
  - [`bitrate` - one knob for warm + playback](#bitrate-one-knob-for-warm--playback)
- [Third-Party Video Players](#third-party-video-players)
- [Video Prefetch Strategies](#video-prefetch-strategies)
- [Inline Video Player (Capacitor / Ionic)](#inline-video-player-capacitor--ionic)
- [Chunk-Level Video Eviction](#chunk-level-video-eviction)
- [Custom Cache Keys & Signed URLs for Streamed Video](#custom-cache-keys--signed-urls-for-streamed-video)
- [Third-Party Image Library Integration](#third-party-image-library-integration)
- [Offline Mobile Apps](#offline-mobile-apps)
- [Electron Integration](#electron-integration)
- [Cache Plugins](#cache-plugins)
  - [Installing Cache Plugins in Your App](#installing-cache-plugins-in-your-app)
- [C++ Core Internals](#c-core-libmediacache)
  - [Consuming the C++ core](#consuming-the-c-core)
- [Platform Feature Matrix](#platform-feature-matrix)
- [C API Reference](#c-api-reference)
- [Building](#building)
- [Testing](#testing)
- [Packaging & Distribution](#packaging--distribution)
- [Repository Structure](#repository-structure)
- [Versioning & Support](#versioning--support)
- [License](#license)

<!-- docs:/skip -->

---

## Architecture

MediaCache is built on **two parallel core engines** - a JavaScript engine for web and a C++17 engine for native platforms. Both provide the same capabilities (caching, eviction, streaming, events, metrics) through platform-idiomatic APIs. Hybrid frameworks use the appropriate engine per platform automatically.

```
  ┌──────────────────────────────────────────────────────────────────────────────────┐
  │                              Consumer Applications                               │
  ├──────────────────────────┬───────────────────────────┬───────────────────────────┤
  │            Web           │          Hybrid           │          Native           │
  │                          │                           │                           │
  │  React      Angular      │  React Native             │  iOS (Swift)              │
  │  Vue        Svelte       │  Flutter                  │  Android (Kotlin)         │
  │  Solid      Preact       │  Ionic / Capacitor        │  Desktop C++              │
  └──────────────┬───────────┴─────────────┬─────────────┴───────────┬───────────────┘
                 │                         │                         │
                 │                   ┌─────┴─────┐                   │
                 │              ┌────┘           └────┐              │
                 │            (web)               (native)           │
                 ▼              ▼                     ▼              ▼
  ┌──────────────────────────────────┐           ┌──────────────────────────────────┐
  │   media-cache (npm) - JS Core    │           │  libmediacache - C++17 Core      │
  │                                  │           │                                  │
  │  Core Engine                     │    ≈      │  RangeStore (mmap I/O)           │
  │  MediaCache.create()             │  equiv.   │  DownloadManager (priority queue)│
  │  StrategyEngine                  │  features │  StrategyEngine                  │
  │  EvictionManager (LRU/LFU/Decay) │           │  EvictionManager (LRU/LFU/Decay) │
  │  CacheStore (observable)         │           │  CacheIndex (persistent)         │
  │  EventEmitter                    │           │  EventEmitter                    │
  │  MetricsCollector                │           │  MetricsCollector                │
  │  Retry (per-status, backoff)     │           │  Retry Engine (backoff)          │
  │  Request Dedup                   │           │  BlockingReader (condvar)        │
  │                                  │           │  TeeBuffer (zero-copy)           │
  │  Storage Adapters                │           │  StreamingSession                │
  │  Cache API, IndexedDB, BlobUtil  │           │  MP4 Parser                      │
  │  RNFS, Expo FS, Node.js FS       │           │  Adaptive Prefetch               │
  │                                  │           │  ConnectivityObserver            │
  │  Framework Bindings              │           │                                  │
  │  React Hooks, Vue Composables    │           │  Native SDKs                     │
  │  Angular Service, Svelte Stores  │           │  MediaCacheKit (Swift/AVPlayer)  │
  │  Solid Primitives, Preact Hooks  │           │  media-cache-android (Kotlin/Exo)│
  │                                  │           │                                  │
  │  Video / Streaming               │           │  Cross-Platform Wrappers         │
  │  MSE Sessions, HLS Parser        │           │  media-cache-react-native        │
  │  DASH Parser, Service Worker     │           │  media_cache                     │
  │                                  │           │  media-cache-capacitor           │
  │  HTTP Adapters                   │           │                                  │
  │  fetch, Axios, ky, got, custom   │           │  PlatformHttp Interface          │
  │                                  │           │  NSURLSession, OkHttp, custom    │
  └──────────────────────────────────┘           └──────────────────────────────────┘

  ┌───────────────────────────────────────────────────────────────────────────────┐
  │                             Shared Concepts                                   │
  │                                                                               │
  │  Cache Strategies          Eviction              Video Prefetch               │
  │  Cache First, Network      LRU, LFU, Decay,      Progressive (~30s window)    │
  │  First, SWR, Cache Only,   TTL Expiry, Custom,    Full (entire file)          │
  │  Network Only              Pluggable Interface                                │
  │                                                                               │
  │  Events (16 types)         Metrics               Retry & Reconnect            │
  │  downloadProgress,         Hit Rate, Bandwidth    Fixed / Exponential /       │
  │  cacheHit, cacheEvicted,   Saved, Avg Latency,    Linear backoff,             │
  │  error, ...                Error Counts            Connectivity-aware         │
  └───────────────────────────────────────────────────────────────────────────────┘
```

**Web frameworks** (React, Vue, Angular, etc.) use the JS core directly - no native code, no build step, works in any browser. **Native apps** (iOS, Android, desktop) use the C++ core via platform-specific SDKs with deep player integration (AVPlayer, ExoPlayer). **Hybrid frameworks** (React Native, Ionic/Capacitor) use the JS core on web and the C++ core on native - the right engine is selected automatically per platform. **Flutter** uses the C++ core on Android, iOS, macOS, Linux, and Windows; **Flutter Web is not supported** - see the note under [Quick Start - Flutter](#flutter).

---

## Platforms & Bindings

### Web Frameworks (JS Core)

| Framework | Import | Key Exports |
|-----------|--------|-------------|
| **React** | `media-cache/react` | `<CacheProvider>`, `useCachedMedia()`, `useCachedVideo()`, `useVideoStream()`, `<CachedImage>`, `<CachedVideo>`, `<StreamingVideo>`, `<CacheBufferBar>` |
| **Vue** | `media-cache/vue` | `createCachePlugin()`, `useCachedMedia()`, `useCachedVideo()`, `useVideoStream()`, `<CachedImage>`, `<CachedVideo>`, `<StreamingVideo>`, `<CacheBufferBar>`, Vuex/Pinia adapters |
| **Angular** | `media-cache/angular` | `MediaCacheService`, `provideMediaCache()`, `MEDIA_CACHE_TOKEN` |
| **Svelte** | `media-cache/svelte` | `createCachedMediaStore()`, `createCachedVideoStore()`, `createVideoStreamStore()`, `cachedSrc` action |
| **Solid** | `media-cache/solid` | `createCachedMedia()`, `createCachedVideo()`, `createVideoStream()`, `<CachedImage>`, `<CachedVideo>`, `<StreamingVideo>`, `<CacheBufferBar>` |
| **Preact** | `media-cache/preact` | `<MediaCacheProvider>`, Preact-compatible hooks (same API as React) + `<CachedImage>`, `<CachedVideo>`, `<StreamingVideo>`, `<CacheBufferBar>` |
| **Vanilla JS** | `media-cache` | `MediaCache.create()`, `cache.stream()`, `cache.get()` |

### Hybrid Frameworks (JS Core on web, C++ Core on native)

| Framework | Package | Web Engine | Native Engine |
|-----------|---------|------------|---------------|
| **React Native** | `media-cache/react-native` + `media-cache-react-native` | JS (MSE) | C++ via NativeModules (AVPlayer / ExoPlayer) |
| **Ionic / Capacitor** | `media-cache-capacitor` | JS (MSE) | C++ via Capacitor bridge (AVPlayer / ExoPlayer) |

### Native Frameworks & Platforms (C++ Core)

| Platform | SDK | Player Integration | HTTP Backend |
|----------|-----|-------------------|--------------|
| **iOS / macOS** | `MediaCacheKit` (Swift Package) | AVPlayer via `AVAssetResourceLoaderDelegate` | NSURLSession |
| **Android** | `media-cache-android` (Kotlin) | ExoPlayer via `MediaCacheDataSource` | OkHttp |
| **Flutter** (Android / iOS) | `media_cache` + `media_cache_video_player` | - | C++ via MethodChannel (delegates to `media-cache-android` / `MediaCacheKit`) |
| **Flutter** (macOS / Linux / Windows) | `media_cache` | - | C++ via `dart:ffi` → `libmediacache` |
| **Desktop** | `libmediacache` (C++17) | Custom | Custom `PlatformHttp` |
| **Rust** | `mediacache` (over `mediacache-sys`) | Custom | Custom `HttpTransport`, or libcurl (`curl` feature) |

> **Flutter Web is not supported.** If you need media caching in a web build, target the `media-cache` npm package directly from your web entry point.

---

## Anatomy of MediaCache

MediaCache exposes an idiomatic API in every ecosystem - React hooks, a Swift
`Handle`, a Dart `Future`, a Kotlin coroutine - but underneath, a request
follows the same shape everywhere: it crosses from your app's runtime into a
shared engine, is deduplicated and resolved against cache or network, streams
bytes to storage, and unwinds back with a result. This page traces that
journey end to end, and shows exactly where each binding crosses a language
boundary.

The diagrams are [Mermaid](https://mermaid.js.org/). In the sequence diagrams,
participants left → right are the layers; an arrow crossing between
participants in different runtimes (JS ↔ native bridge, JNI, C ABI,
MethodChannel) is a **boundary crossing**. `->>` is a synchronous call (caller
blocked); `-->>` is a return or async completion; notes call out **which
thread, queue, or executor** each stretch runs on - the detail that explains
cancellation and teardown behaviour.

### Overview: one core, many front doors

Every platform funnels into one of two engines that implement the same
semantics: a TypeScript engine (`js/core`) for the web, and a
C++17 engine (`native/libmediacache`) for everything else. Native and hybrid
bindings are thin facades over the C++ core.

```mermaid
flowchart LR
    subgraph apps ["App code"]
        A_web["Web app (TS/JS)"]
        A_rn["React Native app (TS/JS)"]
        A_ion["Ionic / Capacitor app (TS/JS)"]
        A_flu["Flutter app (Dart)"]
        A_and["Android app (Kotlin)"]
        A_ios["iOS app (Swift)"]
    end

    subgraph js ["JS packages"]
        P_web["js/core<br/>(pure TS, no native)"]
        P_rn["js/react-native<br/>native-media-cache.ts + Handle.ts"]
        P_ion["js/capacitor<br/>index.ts + Handle.ts"]
    end

    subgraph darts ["Dart package"]
        P_flu["dart/media_cache<br/>MediaCacheChannel"]
    end

    subgraph natives ["Platform SDKs"]
        SDK_and["android/media-cache<br/>dev.mediacache.MediaCache (Kotlin)<br/>+ NativeBridge (JNI)"]
        SDK_ios["apple/MediaCacheKit<br/>MediaCache.swift + MCNativeCache (ObjC++)"]
    end

    CORE["native/libmediacache<br/>mediacache::MediaCache (C++)<br/>StrategyEngine · DownloadManager ·<br/>RangeStore · CacheIndex · EventEmitter"]

    A_web --> P_web
    A_rn --> P_rn
    A_ion --> P_ion
    A_flu --> P_flu
    A_and --> SDK_and
    A_ios --> SDK_ios

    P_rn -- "TurboModule / bridge" --> RNM_and["RN MediaCacheModule.kt"]
    P_rn -- "TurboModule / bridge" --> RNM_ios["RN MediaCacheModule.mm"]
    P_ion -- "Capacitor PluginCall" --> CAP_and["MediaCachePlugin.kt"]
    P_ion -- "Capacitor PluginCall" --> CAP_ios["MediaCachePlugin.swift"]
    P_flu -- "MethodChannel" --> FLU_and["FlutterMediaCachePlugin.kt"]
    P_flu -- "MethodChannel" --> FLU_ios["FlutterMediaCachePlugin.mm"]

    RNM_and --> SDK_and
    CAP_and --> SDK_and
    FLU_and -- "NativeBridge directly<br/>(skips Kotlin facade)" --> CORE
    RNM_ios -- "cppHandle directly<br/>(skips Swift facade)" --> CORE
    CAP_ios --> SDK_ios
    FLU_ios -- "C++ headers directly<br/>(skips Swift facade)" --> CORE

    SDK_and -- "JNI" --> CORE
    SDK_ios -- "ObjC++ / C ABI" --> CORE
```

Two structural facts explain most of what follows:

1. **Not every binding goes through the platform SDK facade.** Flutter's
   Android plugin calls `NativeBridge` (the JNI class) directly, its iOS plugin
   includes the C++ headers directly, and the React Native iOS module holds a
   raw `cppHandle`. The Kotlin `MediaCache` / Swift `MediaCacheKit` classes are
   facades for *native app developers*; cross-platform bindings mostly bypass
   them. Behaviour implemented in the C++ core is therefore shared by every
   binding, while facade-level behaviour applies only to its direct callers.
2. **`MediaCache::get` in C++ is blocking.** Every binding parks one of *its
   own* threads for the duration of a cold get - a Kotlin `Dispatchers.IO`
   thread, a GCD `.userInitiated` thread, a React Native `newCachedThreadPool`
   thread, a Flutter plugin worker, a Capacitor `Task.detached` thread. The
   async surface the app sees is manufactured by the binding, one layer above
   native. This is why disposal has to *drain* those threads - see
   [Disposal & teardown](#disposal--teardown).

### The request lifecycle

The chain below is the C++ core, shared by every native and hybrid binding -
only the caller thread differs. The web engine mirrors the same stages
(strategy resolution → leader/follower dedup → streamed fetch → storage) in a
single JS runtime; see the **Web** tab under
[Boundary crossings by platform](#boundary-crossings-by-platform).

```mermaid
sequenceDiagram
    participant B as Caller thread<br/>(binding-owned)
    participant MC as MediaCache::get<br/>media_cache.cpp
    participant SE as StrategyEngine<br/>strategy_engine.cpp
    participant DM as DownloadManager<br/>download_manager.cpp
    participant W as DM worker thread
    participant H as PlatformHttp<br/>(OkHttp / URLSession / curl)
    participant ST as RangeStore + CacheIndex

    B->>MC: get(url, opts)
    Note over MC: OpGuard: ++inflightOps_<br/>(destroy barrier counts from here)
    MC->>SE: StrategyEngine::get
    Note over SE: emit MediaRequested<br/>pick strategy (CacheFirst, …)
    SE->>ST: index lookup
    alt fresh cache hit
        ST-->>SE: entry
        SE-->>B: GetResult (no network)
    else miss → leader election
        Note over SE: fetchAndStore: first caller for key<br/>becomes LEADER, creates leaderPromise
        SE->>SE: fetchAndStoreLeader
        SE->>DM: enqueue(req, onComplete → promise)
        Note over DM: inFlight_ registry: dedup by key+range,<br/>completion callbacks stored for fan-out
        SE->>SE: future.get() - LEADER PARKS HERE
        DM-->>W: cv_.notify_one
        Note over W: dequeue · cancel gate ·<br/>retry/backoff loop
        W->>H: executeStreaming(req)
        H-->>W: chunks (streamed)
        W->>ST: RangeStore::writeRange per chunk
        Note over W: emit DownloadProgress<br/>(throttled per key)
        H-->>W: complete
        W->>DM: completion fan-out (inFlight_ callbacks)
        DM-->>SE: promise.set_value → future.get() wakes
        SE->>ST: CacheIndex::put, wholeFile
        Note over SE: emit DownloadCompleted, CacheStored
        SE->>SE: leaderPromise->set_value
        SE-->>B: GetResult
    end
    Note over MC: ~OpGuard: --inflightOps_, notify opsCv_
```

#### Leader / follower dedup

Concurrent requests for the same key never fetch twice. Dedup exists at **two
levels**: `StrategyEngine::fetchAndStore` (whole-get level - followers share
the leader's `GetResult`) and `DownloadManager::enqueue` (transfer level - the
same key+range subscribes to the in-flight download rather than enqueuing a
second one).

```mermaid
sequenceDiagram
    participant C1 as Caller 1 thread
    participant C2 as Caller 2 thread
    participant SE as StrategyEngine
    participant DM as DownloadManager

    C1->>SE: get(url) - miss
    Note over SE: no leader for key →<br/>C1 becomes leader,<br/>creates leaderPromise / shared_future
    SE->>DM: enqueue (network fetch starts)
    C2->>SE: get(url) - same key while in flight
    Note over SE: leader exists →<br/>C2 becomes FOLLOWER
    SE->>SE: C2 parks on shared.get()
    DM-->>SE: download complete
    SE-->>C1: GetResult (leader builds entry)
    Note over SE: leaderPromise->set_value
    SE-->>C2: same GetResult (shared future)
```

#### Prefetch batches

`MediaCache::prefetch` → `StrategyEngine::prefetch` → one `getAsync` per URL:
`++inflightAsync_`, a **detached `std::thread`** running the normal blocking
`get`, then `--inflightAsync_` + `asyncCv_.notify` on exit. It is
fire-and-forget; the only feedback is events. `stopAsync()` (teardown) sets
`asyncShuttingDown_` and waits for `inflightAsync_ == 0`.

> Android's Kotlin `prefetch()` differs: it launches `Dispatchers.IO`
> coroutines running `performBlockingGet` per item (drained by
> `backgroundJob.cancelAndJoin` on destroy) and never touches
> `StrategyEngine::prefetch`. iOS `prefetch()` uses the native path above.

#### Strategies

The strategy chosen for a `get` decides whether - and in what order - cache and
network are consulted.

| `CacheStrategy` | Behaviour |
| --- | --- |
| `CacheFirst` | Fresh hit → serve; else fetch and store |
| `NetworkFirst` | Fetch; fall back to cache / stale-if-error |
| `StaleWhileRevalidate` | Serve immediately (even stale) + revalidate in background |
| `CacheOnly` | Hit, or miss-error; never touches network |
| `NetworkOnly` | Always fetch fresh |

#### Events

`EventEmitter::emit` runs **on the emitting thread** (usually a DownloadManager
worker): it snapshots cache-level and per-key listeners under the lock, then
invokes them outside it. Each binding registers one native listener per
(instance, type) and fans out in its own runtime - see the per-platform tabs.

### Cancellation

`handle.cancel()` is non-blocking: the binding settles its own
promise/deferred immediately, and the native cancel propagates independently to
unblock the parked leader.

```mermaid
sequenceDiagram
    participant App as App code
    participant BH as Binding Handle<br/>(JS/Kotlin/Swift/Dart)
    participant DM as DownloadManager::cancel
    participant W as DM worker<br/>(parked in HTTP)
    participant H as Platform HTTP
    participant L as Leader thread<br/>(parked in future.get)

    App->>BH: handle.cancel()
    Note over BH: non-blocking: binding resolves its own<br/>promise/deferred as cancelled immediately
    BH->>DM: cancelDownload(cacheKey)  [boundary crossing]
    Note over DM: cancelled_[cacheKey] = true<br/>wake retryCv_ + connectivity waiters<br/>completion callbacks stay registered<br/>for the cancelled-completion fan-out
    DM->>H: http_->cancel(url) if key is active
    Note over H: OkHttp: cancel retained Call (any phase)<br/>URLSession: cancel retained task<br/>(per-call streaming sessions included)
    H-->>W: read aborts / task errors NSURLErrorCancelled
    W->>W: cancel gates → result "Cancelled"
    W->>DM: completion fan-out (inFlight_ callbacks)
    DM-->>L: promise set → future.get() wakes
    L-->>App: get() unwinds with cancelled result
```

A cancel can land while the transfer is in any of three phases; each has its
own mechanism for delivering the cancelled completion to the parked leader:

| Cancel lands while… | What unblocks the leader |
| --- | --- |
| request still **queued** | the worker's dequeue fast-path fires the cancelled completion; the `inFlight_` callbacks remain registered until that fan-out delivers them |
| worker **between attempts** (backoff / reconnect wait) | `retryCv_` / connectivity waiter wake-up, then the per-iteration gate fires the cancelled completion |
| request **on the wire** | the platform HTTP layer retains its own handle per request (OkHttp `Call`, `NSURLSessionTask`) and cancels it directly, aborting the transfer in any phase - waiting for headers or mid body-stream |

**What happens to the bytes that already landed** depends on what was being
fetched, and the rule is the same on both cores:

- A **whole-asset** `get()` - the ordinary case - either produces the whole
  asset or produces nothing. Its bytes are written straight over the key's
  file, so a partial transfer is a truncated copy that no later request resumes
  from; it is discarded along with any index row created for it. A cancelled
  key is a clean miss, not an entry that looks cached and serves an empty
  result.
- A **ranged** fetch, a streaming session, or `prefetchStream` keeps every range
  it completed. That is the point of them: a later session for the same key
  resumes from the cached head instead of starting over, which is what makes
  scrubbing and idle-cancel cheap.

A cancel that lands before the first body byte - while queued, in backoff, or
waiting on headers - never touches the cache, so an entry that was already
cached stays exactly as it was.

### Disposal & teardown

Because a blocking `get` parks a caller thread deep in native code, disposal
cannot simply free the cache - it must drain in-flight work first. The C++
destructor runs an ordered set of barriers:

```mermaid
flowchart LR
    A["binding pre-drain<br/>(Android: backgroundJob<br/>cancelAndJoin;<br/>Flutter Android:<br/>drainBackgroundWork)"] --> B["downloads_->cancelAll()"]
    B --> C["wait opsCv_:<br/>inflightOps_ == 0<br/>(OpGuard drain)"]
    C --> D["strategy_->stopAsync():<br/>inflightAsync_ == 0"]
    D --> E["wait warmCv_:<br/>prefetch warms == 0"]
    E --> F["stop eviction +<br/>periodic sync"]
    F --> G["downloads_->stop()<br/>(join workers)"]
    G --> H["index_->persist()"]
```

`cancelAll()` runs **first** so the OpGuard wait can make progress: a leader
parked in `future.get()` counts as an in-flight op, and cancellation (see
[Cancellation](#cancellation)) is what unblocks it.

### Boundary crossings by platform

Pick your platform to see the `get` boundary crossings, followed by how cancel,
disposal, and events behave there. The `C++ core` box in each diagram expands
to [The request lifecycle](#the-request-lifecycle).

<!-- docs:tabs -->

#### Request path (Web)

`js/core` runs entirely in one JS runtime - no boundary crossings.

```mermaid
sequenceDiagram
    participant App as App code
    participant MC as media-cache.ts<br/>MediaCache.create().get
    participant S as strategies.ts<br/>resolveWithStrategy
    participant Q as queue.ts<br/>DownloadQueue
    participant F as fetch + ReadableStream
    participant SA as Storage adapter<br/>(Cache API / OPFS / IndexedDB)

    App->>MC: get(url) → Handle (thenable)
    MC->>S: resolveWithStrategy
    S->>Q: enqueue - leader/follower dedup<br/>(inFlight map + subscriber count)
    Q->>F: leader: fetch(url), stream body
    F->>SA: write chunks + index entry
    F-->>Q: complete → fan out to subscribers
    Q-->>App: handle resolves with entry
```

Everything is Promises/microtasks on the main JS event loop (plus browser
internals for fetch/streams). There is no worker in the core get path; the
optional Service Worker is a separate serving realm, not part of `get()`.

- **cancel** - `handle.cancel()` aborts the caller's `AbortController` and
  decrements the queue subscriber count; the leader's fetch is aborted only
  when the *last* subscriber cancels (mirror of the C++ dedup semantics).
- **destroy** - `cache.destroy()`: stop eviction timers → remove listeners →
  unregister namespace, all synchronously; then the returned promise settles
  once the startup sync and any in-flight sweeps have drained and the index has
  been flushed. `await` it when the next thing you do touches the same storage
  (deleting the cache directory, most obviously); it never rejects, so
  fire-and-forget stays safe.
- **events** - direct in-process `CacheEventEmitter` callbacks.

#### Request path (React Native)

The app sees a JS `Handle`; native work runs on a thread-pool thread (Android)
or a concurrent GCD queue (iOS).

```mermaid
sequenceDiagram
    participant App as App code [JS thread]
    participant JS as native-media-cache.ts +<br/>Handle.ts
    participant BR as TurboModule / bridge
    participant M as MediaCacheModule.kt<br/>[newCachedThreadPool]
    participant K as MediaCache.kt<br/>getBlocking
    participant CPP as C++ core

    App->>JS: mc.get(url) → Handle (status: loading)
    Note over JS: Handle = Promise.race(work, cancelDeferred)
    JS->>BR: nm.get(instanceId, url, opts)  [async Promise]
    BR->>M: get() - work posted to pool thread
    M->>K: getBlocking → performBlockingGet
    K->>CPP: NativeBridge.get [JNI - pool thread parks]
    CPP-->>K: GetResult
    K-->>M: return
    M-->>BR: promise.resolve
    BR-->>JS: JS promise resolves
    JS-->>App: await handle → CachedMedia
```

iOS mirror: `MediaCacheModule.mm` → `dispatch_async` on the **concurrent**
`dev.mediacache.reactnative.get` queue → `cppHandle->get` directly (bypasses
Swift MediaCacheKit).

- **JSI** - used only for the byte fast paths (`__mc_readBytes`,
  `__mc_writeBytes`, `__mc_readRange`, composite/index helpers), not for
  get/cancel/destroy/events.
- **cancel** - `Handle.cancel()` resolves the JS cancel-deferred *immediately*
  (non-blocking by design) and fire-and-forgets `nm.cancelDownload` → module →
  SDK → C++ cancel. The JS handle settles before native finishes unwinding; a
  `destroy()` issued right after `cancel()` is sequenced safely by the teardown
  barriers.
- **destroy** - module `destroy` on the pool: unregister JSI instance → close
  video sessions → remove event subs → Kotlin `MediaCache.destroy()`
  (`cancelAndJoin` + `destroyCache`). iOS: unsubscribe, unregister, release
  `MCKitCache` → C++ destructor barriers do the draining.
- **events** - one native listener per (instance, type) →
  `RCTDeviceEventEmitter.emit("MediaCacheEvent")` (Android) /
  `sendEventWithName:` (iOS) → a single `NativeEventEmitter` stream, filtered in
  JS by instanceId/type/key.

#### Request path (Ionic / Capacitor)

On the native engine (`NativeMediaCache`) a Capacitor `PluginCall` crosses
into the native plugin, which uses the platform SDK facade on both platforms.
The JS engine (`JsMediaCache`) runs the `media-cache` core in the WebView
instead - the same path as the Web tab.

```mermaid
sequenceDiagram
    participant App as App code [JS/WebView]
    participant JS as NativeMediaCache +<br/>Handle.ts
    participant BR as Capacitor PluginCall
    participant P as MediaCachePlugin.kt<br/>[Dispatchers.IO]
    participant K as MediaCache.kt (SDK)
    participant CPP as C++ core

    App->>JS: cache.get(url) → Handle
    JS->>BR: rawPlugin.get({cacheId, url, options})
    BR->>P: get() → scope.launch(Dispatchers.IO)
    P->>K: MediaCache.get → Handle.await()
    K->>CPP: performBlockingGet → JNI [IO thread parks]
    CPP-->>K: GetResult
    K-->>P: resume
    P-->>BR: call.resolve
    BR-->>App: Promise resolves
```

iOS mirror: `MediaCachePlugin.swift` → `Task.detached(.userInitiated)` →
MediaCacheKit `MediaCache.get(...).value` - Capacitor **does** use the Swift
facade (unlike React Native and Flutter).

- **cancel** - `Handle.cancel()` → `cancelDownload` plugin call → SDK
  cancel → C++.
- **destroy** - plugin `destroy`: remove listeners → Android: SDK `destroy()`
  (`cancelAndJoin` + `destroyCache`); iOS: drop from the `caches` map → ARC
  dealloc → C++ teardown barriers.
- **events** - native listener → `notifyListeners("MediaCacheEvent")` →
  WebView; the JS `Handle` filters by key/cacheId.

#### Request path (Flutter)

A `MethodChannel` carries the call to the plugin, which reaches native
**directly** - skipping the Kotlin/Swift facades.

```mermaid
sequenceDiagram
    participant App as App code [Dart isolate]
    participant D as MediaCache +<br/>MediaCacheChannel (Dart)
    participant MC as MethodChannel<br/>'media_cache'
    participant P as FlutterMediaCachePlugin.kt<br/>[platform thread]
    participant W as plugin work pool<br/>[newCachedThreadPool]
    participant CPP as C++ core

    App->>D: MediaCache.get(url)
    D->>MC: invokeMethod('get', args)
    MC->>P: onMethodCall [main/platform thread]
    P->>W: runOffThread - never block platform thread
    W->>CPP: NativeBridge.get [JNI - worker parks]<br/>(skips Kotlin MediaCache facade)
    CPP-->>W: GetResult (JSON)
    W-->>P: Handler(mainLooper).post
    P-->>MC: result.success
    MC-->>App: Dart Future completes
```

iOS mirror: `FlutterMediaCachePlugin.mm` [main] → `dispatch_async` on the
concurrent `dev.mediacache.flutter.work` queue → `mediacache::MediaCache::get`
directly via C++ headers (skips Swift MediaCacheKit) → result hopped back to
main for `FlutterResult`.

- **cancel** - `Handle.cancel` (from `getLive`/`download`) →
  MethodChannel `cancelDownload` → `NativeBridge.cancelDownload` (Android, sync
  on the platform thread) / `cache->cancelDownload` (iOS, main).
- **dispose** - Dart `dispose()` → remove event registrations → MethodChannel
  `destroy` → Android `handleDestroy`: `cancelAllDownloads` →
  **`drainBackgroundWork()`** (plugin-level barrier: waits `inflightWork == 0`
  on the work pool) → `destroyCache`. iOS: `delete cache` - no plugin-side
  drain; the C++ teardown barriers do the work.
- **events** - C++ emitter → (Android) JNI callback → main-thread post →
  `EventChannel('media_cache/events')` sink / (iOS) `dispatch_async(main)` →
  `eventSink` → one broadcast stream in Dart, filtered per cache/handle.
- **video players** - `media_cache_video_player*` sit *above* this package: the
  controller uses `MediaCache` for the caching tiers and hands cached paths /
  native pointers into the platform `video_player` forks via their own
  channels.

On macOS, Linux and Windows there is no channel: `MediaCache` calls
`libmediacache` over `dart:ffi`. Every call that can block runs on one of a
pool of long-lived worker isolates, spawned as calls need them, up to eight,
so a cold `get` waits on a worker while the UI isolate keeps running. The
calls that can't block, such as `setOnline` and listener registration, stay on
the calling isolate. This is also what lets [Dart extensions](#extensions-in-dart)
work: their answers are delivered to the isolate that created the cache, which
is never blocked inside a cache call that is waiting for them.

#### Request path (iOS)

An iOS app uses the Swift `MediaCacheKit` facade, which bridges through
ObjC++ (`MCNativeCache`) into the C++ core.

```mermaid
sequenceDiagram
    participant App as App (any thread)
    participant SW as MediaCache.swift
    participant T as Task.detached +<br/>GCD global(.userInitiated)
    participant ON as MCNativeCache.mm<br/>(ObjC++ boundary)
    participant CPP as C++ core
    participant US as URLSessionPlatformHttp

    App->>SW: get(url) → Handle
    SW->>T: Handle.runBlocking on detached Task
    App-->>App: … continues - await handle.value suspends
    T->>ON: performBlockingGet → MCNativeCache.get
    ON->>CPP: _cache->get [GCD thread parks in native]
    CPP->>US: DM worker → executeStreaming<br/>per-call NSURLSession + delegate,<br/>semaphore-blocked
    US-->>CPP: streamed body
    CPP-->>ON: GetResult
    ON-->>T: return crosses ObjC++ back
    T-->>App: Handle resolves
```

There is also a plain **C ABI** (`mediacache_capi.cpp`: `mc_get`, `mc_on_event`,
`mc_destroy`, …) used by desktop/FFI consumers - the same core underneath.

- **cancel** - `Handle.cancel()`: `task.cancel()` + `cancelDownload` →
  `MCNativeCache` → `DownloadManager::cancel` →
  `URLSessionPlatformHttp::cancel` (cancels retained tasks - including the
  per-call streaming sessions the shared session can't see).
- **destroy** - `destroy()`, which `deinit` also calls: cancel
  `activeCancellables`, drop the foreground storage-pressure observer, flush
  the index → `MCNativeCache.dealloc` → `delete _cache` → C++ teardown
  barriers. Calling it twice is a no-op, so an app can persist at
  `applicationDidEnterBackground` and still be released normally. No
  Kotlin-style pre-drain; the native barriers are the drain.
- **events** - `_cache->on(...)` lambdas → ObjC/Swift blocks on the emitting
  thread.

#### Request path (Android)

An Android app uses the Kotlin `MediaCache` facade, which returns a coroutine
`Handle` and crosses into the C++ core via `NativeBridge` (JNI).

```mermaid
sequenceDiagram
    participant App as App (any thread)
    participant K as MediaCache.kt
    participant IO as Dispatchers.IO<br/>coroutine
    participant NB as NativeBridge<br/>(JNI boundary)
    participant CPP as C++ core
    participant OK as OkHttpExecutor.kt<br/>(JNI upcall)

    App->>K: get(url) → Handle
    K->>IO: async(SupervisorJob(backgroundJob)) [Deferred]
    App-->>App: … continues - Handle.await() suspends
    IO->>NB: performBlockingGet → NativeBridge.get
    NB->>CPP: Java_dev_mediacache_NativeBridge_get<br/>[IO thread parks in native]
    CPP->>OK: DM worker upcalls execute /<br/>openStream / readChunk / closeStream
    OK-->>CPP: streamed body
    CPP-->>NB: GetResult
    NB-->>IO: return crosses JNI back
    IO-->>App: Deferred completes → Handle.await resumes
```

- **cancel** - `Handle.cancel()`: cancel the `Deferred` + `cancelDownload(cacheKey)`
  → JNI → `DownloadManager::cancel` → JNI *upcall* → `OkHttpExecutor.cancel`
  (cancels retained `Call`s in any phase).
- **destroy** - `destroy()`: set `destroyed` → `runBlocking {
  backgroundJob.cancelAndJoin() }` (drains every get/prefetch coroutine - the
  binding-level barrier) → `NativeBridge.destroyCache` → C++ teardown barriers.
- **events** - C++ emitter → JNI `AttachCurrentThread` → Kotlin
  `EventCallback.onEvent` on the emitting native thread.

<!-- docs:/tabs -->

### At a glance

| | boundary into native | thread parked during `get` | binding pre-drain on destroy | cancel reaches HTTP via |
| --- | --- | --- | --- | --- |
| Web | - (pure JS) | - (async fetch) | - | `AbortController` |
| Android SDK | JNI (`NativeBridge`) | `Dispatchers.IO` coroutine | `backgroundJob.cancelAndJoin()` | JNI upcall → retained OkHttp `Call` |
| iOS SDK | ObjC++ (`MCNativeCache`) / C ABI | GCD `.userInitiated` | - (native barriers only) | retained `NSURLSessionTask` |
| React Native | RN bridge/TurboModule → JNI / `cppHandle` | RN module pool / `MCGetQueue` | Android: SDK `cancelAndJoin` · iOS: none | same as SDKs |
| Capacitor | PluginCall → SDK facades | `Dispatchers.IO` / `Task.detached` | Android: SDK `cancelAndJoin` · iOS: ARC dealloc | same as SDKs |
| Flutter | MethodChannel → JNI / C++ direct | plugin work pool / work queue | Android: `drainBackgroundWork()` · iOS: none | same as SDKs |

Together the last three columns describe the teardown contract: every thread a
binding parks during a blocking call is unblocked by cancellation before the
C++ destructor proceeds through its barriers (see
[Disposal & teardown](#disposal--teardown)).

---

## Quick Start

Pick your platform. Each quick start is self-contained and covers the same
ground: install, create a cache, then pull four things through it - an image,
a stream-while-cache video, a download-then-play video, and a JSON API
response. The **complete config surface** and **per-request
options** for every platform live in [Configuration](#configuration) and
[Per-Request Options](#per-request-options); body readers are covered in
[Reading Cached Data](#reading-cached-data).

<!-- docs:tabs -->

### React

One package - the React bindings are the `media-cache/react` sub-path:

```bash npm2yarn
npm install media-cache
```

```tsx
import { useEffect, useState } from "react"
import { MediaCache } from "media-cache"
import { CacheApiStorageAdapter } from "media-cache/web"
import {
  CacheProvider,
  useCachedMedia,
  CachedImage,
  CachedVideo,
  StreamingVideo,
} from "media-cache/react"

// Create the cache once at app startup
const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter({ cacheName: "my-cache" }),
  maxSizeBytes: 500 * 1024 * 1024,
  strategy: "cache-first",
})

function App() {
  return (
    <CacheProvider value={cache}>
      <Gallery />
    </CacheProvider>
  )
}

function Gallery() {
  // Hook-based usage
  const { src, loading, error } = useCachedMedia("https://cdn.example.com/hero.jpg")
  if (loading) return <Spinner />

  return (
    <>
      <img src={src} />

      {/* Component-based usage */}
      <CachedImage source={{ uri: "https://cdn.example.com/thumb.jpg" }} />

      {/* Video, stream-while-cache - playback starts immediately while the
          cache fills behind the playhead. Wraps cache.stream(). */}
      <StreamingVideo
        source={{ uri: "https://cdn.example.com/movie.webm" }}
        options={{ mimeType: 'video/webm; codecs="vp9"' }}
        controls
      />

      {/* Video, download-then-play - the whole file is cached via cache.get(),
          then plays from a local src. Best for short clips. */}
      <CachedVideo source={{ uri: "https://cdn.example.com/clip.mp4" }} controls />
    </>
  )
}

// Not only media: a JSON API response is an entry like any other. `entry` is
// the CachedMedia, which carries the body readers.
function Version() {
  const { entry } = useCachedMedia("https://api.example.com/config.json", {
    strategy: "stale-while-revalidate",   // render the cached copy, refresh behind it
  })
  const [config, setConfig] = useState<{ version: number } | null>(null)
  useEffect(() => {
    entry?.json<{ version: number }>().then(setConfig)
  }, [entry])

  return <p>v{config?.version ?? "…"}</p>
}
```

> **Two video tiers, every framework.** `<StreamingVideo>` (hook:
> `useVideoStream`) is **stream-while-cache** - it wraps
> [`cache.stream()`](#web-cachestream-mse--service-worker-auto-selected) and
> manages the handle's lifecycle for you (attach on mount, teardown on
> unmount), so you only reach for `cache.stream()` directly in vanilla JS or
> custom player integrations. `<CachedVideo>` (hook: `useCachedVideo`) is
> **download-then-play** - the file becomes a first-class cache entry via
> `cache.get()` and plays from a local src; best for short clips. The same
> pair exists in every binding - Vue and Preact export the same two
> components, Solid has `createVideoStream`/`createCachedVideo` plus the
> components, Svelte has `createVideoStreamStore`/`createCachedVideoStore`,
> Angular has `MediaCacheService.videoStream()`. Full comparison:
> [Framework video bindings (simple vs streaming)](#framework-video-bindings-simple-vs-streaming).

### Vue

One package - the Vue bindings are the `media-cache/vue` sub-path:

```bash npm2yarn
npm install media-cache
```

```vue
<script setup>
import * as vue from "vue"
import { useMediaCache, useCachedMedia, CachedVideo, StreamingVideo } from "media-cache/vue"

const cache = useMediaCache(vue)
const image = useCachedMedia(cache, "https://cdn.example.com/hero.jpg", undefined, vue)

// Streaming-tier options - mimeType is required for MSE
const streamOptions = { mimeType: 'video/webm; codecs="vp9"' }

// Not only media: a JSON API response is an entry like any other. `entry` is
// the CachedMedia, which carries the body readers.
const api = useCachedMedia(cache, "https://api.example.com/config.json", { strategy: "stale-while-revalidate" }, vue)
const config = vue.ref(null)
vue.watchEffect(async () => {
  config.value = (await api.entry.value?.json()) ?? null
})
</script>

<template>
  <img v-if="image.src.value" :src="image.src.value" />

  <!-- Video, stream-while-cache (wraps cache.stream) -->
  <StreamingVideo :source="{ uri: 'https://cdn.example.com/movie.webm' }" :options="streamOptions" controls />

  <!-- Video, download-then-play (cache.get) -->
  <CachedVideo :source="{ uri: 'https://cdn.example.com/clip.mp4' }" controls />

  <p v-if="config">v{{ config.version }}</p>
</template>
```

```typescript
// main.ts - install the plugin
import { createApp } from "vue"
import { MediaCache } from "media-cache"
import { createCachePlugin } from "media-cache/vue"
import { CacheApiStorageAdapter } from "media-cache/web"

const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter({ cacheName: "my-cache" }),
  maxSizeBytes: 500 * 1024 * 1024,
})

const app = createApp(App)
app.use(createCachePlugin(cache))
```

Pinia and Vuex adapters are also available:

```typescript
import { createPiniaCacheStore, createVuexPlugin } from "media-cache/vue"
```

### Angular

One package - the Angular bindings are the `media-cache/angular` sub-path:

```bash npm2yarn
npm install media-cache
```

```typescript
// app.config.ts
import { provideMediaCache } from "media-cache/angular"
import { CacheApiStorageAdapter } from "media-cache/web"

export const appConfig = {
  providers: [
    provideMediaCache({
      storage: new CacheApiStorageAdapter({ cacheName: "my-cache" }),
      maxSizeBytes: 500 * 1024 * 1024,
    }),
  ],
}
```

```typescript
// gallery.component.ts
import { Component, inject } from "@angular/core"
import { MediaCacheService } from "media-cache/angular"

@Component({
  selector: "app-gallery",
  template: `<img [src]="imageUri" /><p>v{{ version }}</p>`,
})
export class GalleryComponent {
  private cache = inject(MediaCacheService)
  imageUri = ""
  version?: number

  ngOnInit() {
    // Every service method returns a CacheObservable - subscribe to it.
    // `watchMedia()` is the long-lived variant that keeps emitting through
    // stale-while-revalidate refreshes.
    this.cache.get("https://cdn.example.com/hero.jpg").subscribe((media) => {
      this.imageUri = media.src
    })

    // Not only media: a JSON API response is an entry like any other, and the
    // emitted CachedMedia carries the body readers.
    this.cache.get("https://api.example.com/config.json").subscribe(async (media) => {
      this.version = (await media.json<{ version: number }>()).version
    })
  }
}
```

```typescript
// player.component.ts - stream-while-cache (wraps cache.stream());
// for download-then-play just use cache.get() and bind result.src as above.
import { Component, ElementRef, ViewChild, inject } from "@angular/core"
import { MediaCacheService, VideoStreamHandle } from "media-cache/angular"

@Component({ selector: "app-player", template: `<video #player controls></video>` })
export class PlayerComponent {
  @ViewChild("player") player!: ElementRef<HTMLVideoElement>
  private cache = inject(MediaCacheService)
  private stream?: VideoStreamHandle

  ngAfterViewInit() {
    this.stream = this.cache.videoStream("https://cdn.example.com/movie.webm", {
      mimeType: 'video/webm; codecs="vp9"',   // required for MSE
    })
    this.stream.attachTo(this.player.nativeElement)
  }

  ngOnDestroy() {
    this.stream?.destroy()
  }
}
```

### Svelte

One package - the Svelte stores are the `media-cache/svelte` sub-path:

```bash npm2yarn
npm install media-cache
```

```svelte
<script>
  import { onMount } from "svelte"
  import {
    createCachedMediaStore,
    createCachedVideoStore,
    createVideoStreamStore,
    cachedSrc,
  } from "media-cache/svelte"
  import { cache } from "./cache.js"   // your MediaCache.create() instance

  const image = createCachedMediaStore(cache, "https://cdn.example.com/hero.jpg")

  // Video, stream-while-cache (wraps cache.stream) - attach to the element
  let playerEl
  const stream = createVideoStreamStore(cache, "https://cdn.example.com/movie.webm", {
    mimeType: 'video/webm; codecs="vp9"',   // required for MSE
  })
  onMount(() => stream.attachTo(playerEl))

  // Video, download-then-play (cache.get)
  const clip = createCachedVideoStore(cache, "https://cdn.example.com/clip.mp4")

  // Not only media: a JSON API response is an entry like any other. `entry` is
  // the CachedMedia, which carries the body readers.
  const api = createCachedMediaStore(cache, "https://api.example.com/config.json")
  let config = null
  $: void $api.entry?.json().then((v) => (config = v))
</script>

<img use:cachedSrc={{ cache, url: "https://cdn.example.com/thumb.jpg" }} />

{#if $image.src}
  <img src={$image.src} />
{/if}

<video bind:this={playerEl} controls />

{#if $clip.src}
  <video src={$clip.src} controls />
{/if}

{#if config}
  <p>v{config.version}</p>
{/if}
```

### Solid

One package - the Solid primitives are the `media-cache/solid` sub-path:

```bash npm2yarn
npm install media-cache
```

```tsx
import { createEffect, createSignal, Show } from "solid-js"
import { MediaCache } from "media-cache"
import { CacheApiStorageAdapter } from "media-cache/web"
import {
  CacheProvider,
  createCachedMedia,
  CachedImage,
  CachedVideo,
  StreamingVideo,
} from "media-cache/solid"

// Create the cache once at app startup
const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter({ cacheName: "my-cache" }),
  maxSizeBytes: 500 * 1024 * 1024,
  strategy: "cache-first",
})

function App() {
  return (
    <CacheProvider value={cache}>
      <Gallery />
    </CacheProvider>
  )
}

function Gallery() {
  const image = createCachedMedia(() => "https://cdn.example.com/hero.jpg")

  // Not only media: a JSON API response is an entry like any other. `entry` is
  // the CachedMedia, which carries the body readers.
  const api = createCachedMedia(() => "https://api.example.com/config.json")
  const [config, setConfig] = createSignal<{ version: number } | null>(null)
  createEffect(() => {
    api().entry?.json<{ version: number }>().then(setConfig)
  })

  return (
    <>
      <Show when={image().src}>
        <img src={image().src} />
      </Show>
      <CachedImage source={{ uri: "https://cdn.example.com/thumb.jpg" }} />

      {/* Video, stream-while-cache (wraps cache.stream) */}
      <StreamingVideo
        source={{ uri: "https://cdn.example.com/movie.webm" }}
        options={{ mimeType: 'video/webm; codecs="vp9"' }}
        controls
      />

      {/* Video, download-then-play (cache.get) */}
      <CachedVideo source={{ uri: "https://cdn.example.com/clip.mp4" }} controls />

      <p>v{config()?.version ?? "…"}</p>
    </>
  )
}
```

### Preact

One package - the Preact bindings are the `media-cache/preact` sub-path:

```bash npm2yarn
npm install media-cache
```

Same hooks and components as React - swap the import path. The one naming
difference is the provider, which is `<MediaCacheProvider>` here:

```tsx
import { useEffect, useState } from "preact/hooks"
import {
  MediaCacheProvider,
  useCachedMedia,
  CachedImage,
  CachedVideo,
  StreamingVideo,
} from "media-cache/preact"
import { MediaCache } from "media-cache"
import { CacheApiStorageAdapter } from "media-cache/web"

const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter({ cacheName: "my-cache" }),
  maxSizeBytes: 500 * 1024 * 1024,
})

function App() {
  return (
    <MediaCacheProvider value={cache}>
      <Gallery />
    </MediaCacheProvider>
  )
}

function Gallery() {
  const { src, loading } = useCachedMedia("https://cdn.example.com/hero.jpg")

  // Not only media: a JSON API response is an entry like any other. `entry` is
  // the CachedMedia, which carries the body readers.
  const api = useCachedMedia("https://api.example.com/config.json")
  const [config, setConfig] = useState(null)
  useEffect(() => {
    api.entry?.json().then(setConfig)
  }, [api.entry])

  if (loading) return <div>Loading...</div>

  return (
    <>
      <img src={src} />
      <CachedImage source={{ uri: "https://cdn.example.com/thumb.jpg" }} />

      {/* Video, stream-while-cache (wraps cache.stream) */}
      <StreamingVideo
        source={{ uri: "https://cdn.example.com/movie.webm" }}
        options={{ mimeType: 'video/webm; codecs="vp9"' }}
        controls
      />

      {/* Video, download-then-play (cache.get) */}
      <CachedVideo source={{ uri: "https://cdn.example.com/clip.mp4" }} controls />

      <p>v{config?.version ?? "…"}</p>
    </>
  )
}
```

### Vanilla JS / TypeScript

One package - the browser storage adapters are the `media-cache/web` sub-path:

```bash npm2yarn
npm install media-cache
```

```typescript
import { MediaCache } from "media-cache"
import { CacheApiStorageAdapter } from "media-cache/web"

const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter({ cacheName: "my-cache" }),
  maxSizeBytes: 500 * 1024 * 1024,
  strategy: "cache-first",
})

const handle = cache.get("https://cdn.example.com/hero.jpg")
await handle
img.src = handle.src!   // blob: URL - or the original URL when a SW is controlling

// Without a Service Worker, `src` is a blob: URL that pins the cached bytes
// in memory until revoked. When the element is done with it, release it:
handle.release()

// Video streaming (stream-while-cache) - one call, auto-selects the path:
// MSE feed, or SW serve-and-fill when a Service Worker controls the page.
const stream = cache.stream("https://cdn.example.com/video.mp4", {
  prefetchSeconds: 3,          // before playback: warm the first 3s, once
  fetchAheadSeconds: 10,       // during playback: keep ~10s cached ahead of the playhead (default 10)
})
await stream.ready             // probed + manifest registered → serveable
videoElement.src = stream.src  // MSE object URL, or SW-served src

// Not only media: a JSON API response is an entry like any other. Awaiting the
// handle gives you the CachedMedia, which carries the body readers - no blob
// URL involved, and nothing to release.
const config = await (await cache.get("https://api.example.com/config.json", {
  strategy: "stale-while-revalidate",   // render the cached copy, refresh behind it
})).json()
```

The framework hooks above call `release()` for you on unmount - in vanilla JS
it's your call to make. If you'd rather have no blob URLs at all, add the
optional Service Worker: `src` then stays the original URL and there is
nothing to release. See
[Service Worker - Do You Need One?](#service-worker-do-you-need-one) for the
trade-offs and [Service Worker](#service-worker) for the 3-step setup. For
streaming options (download modes, prefetch, HLS/DASH) see
[Web - `cache.stream()`](#web-cachestream-mse--service-worker-auto-selected).

**No bundler?** An IIFE build ships in the package - everything hangs off a
`MediaCache` global. Serve it from your own origin: copy
`node_modules/media-cache/dist/media-cache.global.min.js` to wherever your
static assets live, and point a `<script>` at that.

```html
<script src="/vendor/media-cache.global.min.js"></script>
<script>
  var cache = MediaCache.MediaCache.create({
    storage: new MediaCache.CacheApiStorageAdapter({ cacheName: "my-cache" }),
    maxSizeBytes: 500 * 1024 * 1024,
  })
  cache.get("https://cdn.example.com/hero.jpg").then(function (result) {
    console.log("cached:", result.fromCache)
  })
</script>
```

The unminified `media-cache.global.js` sits beside it, and both are reachable
through the package exports as `media-cache/global` and `media-cache/global/min`
if your setup can resolve those.

### React Native

React Native has one cache interface, `MediaCache`, and two engines that implement it:

| Engine | Class | Package | Bridge | Video Streaming | When to use |
|--------|-------|---------|--------|-----------------|-------------|
| **JS core** | `JsMediaCache` | `media-cache/react-native` | - | MSE (web only) | Web / React Native Web, or when native compilation isn't needed |
| **C++ core** | `NativeMediaCache` | `media-cache-react-native` | TurboModules / NativeModules | `<CachedVideo>` / `<StreamingVideo>` (ExoPlayer / AVPlayer) | iOS / Android - C++ core with streaming video |

The hooks, the components and the state layer take a `MediaCache`, so code
below the provider doesn't depend on which engine it was given. You name an
engine once, when you create the cache.

The native engine wraps the same Android (`media-cache-android`) and iOS (`MediaCacheKit`) SDKs used by the native demo apps. It needs React Native 0.71 or later, and supports **every architecture and both JavaScript engines, with the same features on each**. The architecture is detected at runtime, so there is nothing to configure:

| Architecture | Native calls | JSI fast path |
|---|---|---|
| **New Architecture - bridgeless** (Fabric + TurboModules, no `RCTBridge`; the default from RN 0.76) | TurboModule, generated from the TypeScript spec (`NativeMediaCache.ts`) | iOS installs it eagerly from `getTurboModule:` through the TurboModule `CallInvoker`, because there is no `RCTBridge` to take the runtime from. Android takes the runtime from `javaScriptContextHolder` on the first body read or `put`. |
| **New Architecture - bridge mode** (Fabric + TurboModules + legacy bridge) | TurboModule | The synchronous `installJSI()` method takes the runtime from `RCTBridge.runtime` on iOS and `javaScriptContextHolder` on Android. |
| **Old Architecture** (Paper + bridge) | `NativeModules.MediaCacheNative` - `TurboModuleRegistry` is empty here, and the fallback is automatic | Same `installJSI()` as bridge mode. React Native only builds a library's C++ for the new architecture, so on Android the binding builds its JSI library itself. |

**What JSI changes, and what it doesn't.** Every method is an async native call returning a Promise, on every architecture, and the work runs off the JS thread. JSI is only about moving bytes and reading the index: body reads (`data()` / `text()` / `json()`), `put` with bytes, byte ranges, composite members, and the index behind the reactive state layer. With JSI those are synchronous host functions that hand an `ArrayBuffer` straight to or from C++. Without it, the same calls go over the bridge as base64, about a third more data on the wire, with identical results. So a runtime where JSI can't be installed is slower at moving bytes and correct at everything. `typeof globalThis.__mc_readBytes === 'function'` tells you which one you have.

**JavaScript engines.** Hermes and JavaScriptCore both work, on either architecture. JSI is React Native's engine-neutral C++ interface, so the fast path is the same code on both, with one difference: React Native's JavaScriptCore can't wrap native memory in an `ArrayBuffer`, so there reads copy the bytes once into a buffer JS allocates. Writes are zero-copy on both. Android's JavaScriptCore (`jsc-android`) is a 2019 WebKit build without `BigInt` or `atob` / `btoa`. The core uses none of them, and [a test](js/core/src/__tests__/engine-portability.test.ts) fails if any appear, so no polyfills are needed. In an Expo app you switch engines with `"jsEngine": "jsc"` in the app config.

Multiple independent cache instances are supported. Detox runs the same suite against each architecture and engine: set `RN_ARCH=old` and/or `RN_JS_ENGINE=jsc` on `make e2e-rn-android` / `make e2e-rn-ios` (the default is new architecture on Hermes), and the case `tier3 jsi index: zero-copy index is installed and matches the bridge` asserts it got the runtime it asked for. The body-method paths are covered by `body methods: actually dispatch through JSI (not fetch fallback)` and `body methods: native bridge fallback path also returns correct bytes` in [`examples/rn/e2e/cache-integration.test.ts`](examples/rn/e2e/cache-integration.test.ts).

#### Installation

A package is an engine. `media-cache` ships the JavaScript engine, the hooks,
the storage adapters and the video components that render a `<video>` element
under React Native Web; `media-cache-react-native` ships the C++ engine and the
video components that render the native player. What you install follows from
which engine runs where - nothing forces you to carry both:

| What you ship | Install | Notes |
|---|---|---|
| iOS + Android on the C++ core | `media-cache-react-native` | The JS engine is never loaded, so it isn't installed either. This package exports `MediaCache.create` and a `<CacheProvider>` too, which covers the components; without a provider they take `cacheInstanceId={cache.instanceId}`. The reactive hooks (`useCachedMedia` and friends) live in `media-cache` - add it and import them from `media-cache/react-native/hooks`, which is the same hooks without the JS engine (see below). |
| iOS + Android on the JS core | `media-cache` | No native build, so this is the Expo Go path. `<CachedVideo>` / `<StreamingVideo>` render a native view and are not available here; drive your own player from `useCachedMedia`. |
| React Native Web | `media-cache` | The engine runs in the browser against the Cache API or OPFS, and the components render a `<video>` element. The binding is not needed. |
| C++ core on device **and** React Native Web | both | Import components from `media-cache-react-native` on both: its web entry forwards them to the core, so one import path serves device and browser. |

```bash npm2yarn
# C++ core on iOS / Android
npm install media-cache-react-native

# JS core - Expo Go, React Native Web, or any build without native compilation
npm install media-cache
```

The C++ core arrives as a native dependency, so iOS needs a pod install after
it (Android's Gradle sync pulls `media-cache-android` on the next build). The
JS-core line needs neither:

```bash
cd ios && pod install && cd ..
```

`media-cache` is an *optional* peer of `media-cache-react-native` and is meant
literally: nothing reachable from the binding's native entry imports it, and
[a test in the binding](js/react-native/src/__tests__/native-graph.test.ts)
walks the module graph the way Metro does to keep it that way. The web entry is
the exception, deliberately - reaching it means a web bundler already chose the
`"browser"` field, where the core is present by definition.

##### Hooks on the C++ engine, without the JS one

The reactive layer - `useCachedMedia`, `useCacheState`, the `CacheStore`, the
Redux / Zustand / MobX bindings, `<CacheBufferBar>` - works against the
`MediaCache` interface that *both* engines implement, so it is useful to an app
running the C++ engine. It ships in `media-cache` because that is where it is
written, and importing it from `media-cache/react-native` would bring the
JavaScript engine along: Metro does not tree-shake, so one import from an entry
pulls that entry's whole graph, and `JsMediaCache` puts the engine in it.

`media-cache/react-native/hooks` is the same code with the engine left out of
the graph - 20 KB minified against 223 KB:

```tsx
// C++ engine for the cache, media-cache for the reactive layer only.
import { MediaCache, NativeMediaCache, CacheProvider } from "media-cache-react-native";
import { useCachedMedia, useCacheState } from "media-cache/react-native/hooks";
```

Both paths export the same names and share one copy of the store and the
context, so `media-cache/react-native` still works and mixing the two is safe -
the subpath only narrows what your bundle has to carry. `usePlayerAdapter` is
the one hook absent from it, because it takes the JS engine specifically (a
`JsMediaCache`, or the core's own cache) rather than any `MediaCache`; import it
from `media-cache/react-native`.
[`make check-entry-graphs`](scripts/check_entry_graphs.mjs) walks the built
bundle and fails if anything ever reconnects the two.

Both paths resolve on any Metro version without setting
`unstable_enablePackageExports`: each subpath ships a directory that older
resolvers follow, so nothing needs enabling in `metro.config.js`.

Same-named components on both sides means app code moves between engines
unchanged. The props are asserted mutually assignable by
[a conformance test](js/react-native/src/__tests__/video-props-conformance.test.ts),
with two documented exceptions: `options` takes each engine's own request bag,
and `cache` is web-only.

#### Creating the cache and wrapping your app

Create a single cache instance at app startup and wrap your app with `<CacheProvider>`. All hooks and `<CachedVideo>` components consume this shared instance automatically.

`MediaCache.create` takes a **factory function** per platform - `ios`, `android`, `web`, and `macos` / `windows` / `default` if you need them - and invokes only the one matching the current runtime. So a single, non-conditional call works on iOS / Android / Web without any `Platform.OS` branching, and each engine is only created on the platforms you gave it. On Web, `NativeMediaCache` resolves to a throwing stub via the package's `"browser"` field, so the native bridge code is never bundled either. Both packages export `MediaCache.create`, so an app that installs only `media-cache-react-native` writes the same call.

Each factory calls one engine's `create`, and is type-checked against that engine's config: `storage` on `NativeMediaCache.create`, or `location` on `JsMediaCache.create`, is a compile error. `MediaCache.create` is **async** because the factories are (`NativeMediaCache.create()` opens the native cache before resolving):

```tsx
import { useEffect, useState } from "react";
// Each engine comes from its own package: the JS engine from `media-cache`,
// the C++ engine from `media-cache-react-native`.
import { CacheProvider, MediaCache, JsMediaCache } from "media-cache/react-native";
// On web, `NativeMediaCache` resolves to a throwing stub (via the package's
// `"browser"` field) - it's never invoked unless you call it, and the factory
// pattern below guarantees you only call the right one for the current runtime.
import { NativeMediaCache } from "media-cache-react-native";

export default function App() {
  const [cache, setCache] = useState<MediaCache | null>(null);

  useEffect(() => {
    MediaCache.create({
      ios: () => NativeMediaCache.create({
        name: "mediacache",            // subdirectory under the resolved location
        location: "cache",        // "cache" | "files" | "documents" (default: "cache")
        maxSizeBytes: 500 * 1024 * 1024,
      }),
      android: () => NativeMediaCache.create({
        name: "mediacache",
        location: "cache",
        maxSizeBytes: 500 * 1024 * 1024,
      }),
      web: () => {
        // Keep the web subpath inside the factory so browser-only code is
        // never *evaluated* on a device - the factory for another platform
        // is not called. `require()` rather than `await import()` because
        // Metro wants it on Expo Web. Note this is about evaluation, not
        // bundle size: webpack and vite drop the unused subpath, Metro does
        // not tree-shake and ships it either way.
        const { CacheApiStorageAdapter } = require("media-cache/web");
        return JsMediaCache.create({
          name: "mediacache",
          storage: new CacheApiStorageAdapter(),  // browser Cache API → durable, range-friendly
          maxSizeBytes: 500 * 1024 * 1024,
        });
      },
    }).then(setCache);
  }, []);

  if (!cache) return null;            // or a splash screen

  return (
    <CacheProvider value={cache}>
      <YourApp />
    </CacheProvider>
  );
}
```

The result is typed by the factories you passed. Give it only
`NativeMediaCache` factories and you get a `NativeMediaCache`, so native-only
members such as `checkStoragePressure()` need no cast. A mixed map like the one
above gives `NativeMediaCache | JsMediaCache`: everything on `MediaCache` is
callable directly, and `cache instanceof NativeMediaCache` reaches the rest.

> **Why lazy-load `media-cache/web` inside the `web` factory?** Static
> top-level imports from `media-cache/web` are safe in the sense that the
> classes themselves don't run browser-only code at import time, but
> bundlers can't tree-shake imports that are referenced from a code path
> that *might* execute. Putting the require inside the `web:` factory body
> guarantees Metro / Hermes never attempt to evaluate browser modules on
> iOS / Android, and that webpack / vite can split it cleanly on the web
> side. If you'd rather use a static import, `import { CacheApiStorageAdapter } from "media-cache/web"` at the top of your file works on every
> bundler we test against - see `test-app-rn` for the require-style
> reference implementation.

> **Storage adapter choice on web.** `CacheApiStorageAdapter` (browser
> Cache API) is the recommended default - it's durable, supports HTTP
> range responses out of the box, and integrates with the optional
> Service Worker for streaming video. Full comparison of every adapter
> (Cache API, OPFS, IndexedDB, memory, filesystem) and the pluggable index:
> [Pluggable Storage & Index](#pluggable-storage--index).

> **Metro hot reload / Fast Refresh caveat.** A cache `name` identifies a
> live instance - Fast Refresh re-runs the effect above and creates a
> **second** native instance over the same directory without destroying the
> first. Guard the creation at module scope: see [Hot reload during
> development](#hot-reload-during-development).

> **How the platform is worked out.** The core's `MediaCache.create` looks, in
> order, at a tag on `globalThis` that `media-cache-react-native` sets when it
> loads, then a DOM check for plain-web callers, then `Platform.OS` from
> `react-native` itself. Asking `react-native` covers an app that imports the
> binding inside the `ios`/`android` factory, so it has not loaded yet at the
> moment the platform is needed. (The binding's own `MediaCache.create` reads
> the tag alone: its entry has set it by the time you can call it.) It happens only in a React Native runtime - `react-native` being
> installed is not the same thing as running on a device, and in Node it resolves
> to the iOS build, which would have a server-rendered app quietly choosing the
> native engine. It is also always an `import()`, never a `require()` by name:
> under Metro the latter is fatal in release builds specifically, however well
> guarded it looks (`js/core/src/platform-tag.ts` has the mechanism).
>
> If it still cannot tell, `MediaCache.create` rejects rather than guess.
> Pass `platform` to settle it yourself - worth doing on an unusual runtime, or
> in a test:
>
> ```tsx
> import { Platform } from "react-native";
>
> await MediaCache.create({ platform: Platform.OS, ios: …, android: …, web: … });
> ```

##### Coming from `createReactNativeCache`

The earlier names have been removed, so code that used them needs the
replacements below. One old call still compiles but means something new: the
binding's `MediaCache.create(config)` now takes the per-platform map above, so
a call that passed a native config there moves to
`NativeMediaCache.create(config)`.

| Before | Now |
|---|---|
| `createReactNativeCache({ backends: { ios, android, web } })` | `MediaCache.create({ ios, android, web })` |
| `createReactNativeCache({ platform, backends })` | `MediaCache.create({ platform, ...backends })` |
| `const { backend, store } = await createReactNativeCache({ …, createStore: true })` | `const cache = await MediaCache.create({ … })`, then `const store = createBackendCacheStore(cache)` |
| `createNativeBackend(config)` | `NativeMediaCache.create(config)` |
| `createJSBackend(config)` | `JsMediaCache.create(config)` |
| `MediaCache.create(nativeConfig)` from `media-cache-react-native` | `NativeMediaCache.create(nativeConfig)` |
| `MediaCacheBackend`, `NativeBackend`, `JsBackend` (types) | `MediaCache`, `NativeMediaCache`, `JsMediaCache` |
| `MediaCacheConfig` from `media-cache-react-native` | `NativeMediaCacheConfig` (and `JsMediaCacheConfig` for the JS engine) |
| `cache.inner` to reach the JS engine | the member directly: `JsMediaCache` implements all of `MediaCache` |

#### Using the cache

Below the provider, the hooks read the same as on web. The two video
components come from `media-cache-react-native` and render real native
players (ExoPlayer / AVPlayer) over the C++ core; their `source` takes a
`cacheKey` and a `url` rather than the web components' `{ uri }`. Under React
Native Web the same import resolves to the core's `<video>` implementation,
so the JSX below is written once:

```tsx
import { useEffect, useState } from "react";
import { Image, Text } from "react-native";
import { useCachedMedia } from "media-cache/react-native";
import { CachedVideo, StreamingVideo } from "media-cache-react-native";

function Gallery() {
  // Image - the hook resolves the cache from <CacheProvider>
  const { src, loading } = useCachedMedia("https://cdn.example.com/hero.jpg");

  // Not only media: a JSON API response is an entry like any other. `entry` is
  // the CachedMedia, which carries the body readers.
  const api = useCachedMedia("https://api.example.com/config.json", {
    strategy: "stale-while-revalidate",   // render the cached copy, refresh behind it
  });
  const [config, setConfig] = useState<{ version: number } | null>(null);
  useEffect(() => {
    api.entry?.json<{ version: number }>().then(setConfig);
  }, [api.entry]);

  if (loading) return null;

  return (
    <>
      <Image source={{ uri: src }} style={{ width: 320, height: 180 }} />

      {/* Video, stream-while-cache - playback starts immediately while the
          cache fills behind the playhead. */}
      <StreamingVideo
        source={{ cacheKey: "movie", url: "https://cdn.example.com/movie.mp4", downloadMode: "progressive" }}
        style={{ width: "100%", aspectRatio: 16 / 9 }}
        controls
      />

      {/* Video, download-then-play - the whole file is cached first, then
          plays from local disk. Best for short clips. */}
      <CachedVideo
        source={{ cacheKey: "clip", url: "https://cdn.example.com/clip.mp4" }}
        style={{ width: "100%", aspectRatio: 16 / 9 }}
        controls
      />

      <Text>v{config?.version ?? "…"}</Text>
    </>
  );
}
```

That's the whole quick start. The React Native deep dives live in their own chapters:
[video components](#react-native-video-components),
[streaming sessions](#react-native-streaming-session-api),
[prefetch & fetch-ahead control](#controlling-when-a-stream-caches-prefetch-fetch-ahead-and-autostart),
[native cache configuration](#react-native-native-cache-configuration),
[events](#react-native-events), and [hooks](#react-native-hooks).

### Flutter

`media_cache` is the cache itself; the cache-backed video player is a separate
package, and `path_provider` is what resolves the directory to cache into:

```bash
flutter pub add media_cache media_cache_video_player path_provider
```

```dart
import 'package:media_cache/media_cache.dart';
import 'package:media_cache_video_player/media_cache_video_player.dart';

// Create a cache. One entry point on every platform, and the config is
// optional - `await MediaCache.create()` gets you the defaults.
final cache = await MediaCache.create(
  CacheConfig(
    location: CacheLocation.cache,   // or .files, to survive an OS reclaim
    maxSizeBytes: 500 * 1024 * 1024,
  ),
);

// Fetch through the cache (`get` returns Future<CachedMedia?>)
final result = await cache.get('https://cdn.example.com/image.jpg');
print(result?.src);       // local file path - feed it to Image.file(File(src))
print(result?.fromCache); // true on subsequent calls

// With full options
final result2 = await cache.get(url, options: GetOptions(
  strategy: CacheStrategy.networkFirst,
  ttl: 3600,
  tags: ['user-avatars'],
  headers: {'Authorization': 'Bearer ...'},
));

// Video, stream-while-cache - the native player reads through the cache while
// it fills behind the playhead. Render it with VideoPlayer(controller).
final streaming = VideoPlayerController.cached(
  cache,
  Uri.parse('https://cdn.example.com/movie.mp4'),
  downloadMode: VideoDownloadMode.progressive,
);

// Video, download-then-play - cache the whole file first, then play the
// finished local file with the stock player. Best for short clips.
final clip = VideoPlayerController.cachedDownload(
  cache,
  Uri.parse('https://cdn.example.com/clip.mp4'),
);

// Not only media: a JSON API response is an entry like any other, and
// CachedMedia carries the body readers.
final api = await cache.get('https://api.example.com/config.json',
    options: const GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
final Map<String, dynamic> config = await api!.json();
```

The video package is a separate dependency (`media_cache_video_player`) - see
[Flutter cache-backed video player](#flutter-cache-backed-video-player) and the
[low-level streaming session API](#flutter-low-level-streaming-session-api).

#### Platform Support

`media_cache` ships on Android, iOS, macOS, Linux, and Windows. The right binding is selected automatically at compile time via conditional imports:

- **Android / iOS** - MethodChannel to `media-cache-android` / `MediaCacheKit` (same native SDK as the standalone native apps).
- **macOS / Linux / Windows** - `dart:ffi` direct to `libmediacache`. Every call that can block runs on a worker isolate, so a cold `get` never stalls the UI isolate.

> **Flutter Web is not supported.** On web, every `MediaCache.*` call throws a descriptive `UnsupportedError`. If you need media caching in a Flutter-Web-hosted app, call the `media-cache` npm package directly from your JS/TS entry point - the same API surface is available there.

#### Extensions in Dart

On macOS, Linux and Windows, the extension kinds of the [C API](#extensions-mediacache_exth)
are abstract classes you can implement in Dart: `StorageAdapter`,
`IndexAdapter`, `EvictionPolicy`, `CachePlugin` and `HttpTransport`. Pass an
instance in the config:

```dart
import 'dart:typed_data';

import 'package:media_cache/media_cache.dart';
import 'package:path_provider/path_provider.dart';

class MemoryStorage extends StorageAdapter {
  final _objects = <String, List<int>>{};

  @override
  Future<void> writeAt(String key, int offset, Uint8List data) async {
    final object = _objects.putIfAbsent(key, () => []);
    if (object.length < offset + data.length) {
      object.addAll(List.filled(offset + data.length - object.length, 0));
    }
    object.setRange(offset, offset + data.length, data);
  }

  @override
  Future<Uint8List?> readAt(String key, int offset, int length) async {
    final object = _objects[key];
    if (object == null || offset >= object.length) return null;   // null: no such object
    final end = offset + length < object.length ? offset + length : object.length;
    return Uint8List.fromList(object.sublist(offset, end));
  }

  @override
  Future<void> remove(String key) async => _objects.remove(key);
}

class TenantGate extends CachePlugin {
  @override
  Set<CachePluginHook> get hooks => {CachePluginHook.requestWillStart};

  @override
  Future<void> requestWillStart(PluginContext context) async {
    if (!context.url.startsWith('https://cdn.example.com/')) {
      throw ExtensionError('not a tenant host', code: ErrorCodes.pluginError);
    }
  }
}

final cache = await MediaCache.create(CacheConfig(
  basePath: '${(await getApplicationSupportDirectory()).path}/mediacache',
  storageAdapter: MemoryStorage(),
  plugins: [TenantGate()],
));
```

The classes follow the C contract:

- **Desktop only, and instances only.** Android and iOS run the core inside
  their platform plugins, out of reach of a Dart object, so a Dart instance in
  the config throws `UnsupportedError` there: register the extension natively
  and select it by name. Dart can't register a name either, because a factory
  runs on the thread creating the cache, and Dart answers only on its own
  isolate.
- **No strategies.** A strategy's `handle` must answer before it returns, on
  the get's thread. Write one in C, C++ or Rust.
- **Answers are futures.** The core waits for each one, up to `callTimeout`
  (30 seconds by default). After that the operation fails with
  `EXTENSION_TIMEOUT` and `extension.call_timed_out` is logged. Return null for
  the method's "absent" answer. Throw `ExtensionError(message, code: ...)` to
  fail under one of the `ErrorCodes`, and any other exception to fail with
  `EXTENSION_FAILED`. Throwing `UnsupportedError` declines the call, and the
  core does what it would with no such method. That is what the optional
  methods do unless you override them.
- **Capabilities** are declared, not discovered: `StorageAdapter.keepsFiles`,
  `IndexAdapter.capabilities` and `CachePlugin.hooks`. Only what they name is
  wired up.
- **Where they run.** Every method runs on the isolate that created the cache,
  while a core thread waits for its answer, often holding a lock: each
  storage adapter method runs under the cache's store lock. Keep methods quick,
  and never call the cache from inside one, since that call would wait for the
  answer you're about to give, until the timeout.
- **Bookkeeping stays native.** An `EvictionPolicy` ranks candidates, but the
  per-hit score and access count are the core's, because they're updated on
  every hit, where nothing can wait for Dart.
- **Logging.** `attach(host)` runs once for each cache using the instance, and
  `host.log(...)` goes through that cache's logger, with its `cacheId`. Records
  logged from `attach` itself arrive before the cache exists and reach the
  native process-wide sink instead.
- **Transports** get an `HttpTransportRequest` and an `HttpExchange`: call
  `headers` once, then `body` for each chunk in order (it returns false when
  the request has been cancelled), then `complete`.

### Ionic / Capacitor

```bash npm2yarn
npm install media-cache media-cache-capacitor
```

```bash
npx cap sync
```

The `media-cache-capacitor` Capacitor plugin gives you one TypeScript interface, `MediaCache`, with two engines behind it. `NativeMediaCache` wraps the same Android and iOS SDKs used by the standalone apps - full C++ core, ExoPlayer / AVPlayer integration, streaming sessions, and TeeBuffer. `JsMediaCache` runs the `media-cache` npm package in the page (Cache API storage by default, MSE or Service Worker video streaming) - in the browser, or in the WebView on a device if you choose it there. `MediaCache.create` picks one per platform.

#### Basic Usage

```typescript
import { MediaCache, NativeMediaCache, JsMediaCache } from 'media-cache-capacitor';

// Create a cache once at app startup. Only the entry for the running
// platform is called; every operation is a method on the instance it
// resolves to, so several independent caches can coexist.
const shared = { name: 'mediacache', maxSizeBytes: 500 * 1024 * 1024, strategy: 'cache-first' } as const;
const cache = await MediaCache.create({
  ios: () => NativeMediaCache.create(shared),
  android: () => NativeMediaCache.create(shared),
  web: () => JsMediaCache.create(shared),
});

// Fetch a resource
const result = await cache.get('https://cdn.example.com/image.jpg', {
  strategy: 'cache-first',
  tags: ['hero'],
});
console.log(result?.src, result?.fromCache);   // src goes straight into <img src>

// Not only media: a JSON API response is an entry like any other, and the
// returned CachedMedia carries the body readers.
const api = await cache.get('https://api.example.com/config.json', { strategy: 'stale-while-revalidate' });
const config = await api?.json();

// Check existence
const isCached = await cache.has('image.jpg');

// Invalidation
await cache.invalidate('image.jpg');
await cache.invalidateByTag('hero');
await cache.clear();

// Pin / Unpin
await cache.pin('critical-asset.json');
await cache.unpin('critical-asset.json');

// Stats & Metrics
const stats = await cache.stats();
const metrics = await cache.metrics();

// Release the instance when done
await cache.destroy();
```

Video plays through the `<media-cache-player>` element that ships with the
plugin - a real AVPlayer / ExoPlayer on the native engine, a `<video>`
element on the JS engine, both reading through the cache:

```tsx
// The element reads from whichever instance you hand it - a property, not an
// attribute, because an instance can't be spelled in HTML. Stream-while-cache
// is the default: playback starts immediately and the cache fills behind the
// playhead. prefetch-strategy="full" caches the whole file for offline
// instead. Size it with CSS - a native view follows the element's rect.
<media-cache-player
  ref={(el) => { if (el) el.cache = cache; }}
  url="https://cdn.example.com/movie.mp4"
  prefetch-strategy="progressive"
  style={{ width: "100%", aspectRatio: "16/9" }}
/>
```

Eviction policies, proactive sweep, idle decay, and chunk-level video eviction
are configured on each engine's config and behave identically on every
platform - see [Eviction & Expiry](#eviction--expiry),
[Proactive Storage Sweep](#proactive-storage-sweep), [Idle Cache
Decay](#idle-cache-decay), and [Chunk-Level Video
Eviction](#chunk-level-video-eviction). `JsMediaCache` takes
object-style eviction policies (including custom implementations), exactly
like the core JS library; `NativeMediaCache` takes a policy name. For the
inline video player component, see [Inline Video Player (Capacitor /
Ionic)](#inline-video-player-capacitor--ionic).

The Capacitor deep dives live in their own chapters:
[per-platform configuration](#capacitor-per-platform-configuration),
[pluggable web storage](#capacitor-pluggable-web-storage), and
[events](#capacitor-events).

### iOS

Install `MediaCacheKit` via **Swift Package Manager** - Xcode → File → Add
Package Dependencies → `https://github.com/MediaCacheDev/media-cache` (or the
equivalent `.package(url:…)` entry in `Package.swift`) - or via **CocoaPods**:

```ruby
# Podfile
pod 'MediaCacheKit', '~> 1.0'   # CMediaCache is pulled in transitively
```

Both channels resolve the same prebuilt xcframeworks from GitHub Releases -
see [SwiftPM consumer install](#swiftpm-consumer-install), [CocoaPods
consumer install](#cocoapods-consumer-install), and [SwiftPM vs
CocoaPods](#swiftpm-vs-cocoapods-which-should-i-use).

```swift
import AVFoundation
import MediaCacheKit

// Create a cache (defaults to ~/Library/Caches/mediacache, 500MB)
let cache = MediaCache.create(CacheConfig(maxSizeBytes: 100_000_000))

// Fetch through the cache. `get` returns a Handle synchronously - await its
// `value` for the entry, or observe `handle.state` for progress.
let media = try await cache.get("https://cdn.example.com/image.jpg").value
print(media?.src)       // local file path
print(media?.fromCache) // true on subsequent calls

// Video, stream-while-cache - AVPlayer's byte-range requests are served
// through the C++ core while the cache fills behind the playhead.
let item = cache.playerItem(for: videoURL, downloadMode: .progressive)
let player = AVPlayer(playerItem: item)
player.play()

// Video, download-then-play - cache the whole file first, then play the
// finished local file. Best for short clips.
if let clip = try await cache.get(clipURL.absoluteString).value {
    let local = AVPlayer(url: URL(fileURLWithPath: clip.src))
    local.play()
}

// Not only media: a JSON API response is an entry like any other, and
// CachedMedia carries the body readers.
struct AppConfig: Decodable { let version: Int }
let api = try await cache.get("https://api.example.com/config.json").value
let config = try api?.json(AppConfig.self)
```

The `CacheResourceLoaderDelegate` intercepts AVPlayer's byte-range requests via a custom `mediacache://` URL scheme and serves them through the C++ core. Full mechanism - chunked serving, TeeBuffer/mmap paths, full-mode background fill, and the HLS proxy: [Native Video Playback - DataSource & Resource Loader](#native-video-playback-datasource--resource-loader).

### Android

`media-cache-android` ships on Maven Central:

```kotlin
// app/build.gradle.kts - repositories { mavenCentral() } assumed
dependencies {
    implementation("dev.mediacache:media-cache:1.0.0")
}
```

```kotlin
import dev.mediacache.*
import kotlinx.coroutines.*

// Create a cache (defaults to cacheDir/mediacache, 500MB)
val cache = MediaCache.create(context)

// Fetch through the cache. `get` returns a Handle immediately and runs the
// fetch on Dispatchers.IO, so awaiting it never blocks the caller. (There's
// also cache.getBlocking(url) for non-coroutine call sites - off the main
// thread only.)
lifecycleScope.launch {
    val media = cache.get("https://cdn.example.com/image.jpg").await()
    println(media?.src)       // local file path
    println(media?.fromCache) // true on subsequent calls

    // Not only media: a JSON API response is an entry like any other, and
    // CachedMedia carries the body readers. Those read the file on the calling
    // thread, so parse off the main one.
    val api = cache.get("https://api.example.com/config.json").await()
    val config = withContext(Dispatchers.IO) { api?.json() }
    println(config?.getInt("version"))
}

// Video, stream-while-cache - every byte ExoPlayer reads flows through the
// C++ core while the cache fills behind the playhead.
val factory = cache.dataSourceFactory(VideoDownloadMode.PROGRESSIVE)
val player = ExoPlayer.Builder(context)
    .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
    .build()
player.setMediaItem(MediaItem.fromUri(videoUrl))
player.prepare()
player.play()

// Video, download-then-play - cache the whole file, then hand ExoPlayer the
// local path, with no cache data source in the playback path.
lifecycleScope.launch {
    val clip = cache.get(clipUrl).await() ?: return@launch
    player.setMediaItem(MediaItem.fromUri(clip.src))
    player.prepare()
}
```

The `MediaCacheDataSource` implements ExoPlayer's `DataSource` interface, so every byte the player reads flows through the C++ core. Full mechanism - `open()`/`read()` flow, TeeBuffer/mmap paths, and the progressive sliding window: [Native Video Playback - DataSource & Resource Loader](#native-video-playback-datasource--resource-loader).

### C++ / Desktop

The core has no package registry - it's consumed as source from the tagged
repo, the same way it consumes its own dependencies:

```cmake
include(FetchContent)
FetchContent_Declare(MediaCache
    GIT_REPOSITORY https://github.com/MediaCacheDev/media-cache.git
    GIT_TAG        v1.0.0
    GIT_SHALLOW    TRUE
    SOURCE_SUBDIR  native/libmediacache)   # the core is a subdirectory of the monorepo
set(MC_BUILD_CURL_HTTP ON)                 # opt into the reference cURL backend
FetchContent_MakeAvailable(MediaCache)

target_link_libraries(myapp PRIVATE MediaCache::curl_http)   # or MediaCache::mediacache
```

The core ships **no HTTP client** - you inject one, which is what
`CurlPlatformHttp` below is. CPM, `find_package`, and writing your own
`PlatformHttp` are covered in [Consuming the C++
core](#consuming-the-c-core).

```cpp
#include <mediacache/media_cache.h>
#include "platform_http_curl.h"

mediacache::MediaCacheConfig config;
config.basePath = "/tmp/mediacache";
config.maxSizeBytes = 100 * 1024 * 1024;
config.maxConcurrentDownloads = 4;
// Storage layout & filenaming - see §"Storage Layout & Filenaming"
config.layout = mediacache::StorageLayout::Mirror;  // ::Mirror (default) | ::Flat | ::Hashed
config.naming = "original";                         // "original" (default) | "uuid"
config.http = std::make_shared<CurlPlatformHttp>();

mediacache::MediaCache cache(config);

// Fetch through the cache. `uri` is the local path (the other bindings call
// this field `src`); play it, open it, or hand it to your renderer.
auto result = cache.get("https://cdn.example.com/image.jpg");
std::cout << result.uri << " fromCache=" << result.fromCache << std::endl;

// Video, stream-while-cache - the core has no player bindings, so a session
// is the integration point: your player asks for ranges, the cache serves the
// bytes it has and fetches the rest while filling behind the playhead.
mediacache::StreamingConfig streaming;
streaming.downloadMode = mediacache::DownloadMode::Progressive;  // ::Full downloads the whole file
auto session = cache.createStreamingSession("movie", videoUrl, streaming);
session->requestRange(0, 1 << 20);          // your player's read loop
auto bytes = cache.readBlocking("movie", 0, 1 << 20);   // blocks until served

// Video, download-then-play - get() returns once the whole file is cached,
// so the player opens a plain local file with no session in the read path.
auto clip = cache.get(clipUrl);   // clip.uri → your player

// Not only media: a JSON API response is an entry like any other. There are no
// body readers here - read the file at `uri` (or readBlocking() the range) and
// parse it with whatever JSON library you already link.
auto api = cache.get("https://api.example.com/config.json");
std::ifstream in(api.uri, std::ios::binary);

// Events
cache.on(mediacache::EventType::CacheHit, [](const mediacache::CacheEvent& e) {
    std::cout << "Hit: " << e.cacheKey << " (" << e.sizeBytes << " bytes)" << std::endl;
});

// Stats
auto stats = cache.stats();
std::cout << "Entries: " << stats.entryCount
          << " Usage: " << stats.usagePercent << "%" << std::endl;
```

### Rust

Two crates in `rust/`: `mediacache-sys`, the raw bindings to the [C
API](#c-api-reference), and `mediacache`, the safe layer over them. Like the
C++ core, they're consumed from the tagged repo:

```toml
[dependencies]
mediacache = { git = "https://github.com/MediaCacheDev/media-cache", tag = "v1.0.0", features = ["curl"] }
```

`mediacache-sys` builds `native/libmediacache` with CMake (3.20 or newer and
a C++17 compiler) and links it statically. Set `MEDIACACHE_LIB_DIR` to link a
`libmediacache.a` you built yourself instead. The `curl` feature adds the
bundled libcurl transport, `Transport::curl()`. Without it, bring your own
`HttpTransport`.

```rust
use mediacache::{Cache, Config, GetOptions, Invalidation, Transport};

let transport = Transport::curl()?;
let cache = Cache::new(
    Config::new("/tmp/mediacache")
        .name("thumbs")
        .max_size_bytes(100 * 1024 * 1024)
        .http(&transport),
)?;

// `path` is the stored file; play it, open it, or hand it to your renderer.
let result = cache.get("https://cdn.example.com/image.jpg")?;
println!("{:?} from cache: {}", result.path, result.from_cache);

// Bytes you already have, under a key of your own.
let key = cache.put(None, b"{\"theme\":\"dark\"}", &GetOptions::new().cache_key("settings").tag("prefs"))?;
cache.invalidate_by_tag("prefs", Invalidation::Soft)?;
assert!(cache.has(&key));
```

`Cache` is `Send + Sync`: share it behind an `Arc`. Anything the safe crate
doesn't wrap yet, such as streaming sessions and composite entries, is one
`unsafe` call away through `cache.as_raw()` and `mediacache::sys`.

#### Extensions in Rust

Every extension kind the C API has is a trait: `StorageAdapter`,
`IndexAdapter`, `EvictionPolicy`, `CachePlugin`, `CacheStrategy` and
`HttpTransport`. Register an implementation under a type name, and any cache
created through the same `libmediacache` can select it by that name, from
Rust or from C code linked into the same binary. Registrations are per copy
of the library: an SDK that compiles its own core, as MediaCacheKit does,
has a registry of its own. Or wrap one value for one cache:

```rust
use std::collections::HashMap;
use std::sync::Mutex;
use mediacache::{register_storage_adapter, Cache, Config, ExtError, StorageAdapter, StorageAdapterInstance};

#[derive(Default)]
struct MemoryStorage(Mutex<HashMap<String, Vec<u8>>>);

impl StorageAdapter for MemoryStorage {
    fn write_at(&self, key: &str, offset: u64, data: &[u8]) -> Result<(), ExtError> {
        let mut blobs = self.0.lock().unwrap();
        let blob = blobs.entry(key.to_owned()).or_default();
        let end = offset as usize + data.len();
        if blob.len() < end {
            blob.resize(end, 0);
        }
        blob[offset as usize..end].copy_from_slice(data);
        Ok(())
    }

    fn read_at(&self, key: &str, offset: u64, dst: &mut [u8]) -> Result<Option<usize>, ExtError> {
        let blobs = self.0.lock().unwrap();
        let Some(blob) = blobs.get(key).filter(|b| offset as usize <= b.len()) else { return Ok(None) };
        let n = dst.len().min(blob.len() - offset as usize);
        dst[..n].copy_from_slice(&blob[offset as usize..][..n]);
        Ok(Some(n))
    }

    fn remove(&self, key: &str) -> Result<(), ExtError> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

// By name, for any cache in any language. The factory gets the cache's JSON
// object of scalars, with `basePath` added.
register_storage_adapter("rust-memory", |_config_json| Ok(MemoryStorage::default()))?;
let named = Cache::new(Config::new("/tmp/a").storage_adapter_type("rust-memory", None))?;

// Or one instance, for one cache.
let one_off = Cache::new(
    Config::new("/tmp/b").storage_adapter(StorageAdapterInstance::new(MemoryStorage::default())?),
)?;
```

The traits follow the C contract, minus the bookkeeping:

- **Results.** A method returns `Result<_, ExtError>`. `Ok(None)` is the
  method's "absent" answer (`MC_CALL_NOT_FOUND`), `ExtError::Unsupported`
  makes the core behave as if the method were missing, and
  `ExtError::with_code(codes::STORAGE_ERROR, …)` fails the operation under
  that code. Optional methods default to `Unsupported`. Capabilities whose
  mere presence means something to the core are associated constants
  instead: `StorageAdapter::FILE_PATHS`, `IndexAdapter::CAPS`,
  `EvictionPolicy::TRACKS_ACCESS`, `HttpTransport::CANCELS`.
- **Threads.** Methods run on the cache's threads, so the traits require
  `Send + Sync`. They must never call back into the cache that called them.
- **Panics** stop at the boundary. A panicking method fails its call with
  `EXTENSION_FAILED` and the panic message, and a panicking `handle` becomes a
  miss. The process carries on.
- **Logging.** `attach(&mut self, host: Host)` runs once, before any other
  method. `host.log(...)` emits through the owning cache's logger, with its
  `cacheId`.
- **Strategies** get a `&Handler` and return a `StrategyResult` that one of
  its blocks produced. Both borrow the `handle` call, so a result can't
  outlive it, which is the rule the C API checks at run time.
- **Transports** get an owned `HttpRequest` and an `Exchange` they can move to
  any thread. Dropping an exchange without finishing it completes it with an
  error, so a request can't be left hanging.

Every Rust method answers before it returns. The C API's deferred completion
(`MC_EXT_DEFERS`) exists for runtimes that can't answer on a foreign thread,
which Rust can, so the crate doesn't expose it.

### Electron

One package - the renderer imports `media-cache/web`, the main process
`media-cache/node`:

```bash npm2yarn
npm install media-cache
```

media-cache works in Electron with no code changes. The **renderer process** is a full Chromium browser - use it exactly like the [Web Quick Start](#quick-start). The **main process** uses the filesystem storage adapter for persistent disk-backed caching:

```typescript
// main.ts (Electron main process)
import { app } from "electron";
import { MediaCache } from "media-cache";
import { FilesystemStorageAdapter } from "media-cache/node";
import { join } from "node:path";

const cache = MediaCache.create({
  storage: new FilesystemStorageAdapter({
    directory: join(app.getPath("userData"), "media-cache"),
  }),
  maxSizeBytes: 1024 * 1024 * 1024,
  strategy: "cache-first",
  serviceWorkerControlled: false,
});

const result = await cache.get("https://cdn.example.com/image.jpg");

// Not only media: a JSON API response is an entry like any other, and the
// resolved CachedMedia carries the body readers.
const config = await (await cache.get("https://api.example.com/config.json")).json();
```

For IPC bridging between main and renderer, hybrid patterns, and a full feature compatibility matrix, see [Electron Integration](#electron-integration).

<!-- docs:/tabs -->

---

## Configuration

The **complete configuration surface** for every platform - each block
shows every field at its default value, annotated with what it does. Use
them as a "lay of the land" reference: copy whatever you need into the
quick-start examples; everything you don't set falls back to these
defaults.

<!-- docs:tabs -->

### Full configuration surface (Vanilla JS / TypeScript)

This is the **complete `MediaCacheConfig`** as accepted by `MediaCache.create()` -
every field set to its default value, annotated with what it does. Use it as a
"lay of the land" reference: copy whatever you need into your own
`MediaCache.create()` call; everything you don't set falls back to these defaults.

```typescript
import { MediaCache, DecayEvictionPolicy } from "media-cache"
import { CacheApiStorageAdapter } from "media-cache/web"

const cache = MediaCache.create({
  // ── Identity & storage ──────────────────────────────────────────────
  name: "mediacache",                                  // namespace for index keys when sharing storage
  storage: new CacheApiStorageAdapter({ cacheName: "mediacache" }), // default: Cache API (in-memory where unavailable) - pluggable: CacheAPI / IndexedDB / OPFS / memory
  indexStorage: undefined,                             // optional IndexAdapter for the metadata index (CacheApiIndexAdapter / IndexedDBIndexAdapter / OPFSIndexAdapter / custom); falls back to `storage`. See §"The Metadata Index"
  indexPersistence: undefined,                         // optional { mode, debounceMs, maxDelayMs, maxBatch, flushOnHidden } - index write-back cadence
  indexCoherence: undefined,                           // optional { shared, readThrough, staleMs } - cross-realm index sharing (granular backends only)

  // ── Storage layout & naming (see §"Storage Layout & Filenaming") ────
  layout: "mirror",                                    // "mirror" (default - slashes in cacheKey become folders) | "flat" | "hashed"
  naming: "original",                                  // "original" (default - URL/cacheKey basename) | "uuid"

  // ── Networking ──────────────────────────────────────────────────────
  request: undefined,                                  // custom fetcher (defaults to global `fetch`)
  method: "GET",                                       // default HTTP method
  headers: undefined,                                  // default headers merged into every request
  credentials: undefined,                              // "omit" | "same-origin" | "include" - default: undefined

  // ── Strategy & TTL ──────────────────────────────────────────────────
  strategy: "cache-first",                             // "cache-first" | "network-first" | "stale-while-revalidate" | "cache-only" | "network-only" | { type, …options } | a Strategy instance
  strategies: [],                                      // Strategy instances a bare type resolves to: custom strategies, or built-ins with options (see §"Custom strategies")
  ttl: undefined,                                      // seconds; undefined = server headers; 0 = expire immediately; >0 = explicit
  ignoreServerHeaders: false,                          // when true, server Cache-Control / Expires are ignored
  includeQueryString: true,                            // include ?query in derived cache keys (set false for token-in-URL signed URLs)
  staleIfError: true,                                  // RFC 5861: serve EXPIRED bytes as a last resort after a FAILED fetch. true (default) = unlimited window | false = never | seconds past expiry. Overridable per request
  maxInMemoryBodyBytes: undefined,                     // largest body read into memory: a network-only result's data()/text()/json()/objectUrl() rejects with BODY_TOO_LARGE over it; also caps its video window. undefined = 100 MB. Overridable per request

  // ── Limits & lifecycle ──────────────────────────────────────────────
  maxSizeBytes: 500 * 1024 * 1024,                     // bytes; soft cap - eviction kicks in when exceeded
  cleanupIntervalMs: 60 * 60 * 1000,                   // ms; how often to run TTL/eviction sweep

  // ── Logging ─────────────────────────────────────────────────────────
  logLevel: "warn",                                    // "trace" | "debug" | "info" | "warn" (default) | "error" | "silent"
  logger: undefined,                                   // undefined = console sink; or your own { log(level, event, context) }
  redactUrls: true,                                    // strip query strings and credentials from logged URLs

  // ── Concurrency ─────────────────────────────────────────────────────
  maxConcurrentDownloads: undefined,                   // undefined / null / 0 / -1 = unlimited (caps internally at 64); positive int = strict app-level cap

  // ── Event throttling (source-side coalescing - see §"Throttling events") ──
  downloadProgressIntervalMs: 100,                     // min ms between downloadProgress emits per key (0 = every HTTP chunk)
  downloadProgressMinBytes: 0,                         // min byte advance between downloadProgress emits (0 = disabled); OR-combined with the interval
  cacheProgressIntervalMs: 100,                        // min ms between cacheProgress (streamed-write) emits per key
  cacheProgressMinBytes: 0,                            // min byte advance between cacheProgress emits (0 = disabled)

  // ── Retry policy (two independent lanes: transport + HTTP) ──────────
  retry: {
    transport: {                                       // connectivity lane (offline / DNS / timeout) - ON by default
      enabled: true,
      maxRetries: 3,                                   // bound on transport-lane retries; -1 = unbounded, 0 = off
      waitForReconnect: true,                          // wait for online before retrying
      reconnectWaitMs: -1,                             // ms; -1 = unbounded patience
      backoff: "exponential",                          // its own backoff curve, independent of http.*
      backoffDelayMs: 1000,
      maxBackoffDelayMs: 60_000,
      backoffJitter: 0.2,
    },
    http: {                                            // HTTP-error lane (5xx / 408 / 429) - OFF by default
      enabled: false,                                  // explicit opt-in (server errors are NOT blindly retried)
      maxRetries: 3,                                   // cap once enabled
      backoff: "exponential",                          // "fixed" | "exponential" | "linear"
      backoffDelayMs: 1000,                            // ms - base delay
      maxBackoffDelayMs: 60_000,                       // ms - ceiling per retry
      backoffJitter: 0.2,                              // 0..1 - ±fraction added on top of backoff
      perStatusCode: {
        // 429: { retry: true, backoffMs: 5000, maxRetries: 10 },  // example - opt 429 into the retry lane
      },
    },
  },

  // ── Negative caching (see §"Negative Caching") ──────────────────────
  negativeCache: {
    enabled: false,                                    // master switch - nothing is remembered or suppressed until true
    consult: true,                                     // read records, i.e. actually suppress; false = record-only rollout
    remember: true,                                    // write records
    backoff: "exponential",                            // "fixed" | "exponential" | "linear"
    honorServerHeaders: true,                          // Retry-After / Cache-Control on the error response wins
    transport: false,                                  // don't remember offline/DNS - that's your network, not the asset
    maxEntries: 2048,                                  // ceiling on records, least-recently-used evicted first
    retainAfterExpirySeconds: 3600,                    // keep the record, and its escalation count, past the window
    // after / ttlSeconds / maxTtlSeconds default per status code - set them here to override every status at once
    perStatusCode: {
      // 404: { remember: false },                     // per-code override wins over everything above
    },
  },

  // ── Eviction ────────────────────────────────────────────────────────
  evictionPolicy: new DecayEvictionPolicy({            // also accepts "lru" | "lfu" | "decay" string shorthand
    decayHalfLifeMs: 7 * 24 * 60 * 60 * 1000,          // 7 days - score halves if not accessed
    sizeWeight: 0,                                     // signed - penalise large files when negative
    ageWeight: 0,                                      // signed - penalise old entries when negative
  }),

  // ── Sweeps ──────────────────────────────────────────────────────────
  proactiveSweep: {
    enabled: false,                                    // periodic trim regardless of pressure
    targetPercent: 50,                                 // shrink to 50% of maxSizeBytes
    intervalHours: 24,
  },
  idleCacheDecay: {
    enabled: false,                                    // shrink budget exponentially during inactivity
    halfLifeDays: 7,
    minBudgetBytes: 0,                                 // floor
    sweepIntervalHours: 12,
  },

  // ── Index sync (see §"sync()") ──────────────────────────────────────
  sync: {
    onStartup: true,                                   // reconcile shortly after init, off the calling thread
    periodic: false,                                   // reconcile on a timer as well (implied by intervalMs)
    intervalMs: 60 * 60 * 1000,
    removeOrphanedFiles: false,                        // let automatic passes delete; off = they only repair
  },

  // ── Video ───────────────────────────────────────────────────────────
  videoStorageMode: undefined,                         // how a video's bytes are laid out - undefined (unset) | "whole" | "chunk"
  videoEvictionMode: undefined,                        // what unit eviction reclaims - undefined (unset) | "whole" | "chunk"; "chunk" promotes storage to match
  chunkSizeBytes: 4 * 1024 * 1024,                     // the chunk unit; progressive video only (adaptive sizes come from the manifest)
  videoPrefetch: {
    prefetchBytes: undefined,                          // bytes to prefetch before playback starts
    prefetchSeconds: undefined,                        // alt - resolved to bytes once size+duration are known
    fetchAheadSeconds: 10,                             // streaming window kept ahead of the playhead (seconds)
    downloadMode: "progressive",                       // "progressive" | "full"
  },
  memoryReadCache: false,                              // true | { maxBytes? } - opt-in RAM LRU over the storage adapter for whole-blob re-reads (default budget 50 MB). See §"In-Memory Read Cache"

  // ── Service Worker ──────────────────────────────────────────────────
  serviceWorkerControlled: undefined,                  // auto-detected via navigator.serviceWorker?.controller; set explicitly to override

  // ── Signed URLs & plugins ───────────────────────────────────────────
  resolveSignedUrl: undefined,                         // (cacheKey) => SignedUrlResult | Promise<SignedUrlResult> - config-level resolver
  plugins: [],                                         // MediaCachePlugin[] - encrypt / sign / namespace / veto-evict
})
```

### Full configuration surface (React Native)

Each engine has its own config type - `NativeMediaCacheConfig` from
`media-cache-react-native`, `JsMediaCacheConfig` from `media-cache/react-native`
- and the two share most of their fields under the same names
(`maxSizeBytes`, `ttl`, `cleanupIntervalMs`, `maxConcurrentDownloads`,
`retry`, `strategy`, …). Where they differ:

  - **`JsMediaCache`** stores bytes through a `storage` adapter. On web it
    defaults to the Cache API; anywhere else it defaults to memory and logs a
    warning, so pass one (RNFS, Expo FS, Blob Util) on a device.
  - **`NativeMediaCache`** uses the OS-derived `location` + `name` pair instead
    of a `storage` adapter (the C++ engine owns the on-disk layout).

The JS engine supports a few web-only knobs (`request`, `headers`,
`credentials`, `serviceWorker`, eviction-policy *instances*) that have no
direct native analogue; the native engine supports a few platform-only
knobs (`location`, `basePath`, `cleanupOnInit`) that have no JS analogue.
Everything in the overlap - limits, TTL, retry, concurrency, eviction
policy by string shorthand, signed URLs, logging - uses identical field
names on both sides. Because each `MediaCache.create` factory is checked
against its own engine's type, a knob from the wrong side fails to compile.

A complete `MediaCache.create` setup wires all three platform factories
- only the factory matching the current runtime is invoked (details in the
[React Native quick start](#react-native)):

```tsx
import { MediaCache, JsMediaCache } from "media-cache/react-native"
import { NativeMediaCache } from "media-cache-react-native"

const cache = await MediaCache.create({
  ios:     () => NativeMediaCache.create({ name: "mediacache", maxSizeBytes: 500 * 1024 * 1024 }),
  android: () => NativeMediaCache.create({ name: "mediacache", maxSizeBytes: 500 * 1024 * 1024 }),
  web:     () => {
    const { CacheApiStorageAdapter } = require("media-cache/web")
    return JsMediaCache.create({ name: "mediacache", storage: new CacheApiStorageAdapter(), maxSizeBytes: 500 * 1024 * 1024 })
  },
})
```

#### Android: `NativeMediaCache`

Below is the **complete** native-engine config with every field at its
default, annotated. On Android, `location` resolves against the app
`Context` (`cache` → `context.cacheDir/<name>`, `files` →
`context.filesDir/<name>`, `documents` → external documents dir):

```typescript
import { NativeMediaCache } from "media-cache-react-native"

const cache = await NativeMediaCache.create({
  // ── Identity & location ───────────────────────────────────────────
  name: "mediacache",                                       // required - subdirectory under the resolved location
  location: "cache",                                   // "cache" | "files" | "documents"
  basePath: undefined,                                 // absolute path override (ignores location+name)

  // ── Storage layout & naming (see §"Storage Layout & Filenaming") ──
  layout: "mirror",                                    // "mirror" (default - slashes in cacheKey become folders) | "flat" | "hashed"
  naming: "original",                                  // "original" (default - URL/cacheKey basename) | "uuid"

  // ── Limits & strategy ─────────────────────────────────────────────
  maxSizeBytes: 500 * 1024 * 1024,                     // bytes
  strategy: "cache-first",                             // "cache-first" | "network-first" | "stale-while-revalidate" | "cache-only" | "network-only" | a C++ strategy's type | { type, …options } | new NetworkFirst({ … })
  strategies: [],                                      // { type, …options } / descriptor classes a bare type resolves to (see §"Custom C++ strategies")
  ttl: undefined,                                      // seconds; undefined = server headers; 0 = expire immediately; >0 = explicit
  ignoreServerHeaders: false,                          // when true, server Cache-Control / Expires are ignored
  cookies: true,                                       // // app's cookie store attached to cache requests (iOS storage / Android WebView store)
  includeQueryString: true,                            // include ?query in derived cache keys
  staleIfError: true,                                  // serve EXPIRED bytes after a FAILED fetch - true (default) = unlimited | false = never | seconds past expiry
  maxInMemoryBodyBytes: undefined,                     // largest body held in memory (network-only result, its video window, iOS blob: src of a file-less stored body) - undefined = 100 MB. Overridable per request
  maxConcurrentDownloads: 0,                           // 0 / -1 = unlimited (caps internally at 64); positive int = strict cap
  cleanupIntervalMs: 60 * 60 * 1000,                   // ms - TTL/eviction sweep cadence

  // ── Logging ───────────────────────────────────────────────────────
  logLevel: "warn",                                    // "trace" | "debug" | "info" | "warn" (default) | "error" | "silent"
  logger: undefined,                                   // undefined = console sink; or your own { log(level, event, context) }
  forwardTrace: false,                                 // let trace records from the native core reach `logger` too
  redactUrls: true,                                    // strip query strings and credentials from logged URLs

  // ── Event throttling (source-side coalescing - see §"Throttling events") ──
  downloadProgressIntervalMs: 100,                     // min ms between downloadProgress emits per key (0 = every HTTP chunk)
  downloadProgressMinBytes: 0,                         // min byte advance between downloadProgress emits (0 = disabled)
  cacheProgressIntervalMs: 100,                        // min ms between cacheProgress (streamed-write) emits per key
  cacheProgressMinBytes: 0,                            // min byte advance between cacheProgress emits (0 = disabled)

  // ── Retry policy (two independent lanes: transport + HTTP) ────────
  retry: {
    transport: {                                       // ON by default
      enabled: true,
      maxRetries: 3,                                   // -1 = unbounded, 0 = off
      waitForReconnect: true,                          // wait for online before retrying transport failures
      reconnectWaitMs: -1,                             // -1 = unbounded
      backoff: "exponential",
      backoffDelayMs: 1000,
      maxBackoffDelayMs: 60_000,
      backoffJitter: 0.2,
    },
    http: {                                            // OFF by default - explicit opt-in
      enabled: false,
      maxRetries: 3,
      backoff: "exponential",                          // "fixed" | "exponential" | "linear"
      backoffDelayMs: 1000,
      maxBackoffDelayMs: 60_000,
      backoffJitter: 0.2,
      perStatusCode: {
        // "429": { retry: true, backoffMs: 5000, maxRetries: 10 },
        //         (3-field `StatusCodeRetryConfig` shape, identical across every
        //         binding - the C++ engine only consumes `retry`/`backoffMs`/
        //         `maxRetries` per-status.)
      },
    },
  },

  // ── Negative caching (see §"Negative Caching") ────────────────────
  negativeCache: {
    enabled: false,                                    // master switch - nothing remembered or suppressed until true
    consult: true,                                     // read records, i.e. actually suppress; false = record-only rollout
    remember: true,                                    // write records
    backoff: "exponential",                            // "fixed" | "exponential" | "linear"
    honorServerHeaders: true,                          // Retry-After / Cache-Control on the error response wins
    transport: false,                                  // don't remember offline/DNS - that's your network, not the asset
    maxEntries: 2048,                                  // ceiling on records, least-recently-used evicted first
    retainAfterExpirySeconds: 3600,                    // keep the record, and its escalation count, past the window
    // after / ttlSeconds / maxTtlSeconds default per status code - set them here to override every status at once
    perStatusCode: {
      // "404": { remember: false },                   // 4-field `StatusNegativeCacheConfig`: remember / after / ttlSeconds / maxTtlSeconds
    },
  },

  // ── Eviction ──────────────────────────────────────────────────────
  evictionPolicy: "decay",                             // "lru" | "lfu" | "decay" - or { type: "priority", … } / new XEvictionPolicy(...)
  decayHalfLifeMs: 7 * 24 * 60 * 60 * 1000,            // 7 days
  sizeWeight: 0,
  ageWeight: 0,

  // ── Sweeps ────────────────────────────────────────────────────────
  proactiveSweep: { enabled: false, targetPercent: 50, intervalHours: 24 },
  idleCacheDecay: { enabled: false, halfLifeDays: 7, minBudgetBytes: 0, sweepIntervalHours: 12 },

  // ── Index sync (see §"sync()") ────────────────────────────────────
  sync: {
    onStartup: true,                                   // reconcile shortly after init, off the calling thread
    periodic: false,                                   // reconcile on a timer as well (implied by intervalMs)
    intervalMs: 60 * 60 * 1000,
    removeOrphanedFiles: false,                        // let automatic passes delete; off = they only repair
  },

  // ── Storage pressure (native-only; opt-in - see § Storage Pressure Eviction) ──
  storagePressure: {                                   // omit entirely to leave disabled
    enabled: false,                                    // default false - device-low-storage eviction
    thresholdBytes: 1024 * 1024 * 1024,                // react when device free < 1 GiB
    targetFreeBytes: 2 * 1024 * 1024 * 1024,           // evict until device free ≥ 2 GiB
    minBudgetBytes: 10 * 1024 * 1024,                  // never shrink the cache below this
    aggressiveness: "moderate",                        // "gentle" ≤25% | "moderate" ≤50% | "aggressive"
    cooldownMs: 60_000,                                // at most one eviction round per minute
  },

  // ── Video ─────────────────────────────────────────────────────────
  videoStorageMode: undefined,                         // how a video's bytes are laid out - undefined (unset) | "whole" | "chunk"
  videoEvictionMode: undefined,                        // what unit eviction reclaims - undefined (unset) | "whole" | "chunk"; "chunk" promotes storage to match
  chunkSizeBytes: 4 * 1024 * 1024,                     // the chunk unit; progressive video only (adaptive sizes come from the manifest)

  // ── Signed URLs & plugins ─────────────────────────────────────────
  resolveSignedUrl: undefined,                         // (cacheKey) => SignedUrlResult | Promise<SignedUrlResult>
  plugins: [],                                         // string[] | { type, …scalars }[] - references C++-registered plugin factories
})
```

#### iOS: `NativeMediaCache`

The field set is **identical** to Android above - same annotated config
applies verbatim. Only the `location` mapping is platform-specific:

```typescript
import { NativeMediaCache } from "media-cache-react-native"

const cache = await NativeMediaCache.create({
  name: "mediacache",
  location: "cache",     // iOS: Library/Caches/<name> · "files" → Library/Application Support/<name> · "documents" → Documents/<name>
  // basePath: "/absolute/override",   // ignores location + name entirely
  maxSizeBytes: 500 * 1024 * 1024,
})
```

#### Web: `JsMediaCache`

`JsMediaCache.create` takes the JS core's own config - every knob from the
[Vanilla JS configuration
surface](#full-configuration-surface-vanilla-js--typescript) applies,
`storage` included. Web-only knobs (`request`, `headers`,
`credentials`, `serviceWorker`, eviction-policy *instances*) work here and
are simply not part of the native shape:

```typescript
import { JsMediaCache } from "media-cache/react-native"
import { CacheApiStorageAdapter } from "media-cache/web"

const cache = await JsMediaCache.create({
  name: "mediacache",
  storage: new CacheApiStorageAdapter(),   // the default on web; named here to show where it goes
  maxSizeBytes: 500 * 1024 * 1024,
  strategy: "cache-first",
})
```

### Full configuration surface (Flutter)

The complete `CacheConfig` from `media_cache/lib/src/types.dart`,
with every field at its default and annotated. Copy the bits you need into
your own `MediaCache.create()` config; everything you omit falls back to
these defaults.

```dart
final cache = await MediaCache.create(CacheConfig(
  // ── Identity & location ─────────────────────────────────────────
  location: CacheLocation.cache,                    // cache (default) | files | documents - see the table below
  name: 'mediacache',                               // directory name under the resolved location
  basePath: null,                                   // absolute path; wins over location + name. Required on desktop

  // ── Storage layout & naming (see §"Storage Layout & Filenaming") ─
  layout: 'mirror',                                 // 'mirror' (default - slashes in cacheKey become folders) | 'flat' | 'hashed'
  naming: 'original',                               // 'original' (default - URL/cacheKey basename) | 'uuid'

  // ── Limits & strategy ───────────────────────────────────────────
  maxSizeBytes: 500 * 1024 * 1024,                  // bytes
  strategy: CacheStrategy.cacheFirst,               // cacheFirst | networkFirst | NetworkFirst(fallbackAfterMs: …) | staleWhileRevalidate | cacheOnly | networkOnly | CacheStrategy('my-type', {…})
  strategies: const [],                             // CacheStrategy(type, config) instances a bare type resolves to (see §"Custom C++ strategies")
  ttl: null,                                        // seconds; null = server headers; 0 = expire immediately; >0 = explicit
  ignoreServerHeaders: false,
  cookies: true,                                    // // app's cookie store attached to cache requests (iOS storage / Android WebView store)
  shareDartCookies: true,                           // also join dart:io (package:http, dio) to that store - installs a global HttpOverrides
  includeQueryString: true,
  staleIfError: null,                               // serve EXPIRED bytes after a FAILED fetch - null (default) / -1 = unlimited | 0 = never | >0 = seconds past expiry
  maxInMemoryBodyBytes: null,                       // largest body held in memory (networkOnly result, its video window) - null (default) = 100 MB; larger fails with BODY_TOO_LARGE. Overridable per request
  maxConcurrentDownloads: 0,                        // 0 / -1 = unlimited (caps internally at 64); positive int = strict cap
  cleanupIntervalMs: 3600000,                       // 1 hour

  // ── Logging ─────────────────────────────────────────────────────
  logLevel: LogLevel.warn,                          // trace | debug | info | warn (default) | error | silent
  logger: null,                                     // null = dart:developer log(); or your own void Function(level, event, context)
  forwardTrace: false,                              // let trace records from the native core reach `logger` too
  redactUrls: true,                                 // strip query strings and credentials from logged URLs

  // ── Event throttling (source-side coalescing - see §"Throttling events") ─
  downloadProgressIntervalMs: 100,                  // min ms between downloadProgress emits per key (0 = every HTTP chunk)
  downloadProgressMinBytes: 0,                      // min byte advance between downloadProgress emits (0 = disabled)
  cacheProgressIntervalMs: 100,                     // min ms between cacheProgress (streamed-write) emits per key
  cacheProgressMinBytes: 0,                         // min byte advance between cacheProgress emits (0 = disabled)

  // ── Retry policy (two independent lanes: transport + HTTP) ──────
  retry: const RetryConfig(
    transport: TransportRetryConfig(                // ON by default
      enabled: true,
      maxRetries: 3,                                // -1 = unbounded, 0 = off
      waitForReconnect: true,                       // wait for online before retrying transport failures
      reconnectWaitMs: -1,                          // -1 = unbounded
      backoff: RetryBackoff.exponential,
      backoffDelayMs: 1000,
      maxBackoffDelayMs: 60000,
      backoffJitter: 0.2,
    ),
    http: HttpRetryConfig(                          // OFF by default - explicit opt-in
      enabled: false,
      maxRetries: 3,
      backoff: RetryBackoff.exponential,            // fixed | exponential | linear
      backoffDelayMs: 1000,
      maxBackoffDelayMs: 60000,
      backoffJitter: 0.2,
      // perStatusCode: { 429: StatusCodeRetryConfig(retry: true, backoffMs: 5000, maxRetries: 10) },
    ),
  ),

  // ── Negative caching (see §"Negative Caching") ──────────────────
  negativeCache: const NegativeCacheConfig(
    enabled: false,                                 // master switch - nothing remembered or suppressed until true
    consult: true,                                  // read records, i.e. actually suppress; false = record-only rollout
    remember: true,                                 // write records
    backoff: RetryBackoff.exponential,              // fixed | exponential | linear
    honorServerHeaders: true,                       // Retry-After / Cache-Control on the error response wins
    transport: false,                               // don't remember offline/DNS - that's your network, not the asset
    maxEntries: 2048,                               // ceiling on records, least-recently-used evicted first
    retainAfterExpirySeconds: 3600,                 // keep the record, and its escalation count, past the window
    // after / ttlSeconds / maxTtlSeconds default per status code - set them here to override every status at once
    // perStatusCode: { 404: StatusNegativeCacheConfig(remember: false) },
  ),

  // ── Eviction ────────────────────────────────────────────────────
  evictionPolicy: 'decay',                          // 'lru' | 'lfu' | 'decay' - or EvictionPolicyWithConfig('priority', { ... }), or a Dart EvictionPolicy (desktop)
  decayHalfLifeMs: 604800000,                       // 7 days
  sizeWeight: 0.0,
  ageWeight: 0.0,

  // ── Sweeps ──────────────────────────────────────────────────────
  proactiveSweep: const ProactiveSweepConfig(
    // enabled: false,
    // targetPercent: 50,
    // intervalHours: 24,
  ),
  idleCacheDecay: const IdleCacheDecayConfig(
    // enabled: false,
    // halfLifeDays: 7,
    // minBudgetBytes: 0,
    // sweepIntervalHours: 12,
  ),

  // ── Index sync (see §"sync()") ──────────────────────────────────
  sync: const SyncConfig(
    onStartup: true,                                // reconcile shortly after init, off the calling thread
    periodic: false,                                // reconcile on a timer as well (implied by intervalMs)
    intervalMs: 3600000,                            // 1 hour
    removeOrphanedFiles: false,                     // let automatic passes delete; off = they only repair
  ),

  // ── Storage pressure (native-only; opt-in - see § Storage Pressure Eviction) ─
  storagePressure: null,                            // StoragePressureConfig(enabled: true, thresholdBytes: 1<<30, targetFreeBytes: 2<<30, minBudgetBytes: 10<<20, aggressiveness: 'moderate', cooldownMs: 60000)

  // ── Video ───────────────────────────────────────────────────────
  videoStorageMode: null,                           // null (unset) | VideoShape.whole | VideoShape.chunk - how a video's bytes are laid out
  videoEvictionMode: null,                          // null (unset) | VideoShape.whole | VideoShape.chunk - what unit eviction reclaims; chunk promotes storage to match
  chunkSizeBytes: 4 * 1024 * 1024,                  // the chunk unit; progressive video only (adaptive sizes come from the manifest)

  // ── Signed URLs & plugins ───────────────────────────────────────
  resolveSignedUrl: null,                           // Future<SignedUrlResult> Function(String cacheKey)
  plugins: const [],                                // ['hook-counter'] or [CachePluginConfig('size-guard', { 'maxBytes': 5000000 })], or Dart CachePlugins (desktop)

  // ── Backends (see § Pluggable Storage & Index) ──────────────────
  storageAdapterType: null,                         // 'sqlite', or a name registered natively
  storageAdapterConfig: null,                       // scalars for that factory; basePath is added
  indexAdapterType: null,
  indexAdapterConfig: null,
  storageAdapter: null,                             // desktop only: a Dart StorageAdapter (see § Extensions in Dart)
  indexAdapter: null,                               // desktop only: a Dart IndexAdapter
  http: null,                                       // desktop only: a Dart HttpTransport instead of the platform client

  // ── Web-only (ignored on Android / iOS / desktop FFI) ───────────
  webStorageType: WebStorageType.cacheApi,          // cacheApi | indexeddb | opfs
  webCacheName: 'mediacache',
  webServiceWorkerUrl: null,                        // register a SW for fetch interception on Flutter web
));
```

### Full configuration surface (Ionic / Capacitor)

Capacitor has two engines, each with its own config, and
`MediaCache.create({ ios, android, web })` picks one per platform (see
[Capacitor per-platform configuration](#capacitor-per-platform-configuration)).
The shared fields mean the same on both.

The complete `NativeMediaCacheConfig` - the native engine on iOS and
Android - with every field at its default and annotated:

```typescript
import { NativeMediaCache } from 'media-cache-capacitor'

const cache = await NativeMediaCache.create({
  // ── Identity & location ───────────────────────────────────────────
  name: 'mediacache',                                  // cache directory name, under the resolved location
  location: 'cache',                                   // 'cache' | 'files' | 'documents'
  basePath: undefined,                                 // absolute path override

  // ── Storage layout & naming (see §"Storage Layout & Filenaming") ──
  layout: 'mirror',                                    // 'mirror' (default - slashes in cacheKey become folders) | 'flat' | 'hashed'
  naming: 'original',                                  // 'original' (default - URL/cacheKey basename) | 'uuid'

  // ── Limits & strategy ─────────────────────────────────────────────
  maxSizeBytes: 500 * 1024 * 1024,                     // bytes
  strategy: 'cache-first',                             // 'cache-first' | 'network-first' | 'stale-while-revalidate' | 'cache-only' | 'network-only' | a C++ strategy's type | { type, …options } | new NetworkFirst({ … })
  strategies: [],                                      // { type, …options } / descriptor classes a bare type resolves to (see §"Custom C++ strategies")
  ttl: undefined,                                      // seconds; undefined = server headers; 0 = expire immediately; >0 = explicit
  ignoreServerHeaders: false,
  cookies: true,                                       // app's cookie store attached to cache requests (iOS storage / Android WebView store)
  includeQueryString: true,
  staleIfError: true,                                  // serve EXPIRED bytes after a FAILED fetch - true (default) = unlimited | false = never | seconds past expiry
  maxInMemoryBodyBytes: undefined,                     // largest body held in memory (network-only result, its video window, the bridged blob: src of a file-less stored body) - undefined = 100 MB. Overridable per request
  maxConcurrentDownloads: 0,                           // 0 / -1 = unlimited (caps internally at 64); positive int = strict cap
  cleanupIntervalMs: 60 * 60 * 1000,

  // ── Logging ───────────────────────────────────────────────────────
  logLevel: 'warn',                                    // 'trace' | 'debug' | 'info' | 'warn' (default) | 'error' | 'silent'
  logger: undefined,                                   // undefined = console sink; or your own { log(level, event, context) }
  forwardTrace: false,                                 // let trace records from the native core reach `logger` too
  redactUrls: true,                                    // strip query strings and credentials from logged URLs

  // ── Event throttling (source-side coalescing - see §"Throttling events") ──
  downloadProgressIntervalMs: 100,                     // min ms between downloadProgress emits per key (0 = every HTTP chunk)
  downloadProgressMinBytes: 0,                         // min byte advance between downloadProgress emits (0 = disabled)
  cacheProgressIntervalMs: 100,                        // min ms between cacheProgress (streamed-write) emits per key
  cacheProgressMinBytes: 0,                            // min byte advance between cacheProgress emits (0 = disabled)

  // ── Retry policy (two independent lanes: transport + HTTP) ────────
  retry: {
    transport: {                                       // ON by default
      enabled: true,
      maxRetries: 3,                                   // -1 = unbounded, 0 = off
      waitForReconnect: true,                          // wait for online before retrying transport failures
      reconnectWaitMs: -1,                             // -1 = unbounded
      backoff: 'exponential',
      backoffDelayMs: 1000,
      maxBackoffDelayMs: 60_000,
      backoffJitter: 0.2,
    },
    http: {                                            // OFF by default - explicit opt-in
      enabled: false,
      maxRetries: 3,
      backoff: 'exponential',                          // 'fixed' | 'exponential' | 'linear'
      backoffDelayMs: 1000,
      maxBackoffDelayMs: 60_000,
      backoffJitter: 0.2,
      // perStatusCode: { 429: { retry: true, backoffMs: 5000, maxRetries: 10 } },
    },
  },

  // ── Negative caching (see §"Negative Caching") ────────────────────
  negativeCache: {
    enabled: false,                                    // master switch - nothing remembered or suppressed until true
    consult: true,                                     // read records, i.e. actually suppress; false = record-only rollout
    remember: true,                                    // write records
    backoff: 'exponential',                            // 'fixed' | 'exponential' | 'linear'
    honorServerHeaders: true,                          // Retry-After / Cache-Control on the error response wins
    transport: false,                                  // don't remember offline/DNS - that's your network, not the asset
    maxEntries: 2048,                                  // ceiling on records, least-recently-used evicted first
    retainAfterExpirySeconds: 3600,                    // keep the record, and its escalation count, past the window
    // after / ttlSeconds / maxTtlSeconds default per status code - set them here to override every status at once
    // perStatusCode: { 404: { remember: false } },    // 4-field override: remember / after / ttlSeconds / maxTtlSeconds
  },

  // ── Eviction ──────────────────────────────────────────────────────
  evictionPolicy: 'decay',                             // 'lru' | 'lfu' | 'decay' - or { type: 'priority', threshold: 0.5 } (a C++ factory by name)
  decayHalfLifeMs: 7 * 24 * 60 * 60 * 1000,            // 7 days
  sizeWeight: 0,
  ageWeight: 0,

  // ── Sweeps ────────────────────────────────────────────────────────
  proactiveSweep: { enabled: false, targetPercent: 50, intervalHours: 24 },
  idleCacheDecay: { enabled: false, halfLifeDays: 7, minBudgetBytes: 0, sweepIntervalHours: 12 },

  // ── Index sync (see §"sync()") ────────────────────────────────────
  sync: {
    onStartup: true,                                   // reconcile shortly after init, off the calling thread
    periodic: false,                                   // reconcile on a timer as well (implied by intervalMs)
    intervalMs: 60 * 60 * 1000,
    removeOrphanedFiles: false,                        // let automatic passes delete; off = they only repair
  },

  // ── Storage pressure (opt-in - see § Storage Pressure Eviction) ──
  storagePressure: {                                   // omit entirely to leave disabled
    enabled: false,                                    // default false - device-low-storage eviction
    thresholdBytes: 1024 * 1024 * 1024,                // react when device free < 1 GiB
    targetFreeBytes: 2 * 1024 * 1024 * 1024,           // evict until device free ≥ 2 GiB
    minBudgetBytes: 10 * 1024 * 1024,                  // never shrink the cache below this
    aggressiveness: 'moderate',                        // 'gentle' ≤25% | 'moderate' ≤50% | 'aggressive'
    cooldownMs: 60_000,                                // at most one eviction round per minute
  },

  // ── Video ─────────────────────────────────────────────────────────
  videoStorageMode: undefined,                         // 'whole' | 'chunk'; omitted = unset - how a video's bytes are laid out
  videoEvictionMode: undefined,                        // 'whole' | 'chunk'; omitted = unset - what unit eviction reclaims; 'chunk' promotes storage to match
  chunkSizeBytes: 4 * 1024 * 1024,                     // the chunk unit; progressive video only (adaptive sizes come from the manifest)

  // ── Signed URLs & plugins ─────────────────────────────────────────
  resolveSignedUrl: undefined,                         // (cacheKey) => SignedUrlResult | Promise<SignedUrlResult>; SignedUrlResult = { url: string; expiresAt: number } - runs in JS
  plugins: [],                                         // ['hook-counter'] or [{ type: 'size-guard', maxBytes: 5000000 }] - references native C++ factories

})
```

The JS engine (`JsMediaCache`, in the browser or the WebView) takes the core
`media-cache` config - the same fields as the **Web** tab, including object
eviction policies, plugin objects, `credentials` and a `storage` adapter:

```typescript
import { JsMediaCache } from 'media-cache-capacitor'
import { DecayEvictionPolicy } from 'media-cache'
import { CacheApiStorageAdapter } from 'media-cache/web'

const cache = await JsMediaCache.create({
  name: 'mediacache',
  maxSizeBytes: 500 * 1024 * 1024,
  evictionPolicy: new DecayEvictionPolicy({ decayHalfLifeMs: 7 * 24 * 60 * 60 * 1000 }),
  storage: new CacheApiStorageAdapter({ cacheName: 'mediacache' }),  // default: Cache API, else IndexedDB
})
```

### Configuration reference table (Ionic / Capacitor)

| Field | Type | Default | Engine | Description |
|-------|------|---------|-----------|-------------|
| `name` | `string` | `'mediacache'` | Both | Cache directory name, under the resolved `location` |
| `location` | `'cache' \| 'files' \| 'documents'` | `'cache'` | Native | Which platform directory holds the cache. See the table under [Capacitor per-platform configuration](#capacitor-per-platform-configuration). |
| `basePath` | `string` | - | Native | Full path override (ignores `name` and `location`) |
| `layout` | `'mirror' \| 'flat' \| 'hashed'` | `'mirror'` | Both | On-disk shape inside the cache root: `mirror` mirrors `cacheKey` path segments as folders (URL-shaped or custom slash-separated keys both work), `flat` keeps every entry at the root, `hashed` uses one opaque per-entry directory. See [Storage Layout & Filenaming](#storage-layout--filenaming). |
| `naming` | `'original' \| 'uuid'` | `'original'` | Both | Cache-level default for how each entry's on-disk filename is derived. `original` uses the URL/cacheKey basename; `uuid` mints a UUIDv4 with the URL extension. An explicit per-call `options.filename` beats either. Per-call `options.naming` overrides this. |
| `maxSizeBytes` | `number` | `500MB` | Both | Maximum cache size |
| `strategy` | `StrategyOption` | `'cache-first'` | Both | Default get() strategy: a type, a `{ type, …options }` descriptor, or a class such as `new NetworkFirst({ fallbackAfterMs })` |
| `strategies` | `StrategyOption[]` | `[]` | Both | Configured strategies a bare type resolves to. Native takes descriptors for C++ strategies; the JS engine's config takes `Strategy` instances. See [Custom C++ strategies](#custom-c-strategies). |
| `ttl` | `number \| null` | `null` | Both | Default TTL in **seconds**, applied to every entry the cache writes (`get`, `put`, streaming parents). Absent (`null` / omitted) = honour server `Cache-Control` / `Expires` headers; `0` = expire immediately (revalidate on every read); `>0` = explicit per-cache default. Per-request `options.ttl` overrides this. See [TTL & Cache Headers](#ttl--cache-headers). |
| `maxConcurrentDownloads` | `number` | `0` | Both | Cap on concurrent in-flight downloads. `0` / `-1` = unlimited (internally clamped to 64); positive int = strict cap. |
| `logLevel` | `'trace' \| 'debug' \| 'info' \| 'warn' \| 'error' \| 'silent'` | `'warn'` | Both | Minimum severity to emit. See [Logging & Error Handling](#logging--error-handling). |
| `logger` | `Logger` | console sink | Both | Where records go - one `log(level, event, context)` method |
| `forwardTrace` | `boolean` | `false` | Both | Let `trace` records from the native core cross into `logger` |
| `redactUrls` | `boolean` | `true` | Both | Strip query strings and credentials from logged URLs |
| `evictionPolicy` | `'lru' \| 'lfu' \| 'decay'` or an object | `'decay'` | Both | Native: a policy name (or `{ type, ...params }` naming a C++ factory). JS: a policy object such as `new DecayEvictionPolicy(...)`, including your own |
| `decayHalfLifeMs` | `number` | `604800000` | Native | Decay half-life (7 days) |
| `sizeWeight` | `number` | `0` | Native | Size influence on decay scoring |
| `ageWeight` | `number` | `0` | Native | Age influence on decay scoring |
| `retry` | `RetryConfig` | see §Retry | Both | Two-lane retry policy (`transport` + `http` objects, each with its own switch, cap, and backoff; per-status-code overrides on the HTTP lane). See [Retry & Network Reconnect](#retry--network-reconnect). |
| `negativeCache` | `NegativeCacheConfig` | off | Both | Remember failures and stop re-requesting a broken asset. Off until `enabled: true`; every other field has a recommended default that varies by status. See [Negative Caching](#negative-caching). |
| `maxInMemoryBodyBytes` | `number` | 100 MB | Both | Largest body held in memory: a `network-only` result (larger fails with `BODY_TOO_LARGE`), its streamed video window, and the bridged `blob:` src of a body from an adapter that keeps no files (React Native iOS, Capacitor). On the JS core it caps reading a `network-only` body. Overridable per request in `GetOptions`. |
| `cookies` | `boolean` | `true` | Native | Attach the app's cookie store to cache requests, so a session established elsewhere is presented and a `Set-Cookie` is stored for the next request. See [Cookies and sessions](#cookies-and-sessions). |
| `credentials` | `RequestCredentials` | unset | JS | The JS engine's counterpart: in a WebView the browser owns the cookie store, so all a request can say is whether it carries it - `'include'` or `'omit'`. Unset leaves `fetch`'s default, which carries same-origin cookies and no cross-origin ones. |
| `includeQueryString` | `boolean` | `true` | Both | Include URL query-string parameters in derived cache keys. Set to `false` if signed URL tokens are passed directly in the URL (without `resolveSignedUrl`) to prevent token churn from creating duplicate entries. Can be overridden per-request via `get()` options. |
| `storage` | `StorageAdapter` | Cache API (IndexedDB where unavailable) | JS | Pluggable storage for the JS engine |
| `plugins` | `string[]` / `{ type }[]` or plugin objects | `[]` | Both | Native: C++ factory names. JS: the plugin objects themselves |

### Full configuration surface (iOS / Swift)

The complete `CacheConfig` from `MediaCacheKit/Sources/MediaCacheKit/MediaCache.swift`,
with every field at its default and annotated. Swift requires arguments in
declaration order, so that is the order used here and the block compiles as
written - drop the lines you don't need, keep the rest in sequence.

```swift
import MediaCacheKit

let cache = MediaCache.create(CacheConfig(
    // ── Identity & location ─────────────────────────────────────────
    basePath: nil,                                      // absolute path; nil = resolve from location + name below
    location: .cache,                                   // .cache (Library/Caches) | .files (Application Support) | .documents
    name: "mediacache",                                 // directory name under the resolved location

    // ── Limits & strategy ───────────────────────────────────────────
    maxSizeBytes: 500_000_000,                          // bytes
    strategy: .cacheFirst,                              // .cacheFirst | .networkFirst | .networkFirst(fallbackAfterMs:) | .staleWhileRevalidate | .cacheOnly | .networkOnly | .custom(type, config:)
    strategies: [],                                     // configured instances a bare type resolves to (see §"Custom C++ strategies")
    ttl: nil,                                           // seconds; nil = server headers; 0 = expire immediately; >0 = explicit
    maxConcurrentDownloads: 0,                          // 0 / -1 = unlimited (caps internally at 64); positive int = strict cap
    cleanupIntervalMs: 3_600_000,

    // ── Event throttling (source-side coalescing - see §"Throttling events") ─
    downloadProgressIntervalMs: 100,                    // min ms between downloadProgress emits per key (0 = every HTTP chunk)
    downloadProgressMinBytes: 0,                        // min byte advance between downloadProgress emits (0 = disabled)
    cacheProgressIntervalMs: 100,                       // min ms between cacheProgress (streamed-write) emits per key
    cacheProgressMinBytes: 0,                           // min byte advance between cacheProgress emits (0 = disabled)

    // ── Logging ─────────────────────────────────────────────────────
    logLevel: .warn,                                    // .trace | .debug | .info | .warn (default) | .error | .silent
    logger: nil,                                        // nil = os_log under "dev.mediacache"; or your own MediaCacheLogger
    forwardTrace: false,                                // let trace records from the C++ core reach `logger` too
    redactUrls: true,                                   // strip query strings and credentials from logged URLs

    // ── Retry policy (two independent lanes: transport + HTTP) ──────
    retry: RetryConfig(
        transport: TransportRetryConfig(                // ON by default
            enabled: true,
            maxRetries: 3,                              // -1 = unbounded, 0 = off
            waitForReconnect: true,                     // wait for online before retrying transport failures
            reconnectWaitMs: -1,                        // -1 = unbounded
            backoff: .exponential,
            backoffDelayMs: 1000,
            maxBackoffDelayMs: 60_000,
            backoffJitter: 0.2
        ),
        http: HttpRetryConfig(                          // OFF by default - explicit opt-in
            enabled: false,
            maxRetries: 3,
            backoff: .exponential,                      // .fixed | .exponential | .linear
            backoffDelayMs: 1000,
            maxBackoffDelayMs: 60_000,
            backoffJitter: 0.2
            // perStatusCode: [429: StatusCodeRetryConfig(retry: true, backoffMs: 5000, maxRetries: 10)]
        )
    ),

    // ── Negative caching (see §"Negative Caching") ──────────────────
    negativeCache: NegativeCacheConfig(
        enabled: false,                                 // master switch - nothing remembered or suppressed until true
        consult: true,                                  // read records, i.e. actually suppress; false = record-only rollout
        remember: true,                                 // write records
        // after / ttlSeconds / maxTtlSeconds default per status code - set them here to override every status at once
        backoff: .exponential,                          // .fixed | .exponential | .linear
        honorServerHeaders: true,                       // Retry-After / Cache-Control on the error response wins
        transport: false,                               // don't remember offline/DNS - that's your network, not the asset
        // perStatusCode: [404: StatusNegativeCacheConfig(remember: false)],
        maxEntries: 2048,                               // ceiling on records, least-recently-used evicted first
        retainAfterExpirySeconds: 3600                  // keep the record, and its escalation count, past the window
    ),

    // ── Eviction & sweeps ───────────────────────────────────────────
    evictionPolicy: DecayEvictionPolicy(),              // also: LRUEvictionPolicy() / LFUEvictionPolicy() / native custom by name
    proactiveSweep: ProactiveSweepConfig(),             // .enabled = false by default; .targetPercent = 50; .intervalHours = 24
    idleCacheDecay: IdleCacheDecayConfig(),             // .enabled = false; .halfLifeDays = 7; .minBudgetBytes = 0; .sweepIntervalHours = 12

    // ── Video ───────────────────────────────────────────────────────
    videoStorageMode: nil,                              // nil (unset) | .whole | .chunk - how a video's bytes are laid out
    videoEvictionMode: nil,                             // nil (unset) | .whole | .chunk - what unit eviction reclaims; .chunk promotes storage to match
    chunkSizeBytes: 4 * 1024 * 1024,                    // the chunk unit; progressive video only (adaptive sizes come from the manifest)
    videoPrefetch: VideoPrefetchConfig(),               // .downloadMode = .progressive; .prefetchBytes / .prefetchSeconds / .fetchAheadSeconds = 0 (per-session options win)

    // ── Keys, layout & behaviour flags (see §"Storage Layout & Filenaming") ─
    includeQueryString: true,
    layout: "mirror",                                   // "mirror" (default - slashes in cacheKey become folders) | "flat" | "hashed"
    naming: "original",                                 // "original" (default - URL/cacheKey basename) | "uuid"
    ignoreServerHeaders: false,
    cookies: true,                                      // app's cookie store attached to cache requests (iOS HTTPCookieStorage)
    staleIfError: nil,                                  // serve EXPIRED bytes after a FAILED fetch - nil (default) / -1 = unlimited | 0 = never | >0 = seconds past expiry
    maxInMemoryBodyBytes: nil,                          // largest body held in memory (.networkOnly result, its video window) - nil (default) = 100 MB; larger fails with BODY_TOO_LARGE. Overridable per request

    // ── Signed URLs & plugins ───────────────────────────────────────
    resolveSignedUrl: nil,                              // @Sendable (String) async throws -> SignedUrlResult
    plugins: [],                                        // [NativeCustomCachePlugin(type: "size-guard", config: ["maxBytes": 5_000_000])]

    // ── Pluggable backends (see §"The Metadata Index") ──────────────
    storageAdapterType: nil,                            // nil = filesystem store; "sqlite", or a name your C++ registered
    storageAdapterConfig: nil,                          // scalar params for that factory - basePath is injected for you
    indexAdapterType: nil,                              // nil = filesystem index; "sqlite", or a registered name
    indexAdapterConfig: nil,
    indexPersistence: nil,                              // IndexPersistenceConfig(mode: "auto", debounceMs: 100, maxDelayMs: 1000, maxBatch: 256)
    indexCoherence: nil,                                // IndexCoherenceConfig(shared: true, readThrough: true, staleMs: 0) - cross-realm sharing

    // ── Storage pressure (opt-in - see § Storage Pressure Eviction) ──
    storagePressure: nil,                               // StoragePressureConfig(enabled: true, thresholdBytes: 1 GiB, targetFreeBytes: 2 GiB, ...)

    // ── Index sync (see §"sync()") ──────────────────────────────────
    sync: SyncConfig(
        onStartup: true,                                // reconcile shortly after init, off the calling thread
        periodic: false,                                // reconcile on a timer as well (implied by intervalMs)
        intervalMs: 3_600_000,
        removeOrphanedFiles: false                      // let automatic passes delete; off = they only repair
    )
))
```

### Full configuration surface (Android / Kotlin)

The complete `CacheConfig` from `media-cache-android/.../MediaCache.kt`, with
every field at its default and annotated.

```kotlin
import dev.mediacache.*

val cache = MediaCache.create(context, CacheConfig(
    // ── Identity & location ─────────────────────────────────────────
    location = CacheLocation.CACHE,                     // CACHE (default - cacheDir) | FILES (noBackupFilesDir) | DOCUMENTS
    name = "mediacache",                                // directory created inside that location
    basePath = null,                                    // absolute path; wins over location + name, for somewhere those two do not cover

    // ── Storage layout & naming (see §"Storage Layout & Filenaming") ─
    layout = "mirror",                                  // "mirror" (default - slashes in cacheKey become folders) | "flat" | "hashed"
    naming = "original",                                // "original" (default - URL/cacheKey basename) | "uuid"

    // ── Limits & strategy ───────────────────────────────────────────
    maxSizeBytes = 500L * 1024 * 1024,                  // bytes
    strategy = CacheStrategy.CacheFirst,                // CacheFirst | NetworkFirst(fallbackAfterMs) | StaleWhileRevalidate | CacheOnly | NetworkOnly | Custom(type, config)
    strategies = emptyList(),                           // configured instances a bare type resolves to (see §"Custom C++ strategies")
    ttl = null,                                         // seconds; null = server headers; 0 = expire immediately; >0 = explicit
    maxConcurrentDownloads = 0,                         // 0 / -1 = unlimited (caps internally at 64); positive int = strict cap
    cleanupIntervalMs = 3_600_000L,
    ignoreServerHeaders = false,
    cookies = true,                                     // // app's cookie store attached to cache requests (iOS storage / Android WebView store)

    // ── Logging ─────────────────────────────────────────────────────
    logLevel = LogLevel.WARN,                           // TRACE | DEBUG | INFO | WARN (default) | ERROR | SILENT
    logger = null,                                      // null = logcat under the "MediaCache" tag; or your own MediaCacheLogger
    forwardTrace = false,                               // let trace records from the C++ core cross into `logger` too
    redactUrls = true,                                  // strip query strings and credentials from logged URLs

    // ── Event throttling (source-side coalescing - see §"Throttling events") ─
    downloadProgressIntervalMs = 100,                   // min ms between downloadProgress emits per key (0 = every HTTP chunk)
    downloadProgressMinBytes = 0L,                      // min byte advance between downloadProgress emits (0 = disabled)
    cacheProgressIntervalMs = 100,                      // min ms between cacheProgress (streamed-write) emits per key
    cacheProgressMinBytes = 0L,                         // min byte advance between cacheProgress emits (0 = disabled)

    // ── Retry policy (two independent lanes: transport + HTTP) ──────
    retry = RetryConfig(
        transport = TransportRetryConfig(               // ON by default
            enabled = true,
            maxRetries = 3,                             // -1 = unbounded, 0 = off
            waitForReconnect = true,                    // wait for online before retrying transport failures
            reconnectWaitMs = -1,                       // -1 = unbounded
            backoff = RetryBackoff.EXPONENTIAL,
            backoffDelayMs = 1000,
            maxBackoffDelayMs = 60_000,
            backoffJitter = 0.2,
        ),
        http = HttpRetryConfig(                         // OFF by default - explicit opt-in
            enabled = false,
            maxRetries = 3,
            backoff = RetryBackoff.EXPONENTIAL,         // FIXED | EXPONENTIAL | LINEAR
            backoffDelayMs = 1000,
            maxBackoffDelayMs = 60_000,
            backoffJitter = 0.2,
            // perStatusCode = mapOf(429 to StatusCodeRetryConfig(retry = true, backoffMs = 5000, maxRetries = 10))
        ),
    ),

    // ── Negative caching (see §"Negative Caching") ──────────────────
    negativeCache = NegativeCacheConfig(
        enabled = false,                                // master switch - nothing remembered or suppressed until true
        consult = true,                                 // read records, i.e. actually suppress; false = record-only rollout
        remember = true,                                // write records
        backoff = RetryBackoff.EXPONENTIAL,             // FIXED | EXPONENTIAL | LINEAR
        honorServerHeaders = true,                      // Retry-After / Cache-Control on the error response wins
        transport = false,                              // don't remember offline/DNS - that's your network, not the asset
        maxEntries = 2048,                              // ceiling on records, least-recently-used evicted first
        retainAfterExpirySeconds = 3600,                // keep the record, and its escalation count, past the window
        // after / ttlSeconds / maxTtlSeconds default per status code - set them here to override every status at once
        // perStatusCode = mapOf(404 to StatusNegativeCacheConfig(remember = false)),
    ),

    // ── Eviction ────────────────────────────────────────────────────
    evictionPolicy = DecayEvictionPolicy(),             // also: LRUEvictionPolicy() / LFUEvictionPolicy() / native custom by name

    // ── Sweeps ──────────────────────────────────────────────────────
    proactiveSweep = ProactiveSweepConfig(),            // .enabled = false; .targetPercent = 50; .intervalHours = 24
    idleCacheDecay = IdleCacheDecayConfig(),            // .enabled = false; .halfLifeDays = 7; .minBudgetBytes = 0; .sweepIntervalHours = 12
    storagePressure = StoragePressureConfig(),          // .enabled = false; opt-in device-low-storage eviction (see § Storage Pressure Eviction)

    // ── Index sync (see §"sync()") ──────────────────────────────────
    sync = SyncConfig(
        onStartup = true,                               // reconcile shortly after init, off the calling thread
        periodic = false,                               // reconcile on a timer as well (implied by intervalMs)
        intervalMs = 3_600_000L,
        removeOrphanedFiles = false,                    // let automatic passes delete; off = they only repair
    ),

    // ── Video ───────────────────────────────────────────────────────
    videoStorageMode = null,                            // null (unset) | VideoShape.WHOLE | VideoShape.CHUNK - how a video's bytes are laid out
    videoEvictionMode = null,                           // null (unset) | VideoShape.WHOLE | VideoShape.CHUNK - what unit eviction reclaims; CHUNK promotes storage to match
    chunkSizeBytes = 4L * 1024 * 1024,                  // the chunk unit; progressive video only (adaptive sizes come from the manifest)

    // ── Behaviour flags ─────────────────────────────────────────────
    includeQueryString = true,
    staleIfError = null,                                // serve EXPIRED bytes after a FAILED fetch - null (default) / -1 = unlimited | 0 = never | >0 = seconds past expiry
    maxInMemoryBodyBytes = null,                        // largest body held in memory (NetworkOnly result, its video window) - null (default) = 100 MB; larger fails with BODY_TOO_LARGE. Overridable per request

    // ── Signed URLs & plugins ───────────────────────────────────────
    resolveSignedUrl = null,                            // SignedUrlResolver { cacheKey -> SignedUrlResult(url, expiresAt) }
    plugins = emptyList()                               // listOf(NativeCustomCachePlugin("size-guard", mapOf("maxBytes" to 5_000_000L)))
))
```

<!-- docs:/tabs -->

<!-- docs:platforms react-native -->

### React Native native cache configuration

Each `NativeMediaCache.create()` call creates a separate C++ `libmediacache` instance via the native SDK. The `name` field is required and becomes a subdirectory under the resolved location:

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `name` | `string` | *(required)* | Subdirectory name for this cache instance |
| `location` | `'cache' \| 'files' \| 'documents'` | `'cache'` | Device storage location to use |
| `basePath` | `string` | - | Full path override (ignores `location`+`name`) |
| `maxSizeBytes` | `number` | `500MB` | Maximum cache size in bytes |
| `strategy` | `StrategyOption` | `'cache-first'` | Default strategy for `get()`: a type, a `{ type, …options }` descriptor, or a class such as `new NetworkFirst({ fallbackAfterMs })` |
| `strategies` | `StrategyOption[]` | `[]` | Configured C++ strategies a bare type resolves to. See [Custom C++ strategies](#custom-c-strategies). |
| `ttl` | `number \| null \| undefined` | `undefined` | Default entry TTL in seconds, applied to every entry the cache writes. `undefined` / `null` = use server headers; `0` = expire immediately; `> 0` = explicit TTL (ignores headers). See [TTL & Cache Headers](#ttl--cache-headers). |
| `maxConcurrentDownloads` | `number` | `0` | Cap on concurrent in-flight downloads. `0` / `-1` = unlimited (internally clamped to 64); positive int = strict cap. |
| `logLevel` | `'trace' \| 'debug' \| 'info' \| 'warn' \| 'error' \| 'silent'` | `'warn'` | Minimum severity to emit, on both sides of the bridge |
| `logger` | `Logger` | console sink | Receives the JS records *and* the native ones forwarded across the bridge |
| `forwardTrace` | `boolean` | `false` | Let `trace` records cross the bridge too - off by default because they arrive at chunk frequency |
| `redactUrls` | `boolean` | `true` | Strip query strings and credentials from logged URLs |

The `location` maps to platform-specific directories:

| Location | iOS | Android | Survives storage pressure | Backed up |
|----------|-----|---------|---------------------------|-----------|
| `cache` | `Library/Caches/<name>` | `context.cacheDir/<name>` | No | No |
| `files` | `Library/Application Support/<name>` | `context.noBackupFilesDir/<name>` | Yes | No |
| `documents` | `Documents/<name>` | `context.getExternalFilesDir(DOCUMENTS)/<name>` | Yes | No |

The same three names mean the same three things in every binding - React Native, Capacitor and Flutter all resolve them through one implementation per platform inside the native SDK.

`cache` is the default and the honest choice: both systems reclaim it when the device runs low on space, which is correct for content that can be re-fetched. Choose one of the others when re-fetching is expensive enough to justify holding space the system wants back.

Neither persistent location is backed up. Cached media is re-downloadable by definition, so backing it up spends the user's iCloud or Drive quota to preserve what the app can fetch again - and [Apple asks explicitly](https://developer.apple.com/documentation/foundation/optimizing-your-app-s-data-for-icloud-backup) that it not be. On iOS the directory is marked `isExcludedFromBackup`; on Android `noBackupFilesDir` is excluded by construction, so your app does not have to merge backup rules into its manifest. Note that this is backup, not sync: nothing here reaches iCloud Drive, which would need a ubiquity container your app declares.

`documents` is the one name whose two platforms are not quite equivalent. On iOS it is visible to the user in the Files app when your app sets `UIFileSharingEnabled`, which is usually the reason to pick it; on Android it lands on app-specific external storage, which may be a removable volume.

Call `destroy()` to release native resources when a cache instance is no longer needed.

<!-- docs:/platforms -->

<!-- docs:platforms ionic -->

### Capacitor per-platform configuration

Each platform gets its own factory. Only the one for the platform the app is
running on is called, so a platform's settings are simply the config you pass
there:

```typescript
import { MediaCache, NativeMediaCache, JsMediaCache } from 'media-cache-capacitor';

const shared = {
  name: 'mediacache',
  maxSizeBytes: 500 * 1024 * 1024,
  strategy: 'cache-first',
} as const;

const cache = await MediaCache.create({
  ios: () =>
    NativeMediaCache.create({
      ...shared,
      location: 'files',              // keep media when the OS reclaims caches
      evictionPolicy: 'decay',
      decayHalfLifeMs: 604_800_000,   // 7 days
    }),
  android: () =>
    NativeMediaCache.create({
      ...shared,
      location: 'files',
      maxConcurrentDownloads: 4,
    }),
  web: () =>
    JsMediaCache.create({
      ...shared,
      maxSizeBytes: 100 * 1024 * 1024,  // smaller budget in the browser
    }),
});
```

`default` stands in for any platform without an entry. A platform with
neither rejects, naming the platforms that are configured.

The JS engine runs on a device too - it is plain JavaScript in the WebView.
Give `ios` or `android` a `JsMediaCache` factory to use it there. It streams
video through MSE on Android; iOS's WebView has no `MediaSource`, so there it
downloads a video before playing it.

`location` decides which platform directory the cache lives in, and takes the same three values with the same meanings as on React Native and Flutter:

| Location | iOS | Android | Survives storage pressure | Backed up |
|----------|-----|---------|---------------------------|-----------|
| `cache` | `Library/Caches/<name>` | `context.cacheDir/<name>` | No | No |
| `files` | `Library/Application Support/<name>` | `context.noBackupFilesDir/<name>` | Yes | No |
| `documents` | `Documents/<name>` | `context.getExternalFilesDir(DOCUMENTS)/<name>` | Yes | No |

`cache` is the default and the honest choice: both systems reclaim it when the device runs low on space, which is correct for content that can be re-fetched. Choose one of the others when re-fetching is expensive enough to justify holding space the system wants back. `basePath` is the escape hatch for a directory these three do not cover, and ignores both `name` and `location`.

Neither persistent location is backed up - see [React Native native cache configuration](#react-native-native-cache-configuration) for why, and for what `documents` means on each platform. `location` and `basePath` are native-engine settings: the JS engine's storage belongs to the browser.

<!-- docs:/platforms -->

---

## Per-Request Options

Options accepted by every `cache.get(...)` call, per platform. Every field
is optional; item-level `retry` sparse-merges per lane onto the cache-level
policy ([Retry & Network Reconnect](#retry--network-reconnect)), and
item-level `negativeCache` sparse-merges onto the cache-level policy
([Negative Caching](#negative-caching)) - `{ consult: false }` there is what
forces one request through an active suppression window.

<!-- docs:tabs -->

### Per-request options (Vanilla JS / TypeScript)

Every field is optional and falls back to the cache-level default. Each lane
of the `retry` block sparse-merges onto the matching lane of
`MediaCacheConfig.retry` (omitted fields inherit).

```typescript
const result = await cache.get("https://cdn.example.com/hero.jpg", {
  // ── Resolution & freshness ────────────────────────────────────────
  strategy: "cache-first",                             // overrides MediaCacheConfig.strategy
  ttl: undefined,                                      // seconds; undefined = inherit the cache ttl; 0 = expire immediately; >0 = explicit
  ignoreServerHeaders: false,                          // ignore server Cache-Control / Expires for this call
  includeQueryString: undefined,                       // override the cache-level setting for this call

  // ── Identity & metadata ───────────────────────────────────────────
  cacheKey: undefined,                                 // override derived key (default: from URL)
  filename: undefined,                                 // explicit filename in storage
  naming: undefined,                                   // "original" | "uuid"
  version: undefined,                                  // change-detection stamp: re-renders UI on change, no delete/re-download; ETag wins; use cacheKey for variants
  tags: [],                                            // for `invalidateByTag()` later
  pinned: false,                                       // survive eviction policies and sweeps

  // ── Networking ────────────────────────────────────────────────────
  method: "GET",                                       // "GET" | "POST" | "PUT" | "PATCH" | "HEAD"
  body: undefined,                                     // string | ArrayBuffer
  headers: undefined,                                  // merged on top of MediaCacheConfig.headers
  credentials: undefined,                              // overrides config-level
  resolveSignedUrl: undefined,                         // per-request signed-URL resolver

  // ── Queue & lifecycle ─────────────────────────────────────────────
  priority: "normal",                                  // "high" | "normal" | "low" | "background"
  signal: undefined,                                   // AbortSignal - cancels download (and pending retries)

  // Progress is observed via `handle.on("downloadProgress", ...)` - see
  // "Per-handle events" below. This avoids paying for progress when nobody
  // listens, and supports throttling (every / deltaPercent / deltaBytes).

  // ── Retry override (sparse-merges per lane onto cache.retry) ──────
  retry: undefined,                                    // inherit both lanes; transport lane ON by default, http lane OFF (opt in via retry.http.enabled)

  // ── Negative-cache override (merges onto cache.negativeCache) ─────
  negativeCache: undefined,                            // inherit the cache-level policy; { consult: false } forces this one request through an active suppression window
  maxInMemoryBodyBytes: undefined,                     // cap on a body held in memory for this request - inherits the cache-level maxInMemoryBodyBytes (default 100 MB)
})
```

`cache.get()` returns a `Handle` - a Promise you can also poll
synchronously via `handle.src` / `handle.status` / `handle.loading`,
subscribe to via `handle.onChange()`, or bind directly to a DOM element via
`handle.bind(imgEl)`. See the [Handle](#handle-cacheget-cross-platform-surface) section
below for the full surface.

### Per-request options (React Native)

Every field optional. Item-level `retry` sparse-merges per lane onto
cache-level `retry`.

```typescript
const result = await cache.get("https://cdn.example.com/hero.jpg", {
  strategy: "cache-first",                             // overrides the cache strategy
  ttl: undefined,                                      // seconds; undefined = inherit the cache ttl; 0 = expire immediately
  cacheKey: undefined,                                 // override derived key
  version: undefined,                                  // change-detection stamp: re-renders UI on change, no delete/re-download; ETag wins; use cacheKey for variants
  ignoreServerHeaders: false,
  includeQueryString: undefined,
  pinned: false,                                       // survive eviction
  tags: [],
  headers: {},
  priority: "normal",                                  // "high" | "normal" | "low" | "background"
  resolveSignedUrl: undefined,
  retry: undefined,                                    // inherit per lane; transport ON by default, http OFF (opt in via retry.http.enabled)
  negativeCache: undefined,                            // sparse-merges onto the cache-level policy; { consult: false } forces this request through an active suppression window
  maxInMemoryBodyBytes: undefined,                     // cap on a body held in memory for this request - inherits the cache-level maxInMemoryBodyBytes (default 100 MB)
})
```

### Per-request options (Flutter)

Every field optional. Item-level `retry` sparse-merges per lane onto
cache-level `retry`.

```dart
final result = await cache.get(url, options: GetOptions(
  strategy: CacheStrategy.cacheFirst,                 // overrides the cache strategy
  ttl: null,                                          // seconds; null = inherit the cache ttl; 0 = expire immediately
  cacheKey: null,                                     // override derived key
  version: null,                                      // change-detection stamp: re-renders UI on change, no delete/re-download; ETag wins; use a distinct cacheKey for variants
  ignoreServerHeaders: false,
  includeQueryString: null,
  tags: const [],
  headers: const {},
  resolveSignedUrl: null,
  retry: null,                                        // inherit per lane; transport ON by default, http OFF (opt in via retry.http.enabled)
  negativeCache: null,                                // sparse-merges onto the cache-level policy; NegativeCacheConfig(consult: false) forces this request through an active suppression window
  maxInMemoryBodyBytes: null,                         // cap on a body held in memory for this request - inherits the cache-level maxInMemoryBodyBytes (default 100 MB)
  pinned: false,                                      // survive eviction
  priority: DownloadPriority.normal,                  // high | normal | low | background
));
```

### Per-request options (Ionic / Capacitor)

Every field optional. Item-level `retry` sparse-merges per lane onto
cache-level `retry`.

```typescript
const result = await cache.get('https://cdn.example.com/hero.jpg', {
    strategy: 'cache-first',                             // overrides the cache strategy
    ttl: undefined,                                      // seconds; undefined = inherit the cache ttl; 0 = expire immediately
    cacheKey: undefined,                                 // override derived key
    version: undefined,                                  // change-detection stamp: re-renders UI on change, no delete/re-download; ETag wins; use a distinct cacheKey for variants
    ignoreServerHeaders: false,
    includeQueryString: undefined,
    pinned: false,
    tags: [],
    headers: {},
    resolveSignedUrl: undefined,                         // per-request signed-URL resolver
    retry: undefined,                                    // inherit per lane; transport ON by default, http OFF (opt in via retry.http.enabled)
    negativeCache: undefined,                            // sparse-merges onto the cache-level policy; { consult: false } forces this request through an active suppression window
    maxInMemoryBodyBytes: undefined,                     // cap on a body held in memory for this request - inherits the cache-level maxInMemoryBodyBytes (default 100 MB)
  },
})
```

### Per-request options (iOS / Swift)

Every field has a default; item-level `retry` sparse-merges per lane onto
cache-level `retry`.

```swift
let result = try cache.get(url, options: GetOptions(
    strategy: .cacheFirst,                              // overrides CacheConfig.strategy
    ttl: nil,                                           // seconds; nil = inherit the cache ttl; 0 = expire immediately
    cacheKey: nil,                                      // override derived key
    version: nil,                                       // change-detection stamp: re-renders UI on change, no delete/re-download; ETag wins; use a distinct cacheKey for variants
    ignoreServerHeaders: false,
    tags: [],
    headers: [:],
    resolveSignedUrl: nil,
    pinned: false,                                      // survive eviction
    includeQueryString: nil,
    retry: nil,                                         // inherit per lane; transport ON by default, http OFF (opt in via retry.http.enabled)
    negativeCache: nil,                                 // sparse-merges onto the cache-level policy; NegativeCacheConfig(consult: false) forces this request through an active suppression window
    maxInMemoryBodyBytes: nil,                          // cap on a body held in memory for this request - inherits the cache-level maxInMemoryBodyBytes (default 100 MB)
    priority: .normal                                   // .high | .normal | .low | .background
))
```

### Per-request options (Android / Kotlin)

Every field has a default; item-level `retry` sparse-merges per lane onto
cache-level `retry`.

```kotlin
val result = cache.get(url, GetOptions(
    strategy = CacheStrategy.CacheFirst,                // overrides CacheConfig.strategy
    ttl = null,                                         // seconds; null = inherit the cache ttl; 0 = expire immediately
    cacheKey = null,                                    // override derived key
    version = null,                                     // change-detection stamp: re-renders UI on change, no delete/re-download; ETag wins; use a distinct cacheKey for variants
    ignoreServerHeaders = false,
    tags = emptyList(),
    headers = emptyMap(),
    resolveSignedUrl = null,
    pinned = false,                                     // survive eviction
    includeQueryString = null,
    retry = null,                                       // inherit per lane; transport ON by default, http OFF (opt in via retry.http.enabled)
    negativeCache = null,                               // sparse-merges onto the cache-level policy; NegativeCacheConfig(consult = false) forces this request through an active suppression window
    maxInMemoryBodyBytes = null,                        // cap on a body held in memory for this request - inherits the cache-level maxInMemoryBodyBytes (default 100 MB)
    priority = DownloadPriority.NORMAL,                 // HIGH | NORMAL | LOW | BACKGROUND
))
```

<!-- docs:/tabs -->

### The `version` option is a re-render stamp, not a version store

`version` is a **change-detection stamp** written onto the entry. It does
**not** keep historical copies, and - despite the "cache-buster" shorthand - it
**does not delete the cached bytes or re-download from the network.** All it
does is change the entry's stamp so the reactive layer knows the content
changed and reloads the *current* cached bytes (re-decode / re-render). Two
`get()` calls with the same key and different `version` values resolve to the
*same* entry; the later call simply overwrites the stamp. Think "manual
`ETag`", not "S3 object versioning".

It feeds the change-detection stamp surfaced on the handle
(`HandleState.version`), with this precedence:

1. the server **`ETag`**, when present - the canonical "did the bytes change?"
   signal, which **takes precedence over `version`**;
2. your **`version`** - used only when there is no `ETag` (signed URLs, opaque
   or static origins that don't send one);
3. **`size:lastAccessedAt`** - a final fallback that flips on any byte swap or
   TTL refresh.

On the web, the framework hooks append the resolved stamp to the media URL as a
`#v=<stamp>` fragment (e.g. `hero.jpg#v=v3`). The bytes are unchanged on disk;
the fragment only makes the browser's in-memory **decode** cache re-decode the
same resource (mobile behaves the same - RN's image loader keys on the full URI
string, while the file path is opened with the fragment stripped; this is why
`src` is a `file://` URI on React Native rather than the bare path the Kotlin
and Swift SDKs report, since a fragment needs a URI to hang off and RN reads a
scheme-less path as the name of a bundled drawable). This is what
lets a `<img>`/`<video>` visibly refresh after [stale-while-revalidate](#cache-strategies)
lands fresh bytes on the same URL. The fragment never reaches the server (HTTP
strips fragments before the request goes out, and the Service Worker normalises
it off before cache lookup), so it is safe alongside `<video>` range requests.

Capacitor takes one step more than React Native. A WebView refuses a `file://`
load from an app-origin page, so the plugin routes the path through the local
bridge server Capacitor already runs (`Capacitor.convertFileSrc`) and
percent-encodes each segment on the way - a literal `#` in a cache key would
otherwise truncate the path, with a `#v=` stamp about to be appended to it. So
`src` is a `blob:` URL on web, a bridge-server URL on iOS/Android, and a bare
filesystem path only in the Kotlin and Swift SDKs, whose image loaders want
one. What each platform owes you is a src its own loader can open.

**To store variants side by side** - keep `v1` on disk while `v2` downloads and
evict each independently - give them **different cache keys** instead, e.g.
`cache.get(url, { cacheKey: "hero@v1" })` vs `{ cacheKey: "hero@v2" }`.
`version` is the wrong tool for that.

> `version` is accepted on both `get()` and `put()` on every binding
> (web, React Native, Flutter, Capacitor/Ionic, iOS, Android). On the native
> SDKs the core writes it onto the entry on every resolve; the read-side stamp
> is then surfaced on the handle/hook state (`version`) for change detection.

---

## Reading Cached Data

`CachedMedia` exposes body readers for non-media payloads (JSON configs,
text, raw bytes) with the same surface on every platform.

<!-- docs:tabs -->

### Reading cached data directly (Web / JavaScript)

`CachedMedia` exposes `.data()`, `.text()`, and `.json()` methods that mirror
the standard `fetch()` Response API. They let you read the cached body without
creating a blob URL, which is useful for JSON configs, text files, or any
non-media asset where you need the raw bytes.

```typescript
const result = await cache.get("https://api.example.com/config.json")

// Parse as JSON
const config = await result.json()

// Or read as a UTF-8 string
const readme = await (await cache.get("https://cdn.example.com/readme.txt")).text()

// Or get the raw ArrayBuffer
const wasm = await (await cache.get("https://cdn.example.com/module.wasm")).data()
```

All three methods are **lazy** and **zero-copy** - for freshly downloaded data
and cache hits, the bytes are already in memory so `.data()` resolves instantly
without a storage round-trip. For rare edge cases (e.g. a 304 revalidation
where the body wasn't re-read), a single storage read is performed on first
call. Once resolved, the result is cached internally so repeated calls (e.g.
`result.text()` twice) never trigger additional I/O. This works identically
with and without a Service Worker: the SW handles the `result.src` path for
media elements, while `.data()` / `.text()` / `.json()` read directly from
the in-memory buffer (or storage adapter as fallback) on the main thread.

**Framework hooks:** The React `useCachedMedia` hook and Angular
`MediaCacheService.get()` both expose the full `CachedMedia`, so body methods
are available via `result.data()` / `result.text()` / `result.json()`. The
video-specific helpers in Vue, Preact, Solid, and Svelte only surface a URI
for `<video src>` usage. For body access in those frameworks, call
`cache.get()` directly:

```typescript
// Vue example - reading JSON through the cache
const result = await cache.get("https://api.example.com/config.json")
const config = await result.json()
```

### Reading cached data directly (React Native)

Body methods on the `media-cache-react-native` native backend
walk a three-tier dispatch chain (re-checked on every call, so an asynchronous
JSI install completing after JS startup is picked up automatically):

1. **JSI fast path** (`globalThis.__mc_readBytes`) - zero-copy `ArrayBuffer`
   backed by an mmap'd C++ buffer. Available on every architecture and on
   Hermes and JavaScriptCore alike. Installed synchronously on old arch and new
   arch with the legacy bridge (via `RCTBridge.runtime` on iOS,
   `javaScriptContextHolder` on Android), on iOS bridgeless asynchronously from
   `getTurboModule:` via the TurboModule `CallInvoker`, and on Android
   bridgeless through `javaScriptContextHolder` as well.
2. **Native bridge fallback** (`readBytes` returning base64) - always correct,
   covers the rare microsecond window before the eager async install lands and
   any future engine where JSI install fails. ~33% wire overhead versus JSI.
3. **`fetch(src)` last-resort** - used only when no native module is
   installed (vanilla web unit tests, Capacitor-style WebViews); RN's `fetch`
   does not resolve `file://` so the bridge fallback covers RN comprehensively.

```typescript
// React Native - reading JSON through the cache (any of these work):
const result = await cache.get("https://api.example.com/config.json")
const config = await result.json()
```

### Reading cached data directly (Flutter)

`CachedMedia` exposes body readers that mirror the web / RN API for non-media
payloads (JSON configs, text, raw bytes). All four are async and decode the
file at `result.src` exactly once - repeated calls on the same `CachedMedia`
re-read the file each time, so cache the decoded value yourself if you call
the same reader more than once on the same response.

```dart
final result = await cache.get('https://api.example.com/config.json');
if (result != null) {
  final Uint8List bytes = await result.data();
  final String body  = await result.text();
  final Map<String, dynamic> json = await result.json();
  final List<dynamic>        list = await result.jsonList();
}
```

`json()` returns `Future<Map<String, dynamic>>` and throws if the body is a
top-level array; `jsonList()` is the array equivalent. Both throw
`FormatException` on malformed JSON.

### Reading cached data directly (Ionic / Capacitor)

`CachedMedia` returned from `MediaCache.get(...)` exposes body readers that
mirror the web / RN / Flutter API for non-media payloads.

```typescript
const result = await cache.get("https://api.example.com/config.json");

const buf:    ArrayBuffer = await result.data();
const body:   string      = await result.text();
const config: { version: number } = await result.json();
```

All three are async and read the cached file once per call. On the JS engine
the read goes through its storage adapter; on the native engine the bridge
returns bytes from the native cache.

### Reading cached data directly (iOS / Swift)

`CachedMedia` exposes body readers that mirror the web / RN / Flutter API
for non-media payloads. All four read the file at `result.src` synchronously
and throw on I/O / decode errors.

```swift
struct AppConfig: Decodable { let version: Int }

// `get` hands back a Handle synchronously - await its `value` for the entry.
guard let result = try await cache.get("https://api.example.com/config.json").value else { return }

let bytes:  Data       = try result.data()                   // mmap-backed when safe
let body:   String     = try result.text()                   // UTF-8
let any:    Any        = try result.json()                   // JSONSerialization
let typed:  AppConfig  = try result.json(AppConfig.self)     // JSONDecoder
```

The two `json()` overloads cover both untyped (`Any`) and `Decodable` cases.

### Reading cached data directly (Android / Kotlin)

`CachedMedia` exposes body readers that mirror the web / RN / Flutter API
for non-media payloads. All four read the file at `result.src` synchronously
on the calling thread - call them off the main thread.

```kotlin
// `get` hands back a Handle synchronously - await it from a coroutine, or use
// the blocking overload as here. Both belong off the main thread.
val result = cache.getBlocking("https://api.example.com/config.json") ?: return

val bytes: ByteArray = result.data()                       // raw bytes
val body:  String    = result.text()                       // UTF-8 (override via charset arg)
val obj:   JSONObject = result.json()                      // top-level object
val arr:   JSONArray  = result.jsonArray()                 // top-level array
```

`json()` and `jsonArray()` throw `org.json.JSONException` on malformed input
or shape mismatch (e.g. calling `json()` on an array body).

<!-- docs:/tabs -->

### Body-method return types across bindings

The `data()` / `text()` / `json()` method **names** are identical on every
binding (this is the cross-platform contract - see C19 in
`PRE_RELEASE_AUDIT.md`). The **return types**, however, are deliberately
left platform-idiomatic so each language uses its native JSON primitive
without dragging in a new dependency:

| Binding | `data()` | `text()` | `json()` | Array-of-JSON helper | Notes |
|---|---|---|---|---|---|
| Web (`media-cache`) | `Promise<ArrayBuffer>` | `Promise<string>` | `Promise<T>` (generic, `T = unknown`) | - (use `json<T extends unknown[]>()`) | Mirrors `fetch()` `Response`. Generic typed JSON via TS structural types. |
| React Native (`media-cache-react-native`) | `Promise<ArrayBuffer>` | `Promise<string>` | `Promise<T>` (generic, `T = unknown`) | - (same as web) | Same shape as web; bytes flow through the JSI fast path (zero-copy `ArrayBuffer`) or the base64 TurboModule fallback. |
| Capacitor (`media-cache-capacitor`) | `Promise<ArrayBuffer>` | `Promise<string>` | `Promise<T>` (generic, `T = unknown`) | - (same as web) | Identical TypeScript surface on both engines; the native engine reads bytes with a plugin call, the JS engine from its storage adapter. |
| Swift (`MediaCacheKit`) | `func data() throws -> Data` | `func text() throws -> String` | `func json(options:) throws -> Any` **and** `func json<T: Decodable>(_ type: T.Type, decoder:) throws -> T` | - (use the `Decodable` overload with `[T]`) | Two `json()` overloads: untyped `Any` from `JSONSerialization.jsonObject(with:)` for ad-hoc reads, typed `Decodable` for `Codable` integration. |
| Kotlin (`media-cache-android`) | `fun data(): ByteArray` | `fun text(): String` | `fun json(): JSONObject` | `fun jsonArray(): JSONArray` | Returns `org.json.JSONObject` / `JSONArray` - Android's built-in JSON primitive, no Moshi / Kotlinx-Serialization dep. Top-level array bodies use `jsonArray()`. |
| Flutter (`media_cache`) | `Future<Uint8List> data()` | `Future<String> text()` | `Future<Map<String, dynamic>> json()` | `Future<List<dynamic>> jsonList()` | Returns Dart's standard `Map` / `List` of `dynamic` (Dart's idiomatic JSON shape, matches `dart:convert`'s `jsonDecode`). Top-level array bodies use `jsonList()`. |

This is **idiomatic API design, not drift**: every binding offers the same
four operations under the same names, but each one returns the language's
native JSON primitive so callers don't have to learn a foreign type system.
The only place the *names* differ is the array helper - Kotlin uses
`jsonArray()` and Flutter uses `jsonList()` to match each language's
native naming for the array primitive (`JSONArray` vs `List`); web / RN /
Capacitor / Swift fold the array case into the typed `json<T>()` overload.

---

## Checking What's Cached: `has()`

`has()` is an index lookup available on every platform: is there an entry for
this? Two things about it are worth knowing before you build on the answer -
what it accepts, and what `true` actually promises.

**It takes a URL or a cache key.** The argument is tried as a key first and then
resolved as a URL, so the URL you called `get()` with is always a valid
argument - including one you haven't normalized, with a fragment or query params
in another order. An entry stored under an explicit `cacheKey` answers to that
key and not to the URL it came from, because the URL resolves to a derived key
nothing ever wrote.

**It means existence, not readiness.** Two things it deliberately does not tell
you:

- **Freshness.** An expired entry answers `true`. It is still in the index -
  that is what lets stale-while-revalidate serve it - so `has()` is not "is this
  fresh?".
- **Completeness.** A video with one byte range cached answers `true`. For
  "can I play this offline?", ask for the entry instead and look at its ranges -
  `getMetadataSync()` on the web, `getMetadata()` on native - or simply call
  `get()` and let the strategy decide.

Reach for it to decide *what to show*, not *what is playable*: an offline badge,
gating a prefetch you'd rather skip, a branch that avoids constructing a request
at all. When you need the size, expiry, or coverage as well, ask for the entry
directly instead - one call answers existence and everything else with it.

<!-- docs:tabs -->

### Checking what's cached (Web / JavaScript)

```typescript
if (await cache.has("https://cdn.example.com/video.mp4")) {
  // ...
}

// Custom keys answer to themselves
await cache.put(null, bytes, { cacheKey: "poster:42" })
await cache.has("poster:42")   // true

// Need more than a yes/no? One synchronous call, no await:
const entry = cache.getMetadataSync("https://cdn.example.com/video.mp4")
if (entry && entry.expiresAt > Date.now()) {
  // cached *and* fresh
}
```

There is deliberately no `hasSync`: `getMetadataSync()` answers existence with
`!== null` and hands you the size and expiry in the same call.

### Checking what's cached (React Native)

```typescript
const cached = await cache.has("https://cdn.example.com/video.mp4")
```

### Checking what's cached (Flutter)

```dart
final cached = await cache.has('https://cdn.example.com/video.mp4');
```

### Checking what's cached (Ionic / Capacitor)

```typescript
const isCached = await cache.has('https://cdn.example.com/video.mp4');
```


### Checking what's cached (iOS / Swift)

```swift
if cache.has("https://cdn.example.com/video.mp4") {
    // ...
}
```

Synchronous - it is an index lookup, so there is nothing to await.

### Checking what's cached (Android / Kotlin)

```kotlin
if (cache.has("https://cdn.example.com/video.mp4")) {
    // ...
}
```

Synchronous - an index lookup, safe to call from anywhere.

### Checking what's cached (C++)

```cpp
if (cache.has("https://cdn.example.com/video.mp4")) {
    // ...
}
```

<!-- docs:/tabs -->

---

## Cache Strategies

| Strategy | Behaviour |
|----------|-----------|
| **Cache First** | Return cached data if available; fetch from network only on miss or expiry. On a failed refetch, expired bytes may still be served as a last resort (see [stale-if-error](#offline-mobile-apps)). |
| **Network First** | Always fetch from network; fall back to cache on failure (expired entries only within the stale-if-error window). |
| **Stale While Revalidate** | Spec-compliant 3-state model: **Fresh** (serve from cache, no network), **Stale-in-window** (serve stale + background revalidate), **Too-stale** (blocking network fetch). Respects `max-age` and `stale-while-revalidate` directives from `Cache-Control`. |
| **Cache Only** | Return cached data or throw an error on a miss. Never hits the network. |
| **Network Only** | Always fetch from network. Never reads from cache. |

<!-- docs:platforms ios android -->

```swift
// iOS
let result = try await cache.get(url, strategy: .cacheFirst).value
// cache-only: throws MediaCacheError.cacheOnlyMiss on a miss
let cached = try await cache.get(url, strategy: .cacheOnly).value
```

```kotlin
// Android
val result = cache.get(url, strategy = CacheStrategy.CacheFirst)
```

<!-- docs:/platforms -->

<!-- docs:platforms js -->

### Custom strategies

`strategy` takes a type, a `{ type, …options }` descriptor, or a class
instance - at the cache level and per request. The built-ins are classes too,
so a built-in with options is just an instance:

```ts
import { MediaCache, NetworkFirst } from "media-cache";

cache.get(url, { strategy: "network-first" });
cache.get(url, { strategy: { type: "network-first", fallbackAfterMs: 3000 } });
cache.get(url, { strategy: new NetworkFirst({ fallbackAfterMs: 3000 }) });
```

`fallbackAfterMs` is a wait deadline, not a network timeout: after it passes,
the request is answered from the cache while the download carries on and
refreshes it. With nothing cached, the request keeps waiting. Transport
timeouts are request config (`timeouts`).

A custom strategy extends `Strategy` and answers a request with the building
blocks on its handler - the same ones the built-ins use:

```ts
import { CacheOnlyMissError, Strategy, type StrategyHandler } from "media-cache";

/** Media on Wi-Fi, cache only on cellular. */
class WifiOnlyDownloads extends Strategy {
  readonly type = "wifi-only";
  constructor(private readonly onWifi: () => boolean) { super(); }

  async handle(h: StrategyHandler) {
    const hit = await h.cacheMatch({ acceptStale: !this.onWifi() });
    if (hit) return hit;
    if (!this.onWifi()) throw new CacheOnlyMissError(h.cacheKey);
    return h.fetchAndCachePut();
  }

  // How byte-range, streaming and segment requests treat this strategy.
  get streaming() { return this.onWifi() ? "cache-first" : "cache-only"; }
}

const cache = new MediaCache({
  strategies: [new WifiOnlyDownloads(isOnWifi)],
  strategy: "wifi-only",
});
```

| Handler member | What it does |
|---|---|
| `cacheMatch({ acceptStale?, acceptMustRevalidate? })` | Serve from the cache - fresh entries only unless widened. Emits `cacheHit`, runs `cacheWillRead`, drops a row whose bytes have gone. `null` on a miss. |
| `fetchAndCachePut({ deadlineMs? })` | Fetch and store, with coalescing, the queue, negative caching, signed URLs, retry, conditional requests and `cacheWillWrite`. Past `deadlineMs` it rejects with `DeadlineExceededError`, whose `download` is the still-running fetch. |
| `fetch()` | Fetch without storing, never conditional. |
| `serveStale(error)` | The `staleIfError` fallback after a failed fetch, or `null`. |
| `revalidate()` | Refresh in the background; reported on the handle as a revalidation. |
| `waitUntil(promise)` | Track background work; a rejection is logged (`strategy.background_failed`). |
| `freshness`, `entry`, `cacheKey`, `url`, `options`, `signal` | The request and its entry - freshness is `fresh`, `stale`, `expired` or `missing`. |

The rules:

- **What persists is the type.** An entry remembers which strategy fetched it,
  and a later `get()` without a strategy resolves that type through the
  cache-level `strategy`, then `strategies`, then the built-ins. An instance
  passed per request answers that request only.
- **An entry naming a type nothing is registered as** - the strategy was
  removed or renamed - falls back to the cache-level strategy, with a
  `strategy.unregistered` warning once per type. Asking for an unregistered
  type per request rejects with `UNKNOWN_STRATEGY`.
- **Types are unique.** Two different instances with one type, or a custom
  class claiming a built-in type, throw `STRATEGY_TYPE_CONFLICT` when the
  cache is created.
- **The result must come from the handler.** Returning anything else rejects
  with `STRATEGY_RESULT_INVALID`.
- **Don't call `cache.get()` for the same key from inside `handle()`** - it
  waits on the request's own download. Use the handler.
- **`streaming`** - `"cache-first"` (the default), `"network-first"`,
  `"cache-only"` or `"network-only"` - is what range, streaming and HLS/DASH
  segment requests follow. They run per range or segment, so they never call
  `handle()`.

Custom strategies written this way run in the JS engine: the web, the
framework bindings, the service worker, and `JsMediaCache` in React Native and
Capacitor. The native engines run strategies written in C++ - see
[Custom C++ strategies](#custom-c-strategies). An app on both engines writes
one of each under the same type, as with [cache plugins](#cache-plugins).

<!-- docs:/platforms -->

<!-- docs:platforms cpp -->

### Custom C++ strategies

On the native engines - iOS, Android, Flutter, and `NativeMediaCache` in React
Native and Capacitor - a request is resolved in the C++ core, so a custom
strategy is written in C++ (or in C, see
[Writing a strategy in C](#writing-a-strategy-in-c)), registered by type, and
selected by that type from every binding. It answers a request with the same building blocks as the
built-ins, so plugins, events, coalescing, retry and negative caching come with
it.

```cpp
// stale_first_strategy.cpp
#include <mediacache/cache_strategy.h>

/** A fresh or stale cached copy before the network, optionally refreshed behind it. */
class StaleFirst : public mediacache::ICacheStrategy {
    bool refresh_;
public:
    explicit StaleFirst(bool refresh) : refresh_(refresh) {}
    std::string type() const override { return "stale-first"; }

    mediacache::GetResult handle(mediacache::StrategyHandler& h) override {
        mediacache::CacheMatchOptions match;
        match.acceptStale = true;
        if (auto hit = h.cacheMatch(match)) {
            if (refresh_ && h.freshness() != mediacache::Freshness::Fresh) h.revalidate();
            return *hit;
        }
        return h.fetchAndCachePut();
    }
};

static std::shared_ptr<mediacache::ICacheStrategy> createStaleFirst(
    const mediacache::ScalarConfig& cfg) {
    return std::make_shared<StaleFirst>(mediacache::configBool(cfg, "refresh", true));
}

__attribute__((constructor))
static void registerStaleFirst() {
    mediacache::registerCacheStrategyFactory("stale-first", createStaleFirst);
}
```

The file goes into your app's native target exactly like a custom eviction
policy - see [the build setup there](#step-3-build-setup).
`registerCacheStrategyFactory` returns `false` and registers nothing for a
built-in type.

| Handler member | What it does |
|---|---|
| `cacheMatch(match)` | Serve from the cache - fresh entries only unless `match.acceptStale` / `match.acceptMustRevalidate` widen it. Runs `cacheWillRead`, emits the hit, drops a row whose bytes have gone. `std::nullopt` on a miss. |
| `fetchAndCachePut(deadlineMs = -1)` | Fetch and store, with coalescing, the queue, negative caching, signed URLs, retry, conditional requests and `cacheWillWrite`. Past `deadlineMs` it returns a `DEADLINE_EXCEEDED` failure while the download carries on; calling it again on the same handler waits for that download. |
| `fetch()` | Fetch without storing, never conditional. |
| `serveStale()` | The `staleIfError` fallback after a failed fetch, or `std::nullopt`. |
| `revalidate()` | Refresh in the background with a conditional request. |
| `miss(message)` | A cache-miss failure for this key - how a strategy refuses a request. |
| `url()`, `cacheKey()`, `options()`, `entry()`, `freshness()` | The request and its entry - freshness is `Fresh`, `Stale`, `Expired` or `Missing`. |

Select it by type from any binding. A strategy configured once in `strategies`
gives its options to every request that names the bare type, and to every entry
stored under that type; options on a single request build a one-off instance
for that request and leave the configured one alone:

```swift
// iOS
let cache = MediaCache.create(CacheConfig(
    strategies: [.custom("stale-first", config: ["refresh": false])]
))
let a = try await cache.get(url, strategy: .custom("stale-first")).value
let b = try await cache.get(url, strategy: .custom("stale-first", config: ["refresh": true])).value
```

```kotlin
// Android
val cache = MediaCache.create(context, CacheConfig(
    strategies = listOf(CacheStrategy.Custom("stale-first", mapOf("refresh" to false)))
))
val a = cache.get(url, strategy = CacheStrategy.Custom("stale-first"))
val b = cache.get(url, GetOptions(strategy = CacheStrategy.Custom("stale-first", mapOf("refresh" to true))))
```

```dart
// Flutter
final cache = await MediaCache.create(const CacheConfig(
  strategies: [CacheStrategy('stale-first', {'refresh': false})],
));
final a = await cache.get(url, options: const GetOptions(strategy: CacheStrategy('stale-first')));
final b = await cache.get(url,
    options: const GetOptions(strategy: CacheStrategy('stale-first', {'refresh': true})));
```

```ts
// React Native (media-cache-react-native) and Ionic / Capacitor (media-cache-capacitor)
import { NativeMediaCache, type StrategyConfig } from "media-cache-react-native";

/** A descriptor class: the type, with its options as fields - like the built-ins. */
class StaleFirst implements StrategyConfig {
  readonly type = "stale-first";
  constructor(public refresh = true) {}
}

const cache = await NativeMediaCache.create({
  name: "mediacache",
  strategies: [new StaleFirst(false)],                 // or { type: "stale-first", refresh: false }
});
const a = await cache.get(url, { strategy: "stale-first" });
const b = await cache.get(url, { strategy: new StaleFirst(true) });
```

```cpp
// C++
mediacache::MediaCacheConfig config;
config.strategies.push_back({"stale-first", {{"refresh", false}}});
mediacache::MediaCache cache(config);

mediacache::GetOptions opts;
opts.strategy = "stale-first";
opts.strategyConfig = {{"refresh", true}};             // omit for the configured instance
auto result = cache.get(url, opts);
```

The built-ins take their options the same way:
`.networkFirst(fallbackAfterMs: 3000)` on iOS,
`CacheStrategy.NetworkFirst(fallbackAfterMs = 3000)` on Android,
`NetworkFirst(fallbackAfterMs: 3000)` on Flutter, and
`new NetworkFirst({ fallbackAfterMs: 3000 })` in React Native and Capacitor.
Past `fallbackAfterMs` a network-first request is answered from the cache while
the download carries on; with nothing cached it keeps waiting.

The rules:

- **What persists is the type.** Options never are: an entry fetched with
  `{ type: "stale-first", refresh: true }` is read later through whatever
  `strategies` configures for `stale-first`, else the factory with no options.
- **`type()` must not change between releases** - entries already store it. A
  strategy whose behaviour changes needs a new type.
- **An unregistered type is not fatal at construction.** In `strategies` it is
  skipped, and as the cache-level `strategy` it falls back to `cache-first`,
  each with a `config.option_downgraded` warning; a duplicate type in
  `strategies` is skipped the same way. An entry whose stored type is gone is
  read with the cache-level strategy (`strategy.unregistered`, once per type).
  Naming an unregistered type on a request fails it with `UNKNOWN_STRATEGY`.
- **`handle()` runs synchronously on the `get()` thread** and may block. Keep
  factories cheap: a request with options builds an instance per `get()`.
- **The result must come from the handler.** A successful result built any
  other way becomes a `STRATEGY_RESULT_INVALID` failure; failures, such as
  `h.miss(...)`, may be built freely.
- **Don't call the cache's `get()` for the same key from inside `handle()`** -
  it waits on the download this request is about to lead.
- **`streaming()`** - `StreamingBehaviour::CacheFirst` (the default),
  `NetworkFirst`, `CacheOnly` or `NetworkOnly` - is what range, streaming and
  HLS/DASH segment requests follow; they never call `handle()`.
- **Native options are host-language scalars** - `Int`/`Long`, `Double`,
  `String` and `Bool` - read in C++ with `configInt()`, `configDouble()`,
  `configString()` and `configBool()`. Swift and Kotlin strategies are not
  supported yet; the strategy has to be C++ or C.

#### Writing a strategy in C

A strategy can also be written against the C vtable in `mediacache_ext.h`, for a
language with no C++ interop (Rust, Zig, Go via cgo, Dart FFI). The core wraps it
in an `ICacheStrategy`, so it is registered by type, selected and persisted
exactly like the C++ one above, and the rules above apply unchanged. The
[`"c-stale-fallback"` example](native/tester-plugins/strategy_example.c) is a
complete reference in plain C99: a fetch with a deadline that falls back to
whatever copy the cache still has.

`handle` gets an `mc_strategy_handler_t*` with the same building blocks as
`StrategyHandler`. Each returns an `mc_strategy_result_t*` owned by the handler;
return one of them:

```c
#include <mediacache/mediacache.h>
#include <stdlib.h>
#include <string.h>

/* The C twin of StaleFirst above, with its options in `self`. */
typedef struct { int refresh; } stale_first_t;

static const mc_strategy_result_t* handle(void* self, mc_strategy_handler_t* h) {
    const stale_first_t* s = (const stale_first_t*)self;
    const mc_strategy_result_t* hit = mc_handler_cache_match(h, /*accept_stale=*/1, 0);
    if (hit != NULL) {
        if (s->refresh && mc_handler_freshness(h) != MC_FRESHNESS_FRESH) mc_handler_revalidate(h);
        return hit;
    }
    return mc_handler_fetch_and_cache_put(h, /*deadline_ms=*/-1);
}

static int create(void* factory_data, const char* config_json, void** out_self) {
    stale_first_t* s = calloc(1, sizeof *s);
    if (s == NULL) return 1;
    s->refresh = config_json == NULL || strstr(config_json, "\"refresh\":false") == NULL;
    *out_self = s;
    return 0;
}

static const mc_cache_strategy_vtable_t kStaleFirst = {
    .struct_size = sizeof(mc_cache_strategy_vtable_t),
    .destroy = free,
    .streaming = MC_STREAMING_CACHE_FIRST,
    .handle = handle,
};

/* Once, before the first cache that uses it is created. -1 for a built-in type. */
int register_stale_first(void) {
    return mc_register_cache_strategy("stale-first", &kStaleFirst, create, NULL, NULL);
}
```

What differs from C++:

- **`handle` must answer before it returns.** A strategy is the one extension
  kind with no deferred calls, so a vtable with `MC_EXT_DEFERS` is refused.
- **The handler and its results last for one `handle` call**, on that call's
  thread. Returning NULL, or a pointer from an earlier call, fails the get with
  `STRATEGY_RESULT_INVALID`.
- **A failed block hands back a failed result** rather than throwing: test it
  with `mc_strategy_result_ok` and read `mc_strategy_result_error`. Returning
  it fails the get exactly as a built-in strategy's failure would.
- **One instance per type serves every request of a cache**, so `handle` runs on
  several threads at once. `config_json` carries the descriptor's scalars, and a
  request with options of its own gets its own instance, as in C++.

<!-- docs:/platforms -->

### Reactive Stale-While-Revalidate

When using the `stale-while-revalidate` strategy, the `Handle` returned by `cache.get()` is **reactive**: it delivers stale data instantly, then automatically pushes the fresh version after background revalidation completes. Consumers see the content update in-place without any extra code.

The SWR implementation follows a **spec-compliant 3-state model** based on the HTTP `Cache-Control` directives `max-age` and `stale-while-revalidate` (per [RFC 5861](https://tools.ietf.org/html/rfc5861)):

| State | Condition | Behaviour |
|-------|-----------|-----------|
| **Fresh** | `age < max-age` | Serve from cache. No network request at all. |
| **Stale-in-window** | `max-age ≤ age < max-age + stale-while-revalidate` | Serve stale immediately, trigger background revalidation. |
| **Too-stale** | `age ≥ max-age + stale-while-revalidate` | Blocking network fetch (entry is too old to serve). |

When no `stale-while-revalidate` directive is present but the caller explicitly requests the SWR strategy, the stale window is treated as unlimited - stale data is always served while revalidating in the background.

**State flow:**

```
[downloading] ──▶ [cached]        (stale data ready - immediate)
                     │
                     ▼
               [revalidating]     (background fetch in progress)
                     │
              ┌──────┴──────┐
              ▼              ▼
          [cached]     [revalidated]
         (304: same     (200: new data,
          data, done)    URI updated)
```

**How it works:** `cache.get()` resolves its Promise with the stale result immediately. In the background, a conditional request (`If-None-Match` / `If-Modified-Since`) is sent. When that request completes:

- **304 Not Modified**: TTL is refreshed, handle stays at `"cached"`. No visible change.
- **200 OK with new data**: handle transitions to `"revalidated"` with an updated `src`. All `onChange` subscribers and `bind()` targets receive the new URL automatically.

Consumers that only `await` the handle get the stale result. Only `onChange` subscribers and `bind()` targets see the live update.

<!-- docs:platforms web -->

### SWR in framework hooks (React / Vue / Solid / Preact)

Framework hooks already subscribe to `onChange` internally. A component using SWR will render the stale image first, then re-render with the fresh version automatically:

```jsx
function Avatar({ url }) {
  const { src, status } = useCachedMedia(url, {
    strategy: "stale-while-revalidate",
  });
  return <img src={src} />;  // renders stale, then auto-updates if data changed
}
```

<!-- docs:/platforms -->

<!-- docs:platforms js -->

### Vanilla JS: `handle.bind()` and `handle.onChange()`

The `bind()` method sets a property on any target object and keeps it updated. It works with `<img>`, `<video>`, `<audio>`, `<source>`, `<a>`, `<link>`, or any plain JS object:

```javascript
const handle = cache.get("/hero.jpg", { strategy: "stale-while-revalidate" });

// Default: sets .src (works for <img>, <video>, <audio>, <source>)
const unbind = handle.bind(img);

// Explicit attribute for <a> or <link>
handle.bind(anchor, "href");

// Arbitrary JS object
handle.bind(myState, "backgroundUrl");

// Cleanup
unbind();
```

`bind(target, attribute?)` sets `target[attribute]` immediately (attribute defaults to `"src"`) and subscribes to `onChange` so the property is updated on every state change. It returns an unbind function.

#### `handle.onChange()`: full lifecycle control

For full control over the update lifecycle:

```javascript
const handle = cache.get("/hero.jpg", { strategy: "stale-while-revalidate" });
img.src = handle.src;  // stale data immediately

handle.onChange(({ src, status }) => {
  if (status === "revalidated") {
    img.src = src;  // fresh data arrived
  }
});
```

<!-- docs:/platforms -->

<!-- docs:platforms ios android -->

### Native SDKs (iOS & Android): three levels of reactivity

Native SDKs provide three levels of reactivity - pick whichever fits your architecture:

#### `bind()`: callback-based, works with any content type

The generic `bind(url:onUpdate:)` calls your closure immediately with the current result, then again whenever SWR revalidation produces new data. It manages the event listener lifecycle for you - just call the returned cancel/close handle when done. No coroutine scope or async context required.

```swift
// iOS - image (uses mmap internally for zero-copy)
let cancel = cache.bind(url: avatarURL) { result in
    let image = UIImage(contentsOfFile: result.src)
    DispatchQueue.main.async { imageView.image = image }
}

// iOS - video
let cancel = cache.bind(url: videoURL) { result in
    player.replaceCurrentItem(with: AVPlayerItem(url: URL(fileURLWithPath: result.src)))
}

cancel()  // stop listening
```

```kotlin
// Android - image
val handle = cache.bind(url) { result ->
    val bitmap = BitmapFactory.decodeFile(result.src)
    imageView.post { imageView.setImageBitmap(bitmap) }
}

// Android - video (ExoPlayer)
val handle = cache.bind(videoUrl) { result ->
    player.setMediaItem(MediaItem.fromUri(result.src))
}

handle.close()  // stop listening
```

**ImageView convenience** - a one-liner overload for the most common case:

```swift
// iOS - decodes via mmap, auto-updates on SWR
let cancel = cache.bind(imageView, url: "https://cdn.example.com/hero.jpg")
```

```kotlin
// Android - decodes via BitmapFactory, auto-updates on SWR
val handle = cache.bind(imageView, "https://cdn.example.com/hero.jpg")
```

#### Reactive streams: for Compose / SwiftUI / custom views

`getFlow()` / `getStream()` return `CachedMedia` (src, cacheKey, size) - content-agnostic and suitable for any file type. Use `decodeBitmap()` / `decodeImage(from:)` as convenience helpers for image decoding.

On iOS, `decodeImage(from:)` uses `mappedData(forCacheKey:)` under the hood - Core Graphics decodes directly from mmap'd pages with no heap copy for the raw bytes. On Android, `decodeBitmap()` uses `BitmapFactory.decodeFile()` which reads natively through Skia in chunks, with the OS paging data from the file cache on demand.

```kotlin
// Android - Kotlin Flow
cache.getFlow(url, strategy = CacheStrategy.StaleWhileRevalidate)
    .mapNotNull { cache.decodeBitmap(it) }
    .collect { bitmap -> imageView.setImageBitmap(bitmap) }

// Jetpack Compose
@Composable
fun CachedImage(url: String, cache: MediaCache) {
    val bitmap by cache.getFlow(url, strategy = CacheStrategy.StaleWhileRevalidate)
        .mapNotNull { cache.decodeBitmap(it) }
        .collectAsState(initial = null)
    bitmap?.let { Image(bitmap = it.asImageBitmap(), contentDescription = null) }
}
```

```swift
// iOS - AsyncStream with zero-copy mmap decoding
for try await result in cache.getStream(url, strategy: .staleWhileRevalidate) {
    imageView.image = cache.decodeImage(from: result)  // mmap → Core Graphics
}

// SwiftUI
struct CachedImage: View {
    let url: String
    let cache: MediaCache
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image { Image(uiImage: image).resizable() }
            else { ProgressView() }
        }
        .task {
            // The stream throws whatever `get` would have thrown, so a failed
            // fetch is visible here rather than looking like an empty result.
            do {
                for try await result in cache.getStream(url, strategy: .staleWhileRevalidate) {
                    image = cache.decodeImage(from: result)
                }
            } catch {
                // show a placeholder, retry, report - your call
            }
        }
    }
}
```

> **Note:** For non-image content (video, audio, arbitrary files), use `result.src` directly. On iOS, `mappedData(forCacheKey: result.cacheKey)` gives zero-copy raw byte access. On Android, `mapFile(result.cacheKey)` returns a `DirectByteBuffer` over mmap'd memory - useful for custom JNI decoders or direct `ByteBuffer` consumers.

#### Raw revalidation event: for maximum control

```swift
// iOS
let cancel = cache.onEntryRevalidated { cacheKey, sizeBytes in
    // re-read the file to get the fresh data
}
```

```kotlin
// Android
val listenerId = cache.onEntryRevalidated { cacheKey, sizeBytes ->
    // re-read the file to get the fresh data
}
cache.removeEventListener(listenerId)
```

<!-- docs:/platforms -->

<!-- docs:platforms ios android -->

### SWR with third-party image libraries

Kingfisher, Glide, and Coil all work with `getFlow()` / `getStream()` for reactive SWR updates. The image library handles decoding, memory caching, and transitions while MediaCache handles disk, network, TTL, and background revalidation. See the [Third-Party Image Library Integration](#third-party-image-library-integration) section for full adapter setup + SWR examples.

```kotlin
// Glide + SWR (Android) - stale image instantly, fresh after revalidation
lifecycleScope.launch {
    cache.getFlow(url, strategy = CacheStrategy.StaleWhileRevalidate).collect { result ->
        Glide.with(this@Activity)
            .load(File(result.src))
            .diskCacheStrategy(DiskCacheStrategy.NONE)
            .transition(DrawableTransitionOptions.withCrossFade())
            .into(imageView)
    }
}
```

```swift
// Kingfisher + SWR + mmap (iOS) - stale image instantly, fresh after revalidation
Task {
    for try await result in cache.getStream(url, strategy: .staleWhileRevalidate) {
        let provider = MediaCacheImageProvider(url: url, cache: cache)
        imageView.kf.setImage(with: provider, options: [
            .cacheMemoryOnly, .transition(.fade(0.2))
        ])
    }
}
```

<!-- docs:/platforms -->

---

## Prefetching

Prefetching means **warming the cache before the bytes are needed** - so the
first `get()`, image render, or video frame is an instant cache hit instead of a
network round-trip. MediaCache has **two distinct prefetch surfaces**; pick by
*what* you're warming:

| You want to warm… | Use | Section |
|---|---|---|
| **Whole files, in a batch** (app shell, image lists, API payloads, offline seeding) | `cache.prefetch(...)` | this section |
| **The head of one streaming video** (feed autoplay, tap-to-play) | `prefetchStream(...)` / `stream({ prefetchBytes })` | [Video Prefetch Strategies](#video-prefetch-strategies) |

Both are **low-priority, fire-and-forget, and idempotent** - they never block a
foreground `get()`, never reject on a single bad URL, and skip anything already
fresh in the cache.

### `cache.prefetch(...)`: batch file warm

`prefetch` warms **N whole files** through the same strategy-aware, deduplicated,
retry-backed path as `get()`, but at [`DownloadPriority.low`](#per-request-options)
by default. It returns once the batch is *dispatched* (`void` / resolved
`Promise`); individual URL failures are swallowed. Re-prefetching a fresh entry
is a **no-op**.

There are **three call forms**, and the per-item list is canonical:

1. **`prefetch(url, options?)`** - a single URL. `options` are *that URL's* own
   options (a per-URL `cacheKey` is allowed here).
2. **`prefetch(urls[], sharedOptions?)`** - many URLs that share one option set.
3. **`prefetch(items[], sharedOptions?)`** - a list of `{ url, options }` where
   each item carries its **own** options (the only form that can set a distinct
   `cacheKey` per URL).

**Option merging** (forms 2 & 3): `cache config → sharedOptions → per-item
options`, exactly like `get()`'s precedence plus one shared batch layer. Per-item
fields **win** over shared; `tags` are **unioned** (deduplicated), not replaced;
`priority` defaults to `low` if unset. A `cacheKey` on `sharedOptions` is
**ignored with a warning** - it would collide every URL onto one key; set it
per-item instead.

<!-- docs:tabs fences -->

```typescript
// Web / JS - three call forms
await cache.prefetch("https://cdn.example.com/a.jpg");                  // single URL
await cache.prefetch(["/app.js", "/style.css"], { tags: ["shell"] });  // shared-batch
await cache.prefetch(                                                    // per-item batch
  [
    { url: "/v1.bin", options: { cacheKey: "v1", ttl: 3_600_000 } },
    { url: "/v2.bin", options: { tags: ["large"] } },
  ],
  { tags: ["boot"] },  // shared: unioned into every item's tags
);
```

```typescript
// React Native - identical surface; runs on the JS core (web) or the native
// bridge (device), fire-and-forget either way.
await cache.prefetch(["https://cdn/a.jpg", "https://cdn/b.jpg"], { tags: ["feed"] });
await cache.prefetch([{ url: "https://cdn/v1.bin", options: { cacheKey: "v1" } }]);
```

```dart
// Flutter - items[] is canonical; prefetchUrl / prefetchUrls are the sugar.
await cache.prefetchUrls(['/a.bin', '/b.bin'], options: GetOptions(tags: ['shell']));
await cache.prefetch([
  PrefetchItem('/v1.bin', options: GetOptions(cacheKey: 'v1')),
  PrefetchItem('/v2.bin'),
], shared: GetOptions(tags: ['boot']));
```

```swift
// iOS / Swift - sync, fire-and-forget (warms on the download queue).
cache.prefetch(["https://cdn/a.jpg", "https://cdn/b.jpg"], options: GetOptions(tags: ["feed"]))
cache.prefetch([
    PrefetchItem("https://cdn/v1.bin", options: GetOptions(cacheKey: "v1")),
    PrefetchItem("https://cdn/v2.bin"),
], shared: GetOptions(tags: ["boot"]))
```

```kotlin
// Android / Kotlin - item wins over shared, tags union; enqueues at low priority.
cache.prefetch(listOf("https://cdn/a.jpg", "https://cdn/b.jpg"), GetOptions(tags = listOf("feed")))
cache.prefetch(listOf(
    PrefetchItem("https://cdn/v1.bin", GetOptions(cacheKey = "v1")),
    PrefetchItem("https://cdn/v2.bin"),
), shared = GetOptions(tags = listOf("boot")))
```

```typescript
// Ionic / Capacitor - through the cache instance.
await cache.prefetch(
  [{ url: "/v1.bin", options: { cacheKey: "v1" } }, { url: "/v2.bin" }],
  { tags: ["boot"] },
);
```

<!-- docs:/tabs -->

> **Concurrency.** Prefetched downloads share the cache's normal priority queue,
> so a large batch won't starve foreground `get()`s - low-priority work yields to
> `normal`/`high` requests and fills in behind them.

### Video head-warming

Whole-file `prefetch` is the wrong tool for a large streaming video - you rarely
want the entire file, just enough of the **head** for playback to start
instantly. That is a streaming concern with its own verb, `prefetchStream(...)`
(and the `prefetchBytes` / `prefetchSeconds` session options), covered in
[Video Prefetch Strategies](#video-prefetch-strategies). It registers a
first-class cache entry, warms only the head, and releases the session - so a
later player for the same key resumes from cache instantly.

---

## Pluggable Storage & Index

Every cache has **two persistence surfaces, and both are pluggable - independently**:

| Surface | Holds | Config key | Default |
| --- | --- | --- | --- |
| **Data store** (`StorageAdapter`) | the binary blobs / byte ranges | `storage` | Cache API on web (in-memory where unavailable); filesystem via the C++ core on native |
| **Index store** (`IndexAdapter`) | the metadata index - keys, sizes, timestamps, tags, TTL, range coverage, the packed video chunk table | `indexStorage` | your data `storage`, wrapped as a blob-tier index |

Built-in adapters cover every browser storage technology (Cache API, IndexedDB, OPFS, in-memory) plus Node/Electron filesystems; on native the C++ core's storage and index backends are host-swappable by type name (an SQLite example backend ships in-tree). And both interfaces are user-implementable - a custom `StorageAdapter` needs only a handful of read/write/delete methods, and a custom `IndexAdapter` needs only the mandatory tier-0 methods to work everywhere, with higher capability tiers opt-in for granular fast paths.

```ts
import { MediaCache } from "media-cache";
import { OPFSStorageAdapter, CacheApiIndexAdapter } from "media-cache/web";

const cache = MediaCache.create({
  storage: new OPFSStorageAdapter({ directoryName: "media-data" }),     // data plane
  indexStorage: new CacheApiIndexAdapter({ cacheName: "media-index" }), // metadata
});
```

### Web storage adapters: comparison

| Adapter | Import | Durable | Video / large media | Service Worker serving | Browser support | Best for |
| --- | --- | --- | --- | --- | --- | --- |
| `CacheApiStorageAdapter` *(default)* | `media-cache/web` | Yes | Good - HTTP-native `Response` storage, range responses out of the box | **Zero-copy** - the SW fetch handler reads the *same bucket* via `caches.match()` with the shared `cacheKeyToUrl` (no duplication) | Universal (browsers + service workers; secure contexts only) | All-round default: images, API responses, moderate media - and zero-copy serving with the [Service Worker](#service-worker) |
| `IndexedDBStorageAdapter` | `media-cache/web` | Yes | OK - transaction + structured-clone overhead on big blobs | Via the generic `storage` option or `RangeStore` serve-and-fill | Universal, including non-secure contexts | Where the Cache API is unavailable |
| `OPFSStorageAdapter` | `media-cache/web` | Yes | **Best** - near-direct disk I/O, bypasses IDB transaction overhead | Via `RangeStore` serve-and-fill (`rangeStorage.adapter`) | Chrome 102+, Firefox 111+, Safari 15.2+ | Large media, MSE streaming, predictable quotas |
| `MemoryStorageAdapter` | `media-cache` | No - volatile | Fine (RAM-bound) | - | Universal | Tests, ephemeral caches, SSR |
| `FilesystemStorageAdapter` | `media-cache/node` | Yes | **Best** - plain files on disk | n/a (no SW in Node) | Node.js / Electron main process | Electron main, Node servers, CLI tools |

**Which to pick:** `CacheApiStorageAdapter` is the default - it's durable, supports HTTP range responses out of the box, and the optional Service Worker serves it zero-copy. With no `storage` passed, the JS core uses it, falling back to `MemoryStorageAdapter` where the Cache API is unavailable (non-secure contexts). For large video libraries or predictable quota behavior use `OPFSStorageAdapter`. `IndexedDBStorageAdapter` works everywhere, including non-secure contexts, and `MemoryStorageAdapter` (root export) covers tests and in-memory scenarios. On-disk/key layout is configurable per adapter (`mirror` / `flat` / `hashed`) - see [Storage Layout & Filenaming](#storage-layout--filenaming).

### JS index adapters: comparison

The index is always held in memory as a `Map` (O(1) hot-path lookups); the adapter governs **persistence** - how cheaply changes write back and how the index re-hydrates on cold start. Adapters declare **capability tiers** (0 = whole-blob KV, 1 = per-entry records, 2 = per-chunk rows, 3 = query pushdown) and the core picks the persistence strategy automatically:

| Adapter | Import | Tiers | Notes |
| --- | --- | --- | --- |
| _(none - default)_ | - | 0 · 1 · 2 | Your data adapter's companion index, via `createIndexAdapter()`. Every built-in adapter provides one, so the default is granular. |
| `IndexedDBIndexAdapter` | `media-cache/web` | 0 · 1 · 2 | One IDB record per entry (indexed on `lastAccessedAt`) + a `[parentCacheKey, chunkId]` chunks store. |
| `OPFSIndexAdapter` | `media-cache/web` | 0 · 1 · 2 | One file per record under an OPFS directory; same `StorageLayout` options as data. |
| `CacheApiIndexAdapter` | `media-cache/web` | 0 · 1 · 2 | One `Response` per record/chunk in a dedicated Cache API bucket - granular writes without IDB. |
| `FilesystemIndexAdapter` | `media-cache/node` | 0 · 1 · 2 | One file per record in a sibling `<directory>-index` tree; written temp-then-rename so a crash cannot leave an unparseable record. |
| `GranularMemoryIndexAdapter` | `media-cache` | 0 · 1 · 2 | Non-persistent, but avoids re-serialising the whole index per flush. What `MemoryStorageAdapter` hands back. |
| `MemoryIndexAdapter` | `media-cache` | 0 | Non-persistent, blob-tier. Use when you specifically want to exercise the blob path. |
| `StorageBackedIndexAdapter` | `media-cache` | 0 | Wraps any binary `StorageAdapter` as a blob-tier index - the fallback for a custom adapter with no companion. |

Why tiers matter: a 1000-segment video that would rewrite the whole index on every segment at the blob tier writes **one record** (tier 1) or **one chunk row** (tier 2) per segment instead. Full detail - tier semantics, persistence cadence (`indexPersistence`), cross-realm coherence, query pushdown, and the custom-adapter tutorial - lives in [The Metadata Index](#the-metadata-index-adapters-capability-tiers--persistence).

### Native (C++ core) backends

On iOS / Android / desktop both surfaces live in the C++ core and are **swappable by registered type name** - including the defaults, which are registered as `"filesystem"` like anything else and so need no configuration but are still selectable, introspectable, and replaceable by a factory of your own under the same name. An example **SQLite** backend (single-file storage + tier-3 queryable index) compiles into your app from `tester-plugins/`, and user-authored C++ `IStorageAdapter` / `IIndexAdapter` implementations register the same way. See [Native pluggable backends (C++)](#native-pluggable-backends-c-swappable-storage--index).

### Custom adapters

- **`StorageAdapter`** (data plane): implement `read` / `write` / `delete` / `exists` (+ optional range reads) - back it with a remote API, an encrypted store, anything. The [Electron main-process example](#electron) is just the filesystem adapter.
- **`IndexAdapter`** (metadata): implement the tier-0 blob methods and you're done - declare `granularEntries` / `granularChunks` / `query` capabilities only if your backend can honor them, and the core unlocks the corresponding fast paths. Tutorial: [Writing a custom index adapter](#writing-a-custom-index-adapter).
- Either may throw when its backend fails; see [When an adapter, policy or plugin throws](#when-an-adapter-policy-or-plugin-throws) for what the cache does with it.
- On Flutter desktop, either can be a Dart class passed to `CacheConfig` as an instance: see [Extensions in Dart](#extensions-in-dart).

<!-- docs:platforms ionic -->

### Capacitor pluggable web storage

On the native engine (`NativeMediaCache`), storage is handled by the C++ core's filesystem layer. On the JS engine (`JsMediaCache` - the browser, or the WebView if you choose it on a device), storage is pluggable - you pass a `StorageAdapter` as `storage`. If omitted, the Cache API is used, or IndexedDB where the Cache API is unavailable (non-secure contexts).

```typescript
import { MediaCache, NativeMediaCache, JsMediaCache } from 'media-cache-capacitor';
import { OPFSStorageAdapter } from 'media-cache/web';

const shared = { name: 'mediacache', maxSizeBytes: 500 * 1024 * 1024 };

const cache = await MediaCache.create({
  ios: () => NativeMediaCache.create(shared),
  android: () => NativeMediaCache.create(shared),
  web: () =>
    JsMediaCache.create({
      ...shared,
      // Use OPFS instead of the default Cache API
      storage: new OPFSStorageAdapter({ directoryName: 'mediacache' }),
    }),
});
```

All built-in web adapters (Cache API, IndexedDB, OPFS, in-memory) work here, and you can implement the `StorageAdapter` interface for a custom backend - see the full comparison in [Pluggable Storage & Index](#pluggable-storage--index).

<!-- docs:/platforms -->

---

## TTL & Cache Headers

**Your explicit settings always win. Server headers are a fallback, never a co-pilot.**

A TTL is a number of **seconds**, and it has exactly three states - the same
three on every platform, for the cache-wide `ttl` and the per-request
`ttl` alike:

| Value | Meaning |
|-------|---------|
| **Absent** (`undefined` / `null` / `nil`) | Not specified. Fall through to the next tier: the cache-level `ttl`, then `Cache-Control` / `Expires`, then no expiry at all. |
| **`0`** | Expire immediately. The entry is written and still readable, but starts out stale, so every read revalidates. |
| **`> 0`** | An explicit lifetime. Server headers are not consulted at all. |

```ts
// Absent - the server decides. Omitting the field, `undefined` and `null` are
// the same thing; this is the default.
const serverDriven = MediaCache.create({ storage });
await serverDriven.get(url);                    // Cache-Control / Expires apply
await serverDriven.get(url, { ttl: null });     // still server-driven

// Positive - an explicit lifetime, whatever the server says.
const oneHour = MediaCache.create({ storage, ttl: 3600 });
await oneHour.get(url);                         // fresh for an hour
await oneHour.get(url, { ttl: 60 });            // …but 60s for this one request

// Zero - always revalidate, and still serve the cached bytes instantly while
// that happens. Stored, readable, just never fresh.
const alwaysRevalidate = MediaCache.create({
  storage,
  ttl: 0,
  strategy: "stale-while-revalidate",
});
```

Three things this contract does **not** mean, each of which has bitten someone:

- **`0` is not "don't cache".** The bytes are still written, and with
  `stale-while-revalidate` or `stale-if-error` they are still served. It is a
  freshness window of zero, not an opt-out. To skip storage entirely, use the
  `network-only` strategy.
- **Absent is not "cache forever".** It means "I am not the one deciding" -
  the server usually is. Caching forever is what you get when nobody decides:
  no TTL, no headers. `ignoreServerHeaders: true` makes that explicit.
- **A negative TTL is not "already expired".** Negatives are not part of the
  contract, and are read as absent everywhere. They arrive from arithmetic on a
  skewed clock, or from a native binding's `-1`, and both mean "don't know".

An expired entry is not a deleted one. Expiry decides whether a read is served
from cache or revalidated first; removal is [eviction](#eviction--expiry)'s job,
and [stale-while-revalidate](#reactive-stale-while-revalidate) /
[stale-if-error](#offline-mobile-apps) can keep serving an expired entry
indefinitely.

### Where a TTL comes from

When the library needs to decide a TTL, it checks in this order and stops at the first match:

1. **Per-request `ttl`** - if set, use it (headers ignored)
2. **Config `ttl`** - if set, use it (headers ignored)
3. **`ignoreServerHeaders: true`** - cache indefinitely
4. **Server headers** - `Cache-Control` (`immutable`, `no-cache`, `must-revalidate`, `max-age`) then `Expires`
5. **No TTL, no headers** - cache indefinitely (eviction by size/policy)

"Set" here means absent-or-not, so a `ttl` of `0` short-circuits the cascade
exactly as `3600` would. Server headers only matter when you have not set a TTL
at either tier; if you have, they are never consulted.

The same cascade applies to everything that writes an entry, not just `get()`:
`put()` and `putFromPath()` inherit the cache-level `ttl` (they have no response headers
to fall back on, so the cascade ends at step 2), and a streaming or HLS/DASH
parent entry takes its TTL from the same two tiers.

Three modes fall out of the cascade, and it is worth naming them:

| Mode | How to enable | What happens |
|------|---------------|--------------|
| **Explicit** | Set `ttl` on the cache or per request | You control freshness. Server headers are completely ignored. |
| **Server-Driven** *(default)* | Leave TTL absent | `Cache-Control` / `Expires` headers drive freshness. |
| **Cache-Everything** | Set `ignoreServerHeaders: true` | Content cached indefinitely. Only evicted by size/policy. |

### Header behavior (server-driven mode)

When no explicit TTL is set, each response's `Cache-Control` / `Expires` headers are interpreted as follows:

| Header | Behaviour |
|--------|-----------|
| `max-age=N` | TTL = N seconds |
| `immutable` | Never expires (no TTL) |
| `no-cache` | Cached but marked **stale** - revalidated before every use |
| `must-revalidate` | Same as `no-cache` |
| `no-store` | **Ignored** - cached like any other response (any co-present `max-age` applies). Use the `network-only` strategy to opt out of storage |
| `Expires: <date>` | TTL = seconds until that date (fallback when no `Cache-Control`) |
| No headers | Cached indefinitely (until evicted by size/policy) |

### `no-cache` / `must-revalidate` in detail

These directives tell MediaCache: "you may cache this, but always check with the server before serving it." In practice:

1. The response **is** stored in the cache.
2. The metadata entry is flagged `stale = true`.
3. On the next `cache-first` or `stale-while-revalidate` access, the stale flag forces a network revalidation before serving - effectively behaving like `network-first` for that entry.
4. If `max-age` is also present (e.g. `no-cache, max-age=60`), the TTL is still recorded but the stale flag takes precedence.

### `no-store` in detail

`no-store` is **intentionally ignored**. Fetching a resource through MediaCache is treated as intent to cache, so a `no-store` response is stored like any other:

1. The data is fetched, returned to the caller, **and** written to storage.
2. Any co-present `max-age` still applies as the TTL (e.g. `no-store, max-age=60` → TTL 60). `immutable` still wins if present.

To fetch **without** persisting, choose the `network-only` strategy - that is the explicit, predictable way to opt out of storage. This keeps read/write behaviour driven entirely by the chosen strategy rather than by origin headers.

A `network-only` body is never written. On the JS core the result reads the response body directly. On the native bindings the body is held in memory, and `data()` / `text()` / `json()` return it:

- **Android (Kotlin):** `src` is a private `content://` URI served from memory, so Glide, Coil and `ImageView.setImageURI` load it. It opens while the `CachedMedia` (or the `Handle` holding it) is still referenced. Call `media.release()` or `handle.release()` to free it sooner.
- **Capacitor:** `src` is a `blob:` URL in the webview. `cache.release(cacheKey)` revokes it, as on the JS engine.
- **React Native:** `src` is a `blob:` URL on iOS and the `content://` URI on Android, so `<Image source={{ uri: src }} />` loads it. Native holds the body until JS garbage-collects the result (with JSI installed, as on Hermes), until `handle.release()` frees that handle's body, or until `cache.release(cacheKey)` frees every body for the key. The same two calls work unchanged on the web engine, where they revoke `blob:` srcs and do nothing under a Service Worker. Keep the result object, not just its `src`, while an image shows it. `useCachedMedia` does that for you: it holds the result while a component shows the key, and its `refresh()` goes back to the network.
- **iOS (Swift) and Flutter:** no URL can point at app memory there, so `src` is empty. Reading it logs `storage.src_unavailable` once per cache. On Flutter, use `Image.memory(await media.data())`.

Because the body is held in memory, it is capped by `maxInMemoryBodyBytes` (default 100 MB), set on the cache config and overridable per request in `GetOptions`. A larger body fails with `BODY_TOO_LARGE`, checked against `Content-Length` and again as the bytes arrive, so an oversized body is never read in full. On the JS core the `get()` itself succeeds, since `src` is the origin URL; reading the body (`data()`, `text()`, `json()`, `objectUrl()`) is what rejects, with a `BodyTooLargeError`. For large files use `network-first`, which writes to disk, or `stream()` for video. A byte-range `network-only` get fetches only that window, and a seconds-window one (`rangeSeconds`) fetches only the head and moov it needs to find the window, into memory too.

A progressive video streamed under `network-only` is held in memory too, never written. The session keeps a window around the playback position and drops what lies furthest behind it; seeking back fetches those bytes again. The cache gets no entry for the video, and a cached copy of it is neither read nor changed. `prefetchStream` does nothing under `network-only`, since there is nothing it may keep.

- **Native engines** (the players on iOS, Android, Flutter and React Native): at most `maxInMemoryBodyBytes` per video. The streamed bytes are read through the session (`StreamingSession.read`, `mc_session_read_blocking`). A by-key read (`readBlocking`, `readRange`, `data()`) of the same key keeps returning the cached copy, and so does a cache-first session of that key playing at the same time.
- **JS core** (web, and the JS engine in React Native and Capacitor): at most `maxInMemoryBodyBytes` per video too. The MSE feed fetches at most half of that ahead and always downloads progressively, whatever `downloadMode` says. Under a Service Worker, `handle.src` carries a `__mcno` tag, and the worker passes those requests straight to the network instead of serving or filling the cache.

### `pin` vs TTL

`pinned: true` prevents an entry from being evicted by size/policy pressure, but it is **orthogonal to TTL**. A pinned entry can still expire (become stale) based on its TTL - it simply won't be removed to make room for other content. See [Pinned Entries](#pinned-entries).

### Common pitfalls

- **"My app never caches!"** - The server sends `Cache-Control: no-cache` (or `max-age=0`) and you have no explicit TTL, so entries are marked stale and revalidated on every access. (`no-store` is ignored and does **not** prevent caching.) Fix: set an explicit cache-level or per-request `ttl`, or enable `ignoreServerHeaders: true`.
- **"My app caches forever and shows stale content!"** - The server sends long `max-age` values or `immutable` and you have no explicit TTL. Fix: set your own (shorter) cache-level `ttl`; your explicit TTL always overrides headers.
- **"I set `ignoreServerHeaders` but it still fetches from the network!"** - `ignoreServerHeaders` only affects **TTL resolution**; it doesn't change the **fetching strategy**. To avoid network fetches entirely, use `strategy: 'cache-only'`.
- **"I set `ttl: 0` to disable caching, and it cached anyway."** - `0` is a freshness window of zero, not an opt-out: the entry is written and every read revalidates. Use `strategy: 'network-only'` to skip storage.
- **"I passed `ttl: null` to clear an inherited TTL, and it kept the old one."** - Absent means "not specifying", so it inherits rather than clears. Pass `0` for "expire immediately", or a positive number for a new lifetime.

### SDK mapping

| Concept | JS / TS | Dart / Flutter | Kotlin | Swift | C / C++ |
|---------|---------|----------------|--------|-------|---------|
| Not specified | `undefined` / `null` | `null` | `null` | `nil` | `-1` (`MC_TTL_UNSET` / `kTtlUnset`) |
| Expire immediately | `0` | `0` | `0L` | `0` | `0` |
| Explicit lifetime | `number` (seconds) | `int` (seconds) | `Long` (seconds) | `Int64` (seconds) | `int64_t` (seconds) |

The C++ engine and its C ABI use the `-1` sentinel because plain `int64_t` has
no natural absent state. Every public binding (Swift / Kotlin / Dart / JS)
exposes the language-idiomatic absent value; the `nil/null → -1` translation
happens at the C-API boundary and is never seen by users. Any other negative is
also read as absent, so a `-2` from your own arithmetic inherits the default
rather than backdating the entry.

> **Writing against the C ABI directly?** TTL is the one place where a
> zero-filled config is not the neutral choice - `{0}` asks for "expire
> immediately" on every TTL field. Start from `mc_config_init`,
> `mc_get_options_init` and `mc_video_member_config_init`, which zero the struct
> and then set the TTLs to `MC_TTL_UNSET`.

---

## Handle: `cache.get(...)` cross-platform surface

`cache.get(...)` returns a **Handle**: an awaitable + observable object that
exposes per-item events (`on` / `once` / `onChange`), live state (`status` /
`loading` / `error` / `entry` / `src`), throttling, and lifecycle control
(`cancel` / `setPriority`). Every binding except Flutter returns the Handle
directly from `cache.get(...)` (see the divergence table below).

### Why a Handle and not just a Promise / Future?

Awaiting alone gets you the resolved entry, but loses access to:

- **Per-item progress events** - `handle.on("downloadProgress", cb)` fires
  only for *this* request, no key-comparison runs in your code, no
  cache-level fan-out cost.
- **Throttling** - pass `{ everyMs: 100, deltaPercent: 5 }` to gate progress
  updates. Terminal events (`downloadCompleted` / `downloadFailed` /
  `downloadCancelled`) bypass throttling so you never miss the final signal.
- **Live state** - `handle.status` / `handle.loading` / `handle.error` /
  `handle.entry` / `handle.src`, all queryable synchronously from the
  moment the handle is created.
- **Cancellation + reprioritisation** - `handle.cancel()` tears down the
  in-flight download (and emits `downloadCancelled`); `handle.setPriority(...)`
  reorders the download queue.

`await handle` (or `handle.value` / `handle.await()` / `handle.asFuture`,
depending on the language) resolves to `CachedMedia`, so a simple one-shot
read needs nothing beyond `await`.

> **Throttling per-item events?** See
> [Throttling events](#throttling-events) in the Event System section for the
> defaults and the `SubscribeOptions` gates.

### Fetching several things at once

The work starts when the handle is **created**, not when you await it.
`cache.get(...)` dispatches the fetch to a background worker - a detached
`Task` on iOS, a per-handle coroutine on `Dispatchers.IO` on Android, the
download queue on web - and returns to your thread before any I/O happens. So
three `get()` calls put three downloads in flight, and awaiting them one after
another collects results that were already being fetched in parallel. Nothing
special is required to fan out; the loop is the fan-out.

<!-- docs:tabs fences -->

```typescript
// Web / JS - three downloads in flight, then collect
const media = await Promise.all(urls.map((url) => cache.get(url)))
```

```typescript
// React Native - same shape on the JS backend and over the native bridge
const media = await Promise.all(urls.map((url) => cache.get(url)))
```

```dart
// Flutter - get() returns a Future, so issue them all before awaiting
final media = await Future.wait(urls.map((url) => cache.get(url)));
```

```swift
// iOS / Swift - every handle is downloading by the time the map returns
let handles = urls.map { cache.get($0) }
for handle in handles {
    print(try await handle.value?.src)   // sequential awaits, parallel downloads
}
```

```kotlin
// Android / Kotlin - one coroutine per handle, all dispatched on Dispatchers.IO
val handles = urls.map { cache.get(it) }
val media = handles.map { it.await() }

// The one way to serialise by accident: getBlocking() runs the fetch on the
// calling thread, so a loop over it waits for each file before starting the next.
```

```typescript
// Ionic / Capacitor - every get() is a Handle, all in flight at once
const media = await Promise.all(
  urls.map((url) => cache.get(url)),
)
```

<!-- docs:/tabs -->

How wide the fan-out actually goes is the engine's decision, not the
binding's: `maxConcurrentDownloads` defaults to unlimited and is clamped
internally to 64 workers, so a 200-image batch queues rather than opening 200
sockets. Set a positive integer to impose a strict cap (see
[Configuration](#configuration)). Requests that resolve to the same cache key
are **deduplicated** - the second caller joins the first download instead of
starting its own - so overlapping `get()`s for one URL cost one fetch. When
you don't need the results at all, [`prefetch()`](#prefetching) is the
fire-and-forget form of the same fan-out at low priority.

Because callers share downloads, there are two ways to cancel.
`handle.cancel()` withdraws one caller: its handle reports `cancelled` at once,
and the download stops only when nobody else is waiting on it.
`cache.cancelDownload(cacheKey)` stops the download itself: the transfer is aborted,
its partial bytes are discarded, and every caller sharing it gets a cancelled
result. `cache.cancelAllDownloads()` does that for everything running or
queued. All three exist on every binding, including the JS core and both React
Native engines, and both Capacitor engines.

### Cross-platform shape

| Binding | `cache.get(url)` returns | Awaitable via | Per-item events | Cancel / SetPriority |
|---|---|---|---|---|
| JS core (`media-cache`) | `Handle` (extends `Promise<CachedMedia>`) | `await handle` | `handle.on(...)` / `handle.once(...)` | `handle.cancel()` / `handle.setPriority(...)` |
| React Native | `Handle` (PromiseLike) | `await handle` | `handle.on(...)` / `handle.once(...)` | same |
| Capacitor / Ionic | `Handle` (PromiseLike) | `await handle` | `handle.on(...)` / `handle.once(...)` | same |
| Swift (`MediaCacheKit`) | `Handle` (class) | `try await handle.value` | `handle.on(.downloadProgress, ...)` | same |
| Kotlin (`media-cache-android`) | `Handle` (class) | `handle.await()` | `handle.on(EventType.DOWNLOAD_PROGRESS, ...)` | same |
| **Flutter** | `Future<CachedMedia?>` | `await cache.get(url)` | use `cache.getLive(url)`, which returns the same `Handle` | `cache.getLive(url).cancel()` |

<!-- docs:platforms flutter -->

#### Flutter is the deliberate exception

Dart's `await` is not extensible - an arbitrary `Handle` class
can't await directly to a `CachedMedia`. So that `await cache.get(url)`
keeps its natural Dart shape (instead of forcing
`(await cache.get(url).asFuture)` everywhere), the Flutter binding keeps
`cache.get` returning `Future<CachedMedia?>` and exposes the live
observable via:

```dart
// Cancellable, observable, with per-item events:
final handle = cache.getLive('https://cdn.example.com/photo.jpg');
final off = handle.on(EventType.downloadProgress, (e) {
  print('${e.percent}% - ${e.bytesReceived}/${e.totalBytes} bytes');
}, options: const SubscribeOptions(everyMs: 100));
final entry = await handle.asFuture;
off();
```

`cache.getHandle(...)` is an alias for `cache.getLive(...)`. On every
other platform, `cache.get(...)` already gives you the Handle directly -
so there is no `getLive` outside Flutter.

<!-- docs:/platforms -->

### Handle event payload: `bytesReceived` / `totalBytes`

`downloadProgress` events carry both `percent` *and* the raw byte
counters so the throttler's `deltaBytes` gate works when the server
omits `Content-Length`. Same field names on every binding's
`CacheEvent` shape.

```typescript
const handle = cache.get("https://cdn.example.com/photo.jpg");

// Emit at most every 100 ms, OR on every 5% jump, OR every 256 KB:
const off = handle.on(
  "downloadProgress",
  (e) => console.log(`${e.percent}% - ${e.bytesReceived}/${e.totalBytes}`),
  { everyMs: 100, deltaPercent: 5, deltaBytes: 256 * 1024 }
);

const entry = await handle;        // Handle is thenable
console.log(entry.src);
off();
```

> **Capacitor web parity.** On the web backend, `cancelDownload` and
> `cancelAllDownloads` call the JS core's own `cancelDownload(cacheKey)` /
> `cancelAllDownloads()`, and `setPriority` reaches the in-flight handle's
> `.setPriority(...)`, so behaviour matches iOS / Android: a cache-level
> cancel stops the download for every caller sharing it, and each of their
> handles reports `cancelled`.

---

### Architecture at a glance

`cache.get()` is the lowest-level, universal fetch primitive - same call, same
options on every platform; everything else (stores, hooks, components) is
built on top of it. Here is how the pieces relate:

```
                              ┌──────────────────────────────┐
                              │   MetadataStore (C++ / JS)   │  source of truth
                              │   Map<cacheKey, CacheEntry>  │  for what's cached
                              └──────────────────────────────┘
                                            │
              ┌─────────────────────────────┼─────────────────────────────┐
              │                             │                             │
     cache.get(url, opts)          cache.listAll() / on(...)        cache.getEntrySync(cacheKey)
              │                             │                             │
              ▼                             ▼                             ▼
       ┌─────────────┐             ┌──────────────────┐           ┌────────────────┐
       │   Handle    │             │   CacheStore     │  optional │  framework     │
       │ per-request │  observes   │   (JS only)      │ ────────► │  bindings      │
       │ live state  │ ◄────────── │   reactive       │           │ (Redux, …)     │
       └─────────────┘             │   projection     │           └────────────────┘
                                   └──────────────────┘
                                            │
                                  store.resolve(url, opts)
                                  (thin wrapper around cache.get)
```

- **`cache.get()`** is the universal fetch entry-point. The Handle it returns carries the live `src` / `status` / `loading` / `error` / `entry` for that one request.
- **`CacheStore`** is an optional, JS-only reactive *projection* of the underlying index, intended for snapshot-style consumers (Redux, Zustand, MobX, `useSyncExternalStore`). Native platforms have a metadata index too but expose it through `cache.listAll()` / `cache.on(...)` / `cache.getEntry(...)` - there is no `CacheStore` equivalent on Swift / Kotlin / Flutter.
- **`store.resolve()`** is a thin convenience over `cache.get()`. It calls `cache.get()`, returns the same handle, and lets the store observe events to keep its keyed `entries[cacheKey].src` populated. Use it from framework bindings; reach for `cache.get()` directly anywhere else.

### Where each piece of state lives

| State | Lives on | Why |
|---|---|---|
| Durable metadata (`url`, `cacheKey`, `etag`, `size`, `complete`, …) | `CacheEntry` (in `MetadataStore`, mirrored to `StoreEntry`) | The on-disk facts about a cached resource. |
| Local file path | `Handle.src` (per-request) and `StoreEntry.src` (snapshot, JS only) | Same value, two reach paths - Handle is per-fetch, StoreEntry is keyed and survives renders. |
| Loading / status / progress / cancel | `Handle` (`status`, `loading`, `on("downloadProgress")`, `cancel()`) | Transient and per-request - does not belong in a keyed snapshot. |
| Last error for a key | `StoreEntry.error` (JS only) | Persists across renders so consumers can surface a sticky error banner. |
| In-flight progress for a key | `CacheSnapshot.downloads[cacheKey]` (JS only) | Aggregated from `downloadStarted` / `downloadProgress` events. |

`StoreEntry` is therefore `CacheEntry` decorated with two store-only fields: `src` and `error`. Live transient state (`loading`, `status`, `percent`, …) is **not** mirrored onto the entry - read it off the Handle, or off `snapshot.downloads[cacheKey]` if all you need is a percent.

---

## Signed URLs & Custom Cache Keys

Assets behind **expiring links** (S3 presigned URLs, CloudFront, GCS) break
naive caches: the URL changes on every mint, so URL-keyed entries never hit.
MediaCache decouples the two concerns - a **stable cache key** identifies the
entry; a `resolveSignedUrl` **resolver** mints the short-lived fetch URL on
demand. What the first argument to `cache.get()` *means* depends on which of
three resolver levels you're at:

| Level | First argument to `get()` | Fetch URL comes from |
|---|---|---|
| **No resolver** | the URL (fetched as-is; doubles as the cache key) | the URL itself |
| **Cache-level resolver** (`resolveSignedUrl` in config) | the **cache key** (any stable identifier) | the resolver |
| **Item-level resolver** (`resolveSignedUrl` in options) | the **cache key** | the per-call resolver - takes precedence over cache-level |

### Without a resolver: custom keys only

No resolver, no indirection: the argument is a URL, it's fetched as-is, and it
doubles as the cache key. A per-request `cacheKey` overrides only the
**storage key** - the URL is still what gets fetched:

```typescript
const handle = cache.get("https://cdn.example.com/avatars/alice.jpg", {
  cacheKey: "user-avatars/alice",   // stored under this key; URL still fetched
});
```

Useful when the same logical asset lives at rotating CDN hosts, or when you
want slash-shaped keys to shape the on-disk tree (see
[Storage Layout & Filenaming](#storage-layout--filenaming)).

### Cache-level resolver

Set `resolveSignedUrl` once in the config and **every** `cache.get()` call
becomes key-addressed: the first argument is the stable cache key, and the
resolver mints the fetch URL.

<!-- docs:tabs fences -->

```typescript
// Web / JS - the resolver is an async function returning { url, expiresAt? }
const cache = MediaCache.create({
  storage,
  resolveSignedUrl: async (cacheKey) => {
    // key === "user-avatars/alice" - ask your backend for a signed URL
    const res = await fetch(`/api/signed-url?key=${encodeURIComponent(cacheKey)}`);
    const { url, expiresAt } = await res.json();
    return { url, expiresAt };
  },
});

await cache.get("user-avatars/alice");
await cache.get("products/hero-banner");

// The options-only, key-addressed form works too:
await cache.get({ cacheKey: "user-avatars/alice" });
```

```typescript
// React Native - the resolver stays in JS; the bridge calls it before fetching
const cache = await MediaCache.create({
  name: "mediacache",
  resolveSignedUrl: async (cacheKey) => {
    const res = await fetch(`https://api.example.com/signed-url?key=${cacheKey}`);
    return res.json();                        // { url, expiresAt? }
  },
});

await cache.get("user-avatars/alice");
```

```dart
// Flutter - SignedUrlResolver is Future<SignedUrlResult> Function(String cacheKey)
final cache = await MediaCache.create(
  CacheConfig(
    basePath: dir.path,
    resolveSignedUrl: (cacheKey) async {
      final res = await http.get(signingUri(cacheKey));
      return SignedUrlResult(url: jsonDecode(res.body)['url'] as String);
    },
  ),
);

await cache.get('user-avatars/alice');
```

```swift
// iOS / Swift - a @Sendable async closure, so awaiting your backend is fine
let cache = MediaCache.create(CacheConfig(
    resolveSignedUrl: { cacheKey in
        let (data, _) = try await URLSession.shared.data(from: signingURL(cacheKey))
        let signed = try JSONDecoder().decode(Signed.self, from: data)
        return SignedUrlResult(url: signed.url)   // expiresAt read from the URL
    }
))

let media = try await cache.get("user-avatars/alice").value
```

```kotlin
// Android / Kotlin - SignedUrlResolver is a SAM interface, and resolves *synchronously*
val cache = MediaCache.create(context, CacheConfig(
    name = "mediacache",
    resolveSignedUrl = SignedUrlResolver { cacheKey ->
        SignedUrlResult(url = api.signBlocking(cacheKey))   // expiresAt read from the URL
    },
))

val media = cache.get("user-avatars/alice").await()
```

```typescript
// Ionic / Capacitor - the resolver stays in JS, bound to the instance it was created with
const cache = await NativeMediaCache.create({
  name: "mediacache",
  resolveSignedUrl: async (cacheKey) => {
    const res = await fetch(`https://api.example.com/signed-url?key=${cacheKey}`);
    return res.json();                      // { url, expiresAt? }
  },
});

await cache.get("user-avatars/alice");
```

<!-- docs:/tabs -->

The callback's *shape* is the only thing that changes: Kotlin's resolver is a
synchronous SAM invoked on the thread driving the fetch, so block in it rather
than launching a coroutine; Swift's is `async throws`; Dart's returns a
`Future`; on React Native and Capacitor the resolver never leaves JavaScript,
and the bridge calls it before crossing into the native cache. From C it is
`mc_config_t.sign_url`, which may answer later from any thread - see
[Signed URLs](#signed-urls) in the C API reference.

With a cache-level resolver active, passing a URL *and* a `cacheKey` in the
same call is contradictory - the resolver owns URL minting, so the passed URL
is dead; the JS core warns about it in development builds.

### Item-level resolver: takes precedence

A per-call `resolveSignedUrl` gives one item its own minting logic. It
**overrides the cache-level resolver** for that call, with the same key
semantics (first argument = cache key):

```typescript
const handle = cache.get("user-avatars/alice", {
  resolveSignedUrl: async (cacheKey) => {
    const { url, expiresAt } = await otherBackend.sign(cacheKey);
    return { url, expiresAt };
  },
});
const media = await handle;
console.log(media.src); // local/cached path
```

Define the resolver once on the cache for the common case; override per item
only when a specific asset signs differently. Every binding takes the same
callback in its per-request options - `GetOptions(resolveSignedUrl:)` in Swift,
`GetOptions(resolveSignedUrl = …)` in Kotlin and Dart - with the shapes shown
in the tabs above.

### How resolution works

1. The first argument is the cache key (path / slug / UUID / …).
2. `resolveSignedUrl(cacheKey)` is called; your backend returns `{ url }`, optionally
   with `expiresAt`.
3. The file is fetched from the signed URL and stored under the stable cache key.
4. Subsequent requests serve from storage **without calling the resolver**.
5. If `expiresAt` lapses or the signed URL answers `403`, the resolver is
   called again automatically and the fetch retried - key and cached bytes
   untouched.

**`expiresAt` is optional - the deadline is read from the URL.** Every major
signer already encodes its expiry in the query string, so a resolver that
returns nothing but a `url` still gets proactive refresh:

| Signer | Read from |
|---|---|
| AWS S3 and S3-compatible | `X-Amz-Date` + `X-Amz-Expires` |
| Google Cloud Storage | `X-Goog-Date` + `X-Goog-Expires` |
| Azure Blob SAS | `se` |
| Cloudflare and other `exp`-style signers | `exp` (Unix seconds) |

An `expiresAt` you return always wins, which is how you cover a signer that
isn't on that list, or a deadline that differs from the one in the URL (a CDN
that will reject the link earlier than the signature says, for instance). URLs
with a known expiry are re-minted 30 seconds before it lands, so a request is
never issued against a link that dies mid-flight.

When neither source gives a deadline the URL is simply reused until the origin
rejects it, and step 5's `403` path re-mints from there. That works, but it
spends one failed request per expiry - with a parsed or supplied `expiresAt`,
it spends none.

The same flow works through `store.resolve()` (which forwards
`resolveSignedUrl` to `cache.get()` unchanged) and through every framework
hook layered on top (`useCachedMedia`, `useCachedEntry`, the Capacitor /
Flutter watchers, etc.).

**Cross-platform parity.** Key semantics, resolver precedence, expiry parsing
and the re-mint-on-403 behavior are identical on every platform - only the
callback's language shape differs, as above.

<!-- docs:platforms web -->

### Signed URLs in the Service Worker (web)

The optional [Service Worker](#service-worker) serves streamed video from its
**own realm**, which adds two hard constraints worth knowing even before you
touch video:

- **Resolver functions can't cross the page↔SW boundary** (functions aren't
  `postMessage`-able), and the synthetic `/__mc-stream` src bound to the
  `<video>` element isn't itself fetchable.
- So the **page resolves first** and *persists* the resolved `url` +
  `expiresAt` + resolver scope into the shared `RangeStore` manifest; the SW
  reuses that URL for every range it fills - **zero resolver calls** while it
  is valid.
- Only when the persisted URL is missing/expired or answers `401`/`403` does
  the SW refresh it, walking a tiered chain (most-specific first): per-key
  static map in the SW script → the owning page's *item-level* resolver via
  `postMessage` round-trip → an SW-side *cache-level* resolver → the page's
  cache-level resolver via round-trip - falling through to the network if
  none can mint.

| Tier | Defined in | Needs a live client | Dynamic keys | Use when |
|---|---|---|---|---|
| Page-persisted URL (reuse) | written by the page | No | Yes | Always - the default fast path; no resolver call while valid |
| 1. `resolveSignedUrlByCacheKey` | SW script | No | No (static keys) | A few known keys whose refresh *logic* differs (different backend) |
| 2. Per-item page resolver | page (`stream({ resolveSignedUrl })`) + bridge | **Yes** | Yes | Item-specific resolvers you don't want to duplicate in the SW |
| 3a. `resolveSignedUrl` | SW script | No | Yes | The common case - one resolver, autonomous refresh, even for background/push fetches |
| 3b. Cache-level page resolver | page (`config.resolveSignedUrl`) + bridge | **Yes** | Yes | You'd rather define the resolver only once, on the page |

**Trade-offs:**

- **SW-side resolvers (1, 3a)** refresh autonomously with **no client** - the
  only option for clientless background/push fetches - but must be
  (re)declared in the SW script.
- **Client round-trip (2, 3b)** lets you define resolvers **only on the
  page**, but needs a **live controlling client** (fine for `<video>`
  playback, impossible for background/push); refreshes are deduped per key
  and time out after 5 s. The latency cost lands only on the rare refresh -
  never per range.
- **Dynamic keys** are served from the page-persisted URL and refreshed by a
  *cache-level* resolver (3a/3b, which receive the key) - **not** the static
  `resolveSignedUrlByCacheKey` map.

This machinery applies to assets registered via `cache.stream()` (which have
a `RangeStore` manifest the SW re-fetches from). Plain `cache.get()` / `put()`
files are downloaded whole by the page and served read-only by the SW - their
signed-URL state lives on the `CacheEntry` and the SW never re-mints it. The
wiring (`createMediaCacheSWHandler({ rangeStorage: { resolveSignedUrl, … } })`
+ `connectSignedUrlBridge(cache)`) and full examples:
[Custom Cache Keys & Signed URLs for Streamed Video](#custom-cache-keys--signed-urls-for-streamed-video).

<!-- docs:/platforms -->

---

## Hook layering: picking the right reactive primitive

<!-- docs:platforms js -->

Every JS framework binding exposes the same five reactive primitives. They
form five layers, from render-ready down to raw - pick the one that matches
the *shape of state you actually care about*, and the binding handles the rest:

| Layer | Returns | Use when… |
|---|---|---|
| **Render-ready** | `{ src, version, loading, status, error, entry, refresh, cancel }` | The 95% case - you want to drop a URL straight into `<img>` / `<Image>` / `<video>` and re-render on cache mutations / SWR revalidation |
| **URL only** | `string \| null` | You only need the resolved URL string and don't care about loading / error UI (e.g. background image, srcset entry) |
| **Raw entry** | `StoreEntry \| null` | Cache-management UIs that need raw row metadata: `size`, `etag`, `expiresAt`, `pinned`, `tags`, `score`, `lastAccessedAt`, etc. |
| **Live download** | `DownloadState \| null` | Live progress for one key (progress bars, ETAs, cancel buttons) without subscribing to the whole snapshot |
| **Whole snapshot** | `CacheSnapshot` | Whole-snapshot consumers: Redux/Zustand/MobX projections, dashboards, debug panels |

Per-framework names (same primitives, framework-idiomatic naming):

| Layer | React / Preact / RN / Vue | Solid | Svelte | Angular |
|---|---|---|---|---|
| Render-ready | `useCachedMedia(url)` | `createCachedMedia(url)` | `createCachedMediaStore(cache, url)` | `service.watchMedia(url)` |
| URL only | `useCachedSrc(url)` | `createCachedSrc(url)` | `cachedSrc` (action) | `service.getLive(url).pipe(map(s => s.src))` |
| Raw entry | `useCachedEntry(store, cacheKey)` | `createCachedEntry(store, () => cacheKey)` | `createCachedEntryStore(store, cacheKey)` | `service.entry(cacheKey)` |
| Live download | `useCacheDownload(store, cacheKey)` | `createCacheDownload(store, () => cacheKey)` | `createCacheDownloadStore(store, cacheKey)` | `service.download(cacheKey)` |
| Whole snapshot | `useCacheState(store)` | `createCacheState(store)` | `createCacheStateStore(store)` | `service.state()` |

> **Video sits outside these layers - and returns a `handle`.** The five
> primitives above project *cache-index state*. Video playback is a separate
> tier because each primitive owns a player / MSE feed, so it returns a
> reactive snapshot for rendering **and** the underlying `handle`
> (`Handle` / `StreamHandle`) for imperative ops and opt-in
> subscriptions:
>
> | Tier | React / Preact / RN / Vue | Solid | Svelte | Angular | Returns |
> |---|---|---|---|---|---|
> | Cached video (download-then-play) | `useCachedVideo(url)` | `createCachedVideo(url)` | `createCachedVideoStore(cache, url)` | `service.getVideo(url)` | `{ src, loading, error, cancel, handle }` (`handle: Handle \| null`) |
> | Streaming video (stream-while-cache) | `useVideoStream(opts)` *(RN: `<StreamingVideo>` component)* | `createVideoStream(url, opts)` | `createVideoStreamStore(cache, url)` | `service.videoStream(url, opts)` | `{ phase, attached, caching, loading, error, videoRef, attachTo, startCaching, stopCaching, destroy, session, handle }` (`handle: StreamHandle \| null`) |
>
> Render with the snapshot fields; reach for `handle` only for actions
> (`handle.play()`, `handle.setPriority(...)`) or opt-in subscriptions
> (`handle.on('cacheProgress', …)`) - see the [`handle.on(...)` vs
> `useCacheDownload(...)`](#handleon-vs-usecachedownload-when-to-use-which)
> note below. The five media primitives deliberately *don't* expose a handle:
> use `refresh()` / `cancel()` for their imperative needs.

A few notes:

- **Render-ready vs URL only**: `useCachedSrc` is just `useCachedMedia(url).src`
  - saves a destructure. Use whichever reads better.
- **Render-ready vs raw entry**: `useCachedMedia` returns a UI-friendly
  `{ src, version, status, ... }` derived from the underlying handle/store
  state. `useCachedEntry` returns the *durable* `StoreEntry` row exactly as
  the cache index holds it - same fields you'd see from `cache.listAll()`.
  `useCachedMedia` is built on top of the same reactive store, so they
  stay in sync.
- **Live download vs render-ready**: `useCacheDownload` is download-state
  only: `{ status: "downloading" | "complete" | "failed" | "cancelled",
  bytesReceived, totalBytes, percent, eta }`. Use it next to a
  `useCachedMedia` to drive a progress overlay without re-rendering on
  cache-only events.
- **Subscribe scope**: render-ready, URL-only, raw-entry, and live-download
  hooks subscribe per-key (`store.subscribeCacheKey(...)`) - events for unrelated
  keys are skipped at the dispatch layer. Whole-snapshot hooks (`useCacheState`)
  subscribe globally because they project the full snapshot. State-manager
  bindings (Redux / Zustand / MobX / Vuex / Pinia) are whole-snapshot
  consumers and use the global subscription path automatically.
- **Naming differences across frameworks** (`use*` / `create*` / `service.*`)
  follow the host framework's conventions:
  - React, Preact, React Native, Vue use `use*` (React Hooks rules / Vue
    Composition API).
  - Solid uses `create*` because primitives are owner-bound, not
    call-order-bound - Solid deliberately doesn't use `use*`.
  - Svelte uses readable stores (`createXStore` factories), or actions for
    DOM-bound primitives (`use:cachedSrc`).
  - Angular uses DI-injected `MediaCacheService` methods returning
    RxJS-compatible `CacheObservable<T>`.

  These are not divergence - they're idiomatic for each ecosystem and
  shouldn't be unified.

<!-- docs:platforms react preact react-native -->

### Class components: HOC wrappers (`with*`)

Class components, and therefore HOCs, are a React idea: this section
applies to the React, Preact and React Native entrypoints only. Vue,
Svelte, Solid and Angular have their own escape hatches from the
composable/store/service APIs and no `with*` wrappers.

Hooks only run inside function components. For React / Preact / React
Native codebases that still ship class components (and don't want to
refactor a leaf component into a function just to consume the cache),
every one of these hooks has a matching higher-order-component
(HOC) wrapper that injects the same value as a prop:

| Hook | HOC | Injected prop |
|---|---|---|
| `useMediaCacheContext()` (web) / `useCacheBackend()` (RN) | `withMediaCache(Comp, opts?)` (web) / `withCacheBackend(Comp, opts?)` (RN) | `cache: MediaCache` (web: the JS engine's class; RN: the interface both engines implement) |
| `useCacheStoreContext()` | `withCacheStore(Comp, opts?)` | `store: CacheStore` |
| `useCacheState(store)` | `withCacheState(Comp, opts?)` | `cacheState: CacheSnapshot` |
| `useCachedMedia(url, opts?)` | `withCachedMedia(url, opts?)(Comp)` | `cachedMedia: UseCachedMediaResult` |
| `useCachedSrc(url, opts?)` | `withCachedSrc(url, opts?)(Comp)` | `cachedSrc: string \| null` |
| `useCachedEntry(store, cacheKey, opts?)` | `withCachedEntry(cacheKey, opts?)(Comp)` | `cachedEntry: StoreEntry \| null` |
| `useCacheDownload(store, cacheKey, opts?)` | `withCacheDownload(cacheKey, opts?)(Comp)` | `cacheDownload: DownloadState \| null` |

#### Currying, and where the URL goes

Per-item HOCs are *curried*: the outer call captures the URL (or
cache key) and its options, the inner call wraps the component.

Two calls rather than one, because the wrapper has to know which URL
to resolve before it can render anything - and that URL is usually
the wrapped component's own prop, which doesn't exist yet at wrap
time. So instead of a value you can hand it a selector, and the
selector runs against the **wrapper's** props on every render:

```tsx
const CachedPhoto = withCachedMedia((p) => p.url)(Photo);

// `url`, because that is what the selector read:
<CachedPhoto url="https://cdn/photo.jpg" />
```

The prop name follows the selector - rename it to `(p) => p.href` and
the wrapper expects `href`. Every prop is forwarded to the inner
component untouched, so `Photo` still receives `url` as well as the
injected `cachedMedia`. Hand it a static string instead and the
wrapper needs no URL prop at all:

```tsx
const HeroPhoto = withCachedMedia("https://cdn/hero.jpg")(Photo);
```

The second argument is the per-item options object - the same one the
hook takes as *its* second argument, which is to say the same one
`cache.get(url, options)` takes: `strategy`, `ttl`, `tags`,
`priority`, `headers`, `retry`, and the rest. It accepts a selector
too, and because both arguments are re-read on every render, options
can follow props just as the URL does:

```tsx
const CachedThumb = withCachedSrc(
  (p) => p.url,
  (p) => ({ strategy: p.offline ? "cache-only" : "cache-first" }),
)(Thumb);
```

Two exceptions to "same options as the hook". `withCacheDownload`'s
second argument is *throttle* options (`everyMs`, `deltaPercent`, …),
not request options - it observes a download rather than starting
one. And on React Native the per-item set is the subset that survives
a bridge crossing and means something for a reactive read:
`strategy`, `priority`, `ttl`, `tags`, `cacheKey`, `pinned`,
`headers`, `retry`, `resolveSignedUrl`. Fetch-time-only handles
(`signal`, `body`) are web-only, since the store owns the request
lifecycle and a hook can't hold the other end of them.

Cache and store are read from context (`<CacheProvider>` /
`<StoreProvider>` for web React; `<CacheProvider>` (already exported)
+ `<StoreProvider>` for React Native) rather than threaded through
every call site. The three context HOCs take an optional `{ cache }`
second argument to pick one entry out of a
[multi-cache registry](#multi-cache-one-app-several-caches) - the
same selector the hooks accept, and the same one the per-item HOCs
take inside their options object:

```tsx
const ThumbStats = withCacheState(StatsPanel, { cache: "thumbs" });
```

```tsx
import { Component } from "react";
import {
  CacheProvider, StoreProvider,
  withCachedMedia, withCacheDownload,
  type UseCachedMediaResult, type DownloadState,
} from "media-cache/react";

type Props = { url: string };

class Avatar extends Component<Props & {
  cachedMedia: UseCachedMediaResult;
  cacheDownload: DownloadState | null;
}> {
  render() {
    const { cachedMedia, cacheDownload } = this.props;
    return (
      <div>
        <img src={cachedMedia.src ?? undefined} />
        {cacheDownload?.status === "downloading" && (
          <progress value={cacheDownload.percent ?? 0} max={1} />
        )}
      </div>
    );
  }
}

const Connected = withCachedMedia<Props>((p) => p.url)(
  withCacheDownload<Props>((p) => p.url, { everyMs: 100 })(Avatar),
);

// At the root:
<CacheProvider value={cache}>
  <StoreProvider value={store}>
    <Connected url="https://cdn/photo.jpg" />
  </StoreProvider>
</CacheProvider>
```

The Preact entrypoint (`media-cache/preact`) ships the same set with
`MediaCacheProvider` / `StoreProvider` from `preact`. The React Native
entrypoint (`media-cache/react-native`) exports `withCacheBackend`
(instead of `withMediaCache` - the injected `cache` is the React Native
`MediaCache` interface, which either engine may be behind) plus the same
`withCachedMedia` / `withCachedSrc` / `withCachedEntry` /
`withCacheDownload` / `withCacheState` set, all reading the store
from `<StoreProvider>`. Behaviour (lazy progress emission, per-key
dispatch, throttling) is identical to the hooks - the HOCs are thin
function-component shells that call the corresponding hook and
forward the result.

> **Video streaming has no `with*` HOC - and deliberately so.** The
> video-stream primitive (`useVideoStream` / `createVideoStream` /
> `useCachedVideo`) is bound to a `<video>` / native view element via a
> ref, which doesn't map cleanly onto a prop-injecting HOC. The
> class-component path for video is the **`<CachedVideo>` /
> `<StreamingVideo>` components** themselves - a class component renders
> them directly, and both resolve the cache from the nearest
> `<CacheProvider>` (no `cache` / `cacheInstanceId` prop needed). There is
> no `withVideoStream` / `withCachedVideo`.

<!-- docs:/platforms -->

### `handle.on(...)` vs `useCacheDownload(...)`: when to use which

Both deliver progress updates for a single download - they're the
event-driven and reactive-store sides of the same coin. The trade-offs:

|  | `handle.on('progress', cb, opts?)` | `useCacheDownload(store, cacheKey, opts?)` |
|---|---|---|
| **Shape** | Event-driven callback (one call per delivered event) | Reactive snapshot (`DownloadState`) - re-renders on change |
| **When to reach for it** | Imperative side effects (analytics ping, custom UI off the React tree, manual progress write into another store) | UI rendering - progress bars, badges, ETAs inside a component |
| **Lazy emission** | Yes - cache only emits `downloadProgress` events when `hasListenersFor("downloadProgress", cacheKey)` is true (your handle counts) | Yes - the store attaches its own `downloadProgress` listener lazily, only while at least one `subscribe()` / `subscribeCacheKey()` consumer is mounted |
| **Throttling** | `{ everyMs, deltaPercent, deltaBytes, leading, trailing }` via `HandleSubscribeOptions` | Same vocabulary - `{ everyMs, deltaBytes, deltaPercent, passthroughTerminal }` via `SubscribeCacheKeyOptions` |
| **Per-key dispatch** | Yes - `onForCacheKey` lookup is O(1), unrelated keys never wake your callback | Yes - `subscribeCacheKey` lookup is O(1), unrelated keys never re-render your component |
| **Lifetime** | Tied to the handle (auto-disposed when the handle settles, or call the returned `off()` early) | Tied to the component - automatic teardown on unmount |
| **Best for** | Throttled side effects on the imperative path, libs that wrap the cache | Idiomatic framework UI |

**Lazy emission** is the same property in both layers: if no consumer
asks for progress, the cache doesn't allocate progress events, doesn't
chunk-stream the response body, and doesn't bridge anything across the
RN / Capacitor boundary. Mounting one `useCacheDownload` (or one
`handle.on('progress')`) flips emission on for that key; unmounting
the last consumer flips it back off.

```tsx
// Reactive UI - useCacheDownload re-renders the bar smoothly:
const dl = useCacheDownload(store, cacheKey, { everyMs: 100, deltaPercent: 5 });
return <progress value={dl?.percent ?? 0} max={1} />;

// Imperative side effect - handle.on() pings analytics every 5%:
useEffect(() => {
  const handle = cache.get(url);
  return handle.on("downloadProgress", (e) => analytics.track("dl", e), {
    deltaPercent: 5,
  });
}, [url]);
```

If you find yourself wrapping `useCacheDownload` in a `useEffect` that
diffs `bytesReceived` to send a side effect, switch to `handle.on()` -
that's exactly what it's for.

**Subscribing to events for a non-streamed asset - pick the surface, not a
hook-owned handle.** The render-ready media primitives (`useCachedMedia` &
co.) deliberately *don't* return a handle, because a render-owned handle is
a lifetime footgun: `refresh()` swaps in a new one, and a handle
auto-disposes its listeners once it settles. Use the surface that matches
the lifetime you need:

| Need | Use | Lifetime |
|---|---|---|
| Reactive UI (bars, badges, status) | `useCacheDownload(cacheKey)` | tied to the component (unmount = teardown) |
| Imperative side effect for one request (analytics, throttled writes) | `cache.get(url).on('downloadProgress', cb, opts?)` | tied to the handle (auto-disposed when it settles) |
| Durable / arbitrary keyed events that outlive a request | `cache.events.onForCacheKey(cacheKey, type, cb)` (or `cache.events.on(type, cb)`) | until you call the returned `off()` |

`cache.get(url)` already *returns* the `Handle`, so you never need
the hook to hand one back - subscribe in an effect and return the handle's
`off()` for cleanup. (The video hooks expose a handle because the player
needs imperative control bound to the same resolution; the media tier gets
that from the three surfaces above.)

<!-- docs:platforms react-native -->

### React Native hooks

```typescript
import { useCachedVideo, useCacheBackend } from "media-cache/react-native";

function VideoPlayer({ url }: { url: string }) {
  const cache = useCacheBackend(); // from nearest CacheProvider
  // Returns a reactive snapshot { src, loading, error, isComplete } plus the
  // underlying `handle`. Progress is opt-in (see below) - not returned by default.
  const { src, loading, error } = useCachedVideo(cache, url);

  if (loading) return <Progress />;
  if (error) return <Text>{error.message}</Text>;
  return <Video source={{ uri: src! }} />;
}

// Opt-in progress - pass `onProgress` (a callback, not reactive state) so the
// hook only re-renders on lifecycle changes, never per byte:
const { src } = useCachedVideo(cache, url, {
  onProgress: ({ bytesReceived, totalBytes }) => { /* … */ },
});
```

The `MediaCache` interface ensures hooks and components work identically regardless of which engine is active. `MediaCache.create` picks the engine at runtime from the platform.

<!-- docs:/platforms -->

### Cross-platform parity

The same five layers are the conceptual API on the native SDKs too, just
with different surface idioms:

| Layer | iOS (Combine) | Android (Flow) | Flutter |
|---|---|---|---|
| Render-ready | `cache.get(url)` returns `Handle`; `handle.state` is `AnyPublisher<HandleState, Never>` | `cache.get(url)` returns `Handle`; `handle.state` is `StateFlow<HandleState>` | `cache.getLive(url)` returns `Handle`; `handle.state` is `Stream<HandleState>` |
| URL only | `handle.value` (awaitable `String`) | `handle.await()` (awaitable `String`) | `await handle.value` |
| Raw entry | `cache.getEntry(cacheKey)` (one-shot) | `cache.getEntry(cacheKey)` (one-shot) | `cache.getEntry(cacheKey)` (one-shot) |
| Live download | `handle.state` is the per-handle stream | same | same |
| Whole snapshot | `cache.metricsPublisher` | `cache.metricsFlow` | `cache.metricsStream` |

A native equivalent of `useCachedEntry` (per-key reactive *index* row,
not per-handle state) is parked behind the same JSI / FFI work documented
in `PRE_RELEASE_AUDIT.md` Tier 3 - until then, the JS-side `useCachedEntry`
is the canonical way to read raw store rows reactively.

<!-- docs:/platforms -->

---

## Multi-Cache: One App, Several Caches

Apps often need more than one cache: a small, ephemeral one for thumbnails
(~50 MB, aggressive eviction), a large persistent one for videos (multi-GB,
chunked), maybe a third for API responses with short TTLs. **Every binding
supports any number of independent instances** - each cache owns its own
storage, its own metadata index, and its own configuration: size budget,
eviction policy, TTL defaults, retry lanes, plugins, events, and metrics are
all per-instance. Nothing is shared between two caches, including request
deduplication - the same URL fetched through two caches downloads twice, once
into each.

What keeps instances apart is **identity**, and it differs by core:

- **JS core** - the `name` field. It namespaces both the on-disk bytes and
  the index inside the storage adapter (two caches can even share one
  adapter - see [Multi-cache naming - index + data
  isolation](#multi-cache-naming-index--data-isolation)). Creating a second
  *live* cache with a name already in use throws - call `destroy()` first
  (see [Hot reload during development](#hot-reload-during-development)).
- **C++ core** - the resolved directory: `basePath`, or the `location` +
  `name` pair on React Native, Capacitor and Flutter. Every create call opens
  an independent engine over that directory; nothing guards against pointing
  two instances at the *same* directory, so treat distinct directories as a
  hard requirement.

<!-- docs:platforms js -->

### Hot reload during development

Because identity is tied to a live instance, dev-server hot reload is the
easiest way to violate it. Every hot-reloading toolchain - Vite, webpack, and
Next.js on the web; Metro / Fast Refresh on React Native and Expo; the Vite
dev loop in Ionic - can re-run the module that creates your cache while the
instance from the previous run is still alive. What happens next depends on
the backend:

- **JS backend** - `registerCacheNamespace` detects the clash and **throws**
  on the second create.
- **Native backend (React Native / Capacitor)** - the native side cannot
  detect the leaked twin: the second create silently opens another engine
  over the same directory, and both share one on-disk index.

The fix is the same everywhere - create the cache behind a module-scope
guard, because module state survives a hot reload while component state does
not:

```ts
// module scope - survives hot reloads, re-renders, and re-mounts
let cachePromise: Promise<MediaCache> | null = null;
export const getCache = () =>
  (cachePromise ??= MediaCache.create({ name: "mediacache", storage /* … */ }));
```

The pattern is identical with every factory - swap in
`MediaCache.create({ ios, android, web })` on React Native or
`MediaCache.create(...)` on Capacitor. Alternatively, on bundlers with an HMR dispose hook you can tear
the instance down instead of reusing it:

```ts
if (import.meta.hot) {
  import.meta.hot.dispose(() => cache.destroy());   // Vite; webpack: module.hot.dispose
}
```

<!-- docs:/platforms -->

### Creating multiple caches

<!-- docs:tabs fences -->

```typescript
// Web / JS - `name` isolates index + data, even on a shared adapter
import { MediaCache, LRUEvictionPolicy } from "media-cache"
import { CacheApiStorageAdapter } from "media-cache/web"

const thumbs = MediaCache.create({
  name: "thumbs",
  storage: new CacheApiStorageAdapter(),
  maxSizeBytes: 50 * 1024 * 1024,
  evictionPolicy: new LRUEvictionPolicy(),
})

const videos = MediaCache.create({
  name: "videos",
  storage: new CacheApiStorageAdapter(),
  maxSizeBytes: 2 * 1024 * 1024 * 1024,
  videoEvictionMode: "chunk",   // storage is promoted to "chunk" to match
})
```

```typescript
// React Native - distinct `name` = distinct directory under the resolved location
import { NativeMediaCache } from "media-cache-react-native"

const thumbs = await NativeMediaCache.create({
  name: "thumbs",
  maxSizeBytes: 50 * 1024 * 1024,
  evictionPolicy: "lru",
})

const videos = await NativeMediaCache.create({
  name: "videos",
  location: "files",            // survives OS cache-dir purges
  maxSizeBytes: 2 * 1024 * 1024 * 1024,
  videoEvictionMode: "chunk",   // storage is promoted to "chunk" to match
})
```

```dart
// Flutter - a distinct name per cache, resolved under the chosen location
final thumbs = await MediaCache.create(CacheConfig(
  name: 'thumbs',
  maxSizeBytes: 50 * 1024 * 1024,
));

final videos = await MediaCache.create(CacheConfig(
  name: 'videos',
  location: CacheLocation.files,          // survives OS cache-dir purges
  maxSizeBytes: 2 * 1024 * 1024 * 1024,
  videoEvictionMode: VideoShape.chunk,    // storage is promoted to chunk to match
));
```

```typescript
// Ionic / Capacitor - each create() returns an independent instance
import { NativeMediaCache } from "media-cache-capacitor"

const thumbs = await NativeMediaCache.create({ name: "thumbs", maxSizeBytes: 50 * 1024 * 1024 })

const videos = await NativeMediaCache.create({
  name: "videos",
  location: "files",            // survives OS cache-dir purges
  maxSizeBytes: 2 * 1024 * 1024 * 1024,
  videoEvictionMode: "chunk",   // storage is promoted to "chunk" to match
})
```

```swift
// iOS - a distinct name per cache (default is Library/Caches/mediacache)
let thumbs = MediaCache.create(CacheConfig(
    name: "thumbs",
    maxSizeBytes: 50 * 1024 * 1024
))

let videos = MediaCache.create(CacheConfig(
    location: .files,           // Application Support - survives cache purges
    name: "videos",
    maxSizeBytes: 2 * 1024 * 1024 * 1024,
    videoEvictionMode: .chunk   // storage is promoted to .chunk to match
))
```

```kotlin
// Android - a distinct name per cache (default is cacheDir/mediacache)
val thumbs = MediaCache.create(context, CacheConfig(
    name = "thumbs",
    maxSizeBytes = 50L * 1024 * 1024,
))

val videos = MediaCache.create(context, CacheConfig(
    // noBackupFilesDir - survives cache-dir purges, stays out of Auto Backup
    location = CacheLocation.FILES,
    name = "videos",
    maxSizeBytes = 2L * 1024 * 1024 * 1024,
    videoEvictionMode = VideoShape.CHUNK,   // storage is promoted to CHUNK to match
))
```

```c
// C API - every mc_create() returns an independent handle
mc_config_t thumbs_cfg;
mc_config_init(&thumbs_cfg);   // {0} would ask for ttl = "expire immediately"
thumbs_cfg.base_path = "/var/app/thumbs";
thumbs_cfg.max_size_bytes = 50 * 1024 * 1024;
mc_cache_t thumbs = mc_create(&thumbs_cfg);

mc_config_t videos_cfg;
mc_config_init(&videos_cfg);
videos_cfg.base_path = "/var/app/videos";
videos_cfg.max_size_bytes = 2LL * 1024 * 1024 * 1024;
mc_cache_t videos = mc_create(&videos_cfg);

// later: mc_destroy(thumbs); mc_destroy(videos);
```

<!-- docs:/tabs -->

Platform notes:

- **Web with a Service Worker** - one SW serves any number of instances; the
  URL prefix routes each request to the right cache. See [Multiple Cache
  Instances (SW Routing)](#multiple-cache-instances-sw-routing).
- **Android WorkManager / iOS `BGProcessingTask` sweeps** register per cache -
  each instance sweeps and reacts to [storage
  pressure](#storage-pressure-eviction) independently.
- **`indexCoherence.shared` is the opposite feature** - several *realms*
  (tabs, SW, workers) sharing **one** cache, not one app holding several. See
  [Cross-realm coherence](#cross-realm-coherence-indexcoherence).

<!-- docs:platforms react preact vue solid react-native -->

### Framework bindings: provider registry & hook selectors

Every binding with a provider layer accepts either a single cache *or* a
name → cache registry, and resolves lookups through the same shared helper.
What differs per framework is *where* the selection happens: React, React
Native, and Solid take a `{ cache }` option on every hook/primitive, while
Preact and Vue resolve the instance from the registry once and pass it to
their hooks explicitly.

<!-- docs:tabs fences -->

```tsx
// React - <CacheProvider> registry + { cache } option on every hook
import { CacheProvider, useCachedMedia, useCacheDownload, useCachedEntry } from "media-cache/react"

<CacheProvider value={{ default: appCache, thumbs, videos }}>
  <App />
</CacheProvider>

// In a component
const { src } = useCachedMedia(thumbnailUrl, { cache: "thumbs" });
const dl       = useCacheDownload(videoKey,    { cache: "videos" });
const entry    = useCachedEntry(videoKey,      { cache: videosInstance }); // explicit instance escape hatch
```

```tsx
// React Native - identical registry over caches from MediaCache.create
import { CacheProvider, useCachedMedia } from "media-cache/react-native"

<CacheProvider value={{ default: appBackend, thumbs, videos }}>
  <App />
</CacheProvider>

// In a component
const { src } = useCachedMedia(thumbnailUrl, { cache: "thumbs" });
```

```tsx
// Preact - <MediaCacheProvider> registry; resolve by name, pass the instance
import { MediaCacheProvider, useMediaCacheContext, useCachedMedia } from "media-cache/preact"

<MediaCacheProvider value={{ default: appCache, thumbs, videos }}>
  <App />
</MediaCacheProvider>

// In a component - hooks take the instance as their first argument
const thumbsCache = useMediaCacheContext("thumbs");
const { src } = useCachedMedia(thumbsCache, thumbnailUrl);
```

```typescript
// Vue - app-level plugin carries the registry; composables take the instance
import * as vue from "vue"
import { createCachePlugin, useMediaCache, useCachedMedia } from "media-cache/vue"

// main.ts
app.use(createCachePlugin({ default: appCache, thumbs, videos }))

// In a component (script setup)
const thumbsCache = useMediaCache(vue, "thumbs")
const image = useCachedMedia(thumbsCache, thumbnailUrl, undefined, vue)
```

```tsx
// Solid - same <CacheProvider>; create* primitives take { cache }
import { CacheProvider, createCachedMedia } from "media-cache/solid"

<CacheProvider value={{ default: appCache, thumbs, videos }}>
  <App />
</CacheProvider>

// In a component
const media = createCachedMedia(() => thumbnailUrl, { cache: "thumbs" });
```

<!-- docs:/tabs -->

Resolution order (identical in all five): explicit `MediaCache` instance →
named lookup → `"default"` key → single-cache provider. Misses throw a
clear, listing-the-known-names error at render time so misconfigurations
fail fast.

Per-cache reactive stores are auto-derived: the framework keeps a
lazy `WeakMap<MediaCache, CacheStore>` so a cache and its
`useCacheState() / useCacheDownload(...) / useCachedEntry(...)`
hooks always see the same projection without anyone calling
`createCacheStore()`. Wrap a subtree with `<StoreProvider value={mock}>`
to override per-test or per-feature.

### TypeScript autocomplete (optional)

Declare your cache names once and every `cache: "..."` lookup gets
autocomplete + type-checking:

```ts
declare module "media-cache" {
  interface CacheRegistry {
    thumbs: MediaCache;
    videos: MediaCache;
  }
}

useCachedMedia(url, { cache: "thumbs" });  // ✅
useCachedMedia(url, { cache: "typo"   });  // ❌ type error
```

The `CacheRegistry` interface is empty by default, so apps that
don't use a registry pay no type ceremony - `cache: string` is
always accepted as a fallback.

<!-- docs:/platforms -->

<!-- docs:platforms svelte -->

### Svelte: explicit instances, no provider layer

The Svelte binding has no context provider or registry: every store factory
takes the cache instance as its first argument, so multi-cache is just
passing whichever instance you mean. Keep your caches in a plain module and
import them where needed:

```typescript
// caches.ts - a plain module is Svelte's "provider"
export const thumbs = MediaCache.create({ name: "thumbs", storage, maxSizeBytes: 50 * 1024 * 1024 })
export const videos = MediaCache.create({ name: "videos", storage, maxSizeBytes: 2 * 1024 * 1024 * 1024 })
```

```svelte
<script>
  import { createCachedMediaStore } from "media-cache/svelte"
  import { thumbs, videos } from "./caches"

  const thumb = createCachedMediaStore(thumbs, thumbnailUrl)
  const movie = createCachedMediaStore(videos, videoUrl)
</script>

<img src={$thumb.src} />
```

<!-- docs:/platforms -->

<!-- docs:platforms angular -->

### Angular: one injection token per cache

The Angular binding is DI-based with no name registry: provide each cache
under its own token and wrap each in its own `MediaCacheService`. Components
pick a cache by injecting the matching service:

```typescript
import { Inject, Injectable, InjectionToken, NgModule } from "@angular/core"
import { MediaCacheService } from "media-cache/angular"

export const THUMBS = new InjectionToken<MediaCacheService>("THUMBS_CACHE");
export const VIDEOS = new InjectionToken<MediaCacheService>("VIDEOS_CACHE");

@NgModule({
  providers: [
    { provide: THUMBS, useValue: new MediaCacheService(thumbsCache) },
    { provide: VIDEOS, useValue: new MediaCacheService(videosCache) },
  ],
})
export class AppModule {}

// In a component - inject whichever cache you mean
@Injectable()
export class GalleryComponent {
  constructor(@Inject(THUMBS) private thumbs: MediaCacheService) {}
  thumb$ = this.thumbs.watchMedia(this.thumbnailUrl);
}
```

<!-- docs:/platforms -->

---

## Event System

Every cache operation fires a typed event. Subscribe with `on(type, callback)` - or `on(type, callback, options)` to throttle a noisy subscription's delivery (see [Throttling events](#throttling-events)) - on any platform. The event types and numeric IDs are consistent across JS, C++, and all native SDKs.

### All 21 Event Types

| # | Event | Fired When | Extra Payload |
|---|-------|-----------|---------------|
| 0 | `mediaRequested` | `get()` is called for a URL. | - |
| 1 | `downloadStarted` | A network download begins. | - |
| 2 | `downloadProgress` | Bytes received during a download. Coalesced per key by default (~100 ms), so it stays cheap under high chunk rates - see [Throttling events](#throttling-events). | `bytesReceived`, `totalBytes`, `percent` |
| 3 | `downloadCompleted` | A download finishes successfully. | `sizeBytes` |
| 4 | `downloadFailed` | A download fails (network error, HTTP error). | `reason` |
| 5 | `downloadCancelled` | A download is cancelled by the caller. | - |
| 6 | `cacheHit` | A request is served from cache. | `sizeBytes`, `latencyMs` |
| 7 | `cacheMiss` | A request is not found in cache (triggers download). | - |
| 8 | `cacheStored` | A new entry is written to the cache index. | `sizeBytes` |
| 9 | `cacheEvicted` | An entry is evicted (LRU, LFU, Decay, or TTL). | `reason`, `freedBytes` |
| 10 | `cacheExpired` | An entry's TTL has expired. | - |
| 11 | `cacheInvalidated` | An entry is explicitly invalidated (by key or tag). | `mode`, `tags?` |
| 12 | `cacheCleared` | The entire cache is cleared. | - |
| 13 | `cacheSyncOrphaned` | A sync operation found an orphaned entry or file. | `cacheKey` (orphan key or path) |
| 14 | `cacheSyncCompleted` | A sync operation completed. | `sizeBytes` (orphan count), `freedBytes` (removed count) |
| 15 | `error` | A generic error occurred. | - |
| 16 | `entryRevalidated` | An SWR background revalidation or an explicit [`revalidate()`](#revalidating-an-entry) completed - fresh bytes (200) or a refreshed TTL (304); the on-disk entry may have changed. | `cacheKey`, `url` |
| 17 | `cacheProgress` | Streamed bytes/ranges grew for a key (video streaming), or a member landed for an adaptive one - in which case `totalBytes` and `percent` are `0`, since a manifest carries no byte lengths. Gated on a live listener and coalesced per key by default (~100 ms), so it stays cheap under high chunk rates - see [Throttling events](#throttling-events). | `bytesReceived` (cachedBytes), `totalBytes` (totalSize), `percent`, `ranges` (**per-subscription opt-in** - `includeRanges` on the web `StreamHandle.on`, default on; `wantsRanges` on the native SDKs, default off; the `onCacheProgress` buffer-bar helpers opt in for you) |
| 18 | `fetchSuppressed` | A request was answered from a remembered failure instead of the network. Silent unless [negative caching](#negative-caching) is enabled, and chatty in exactly the pathology it exists for - once per render for a broken thumbnail - so throttle it if you are logging (see [Throttling events](#throttling-events)). | `httpStatus` (`0` for a transport failure), `suppressUntil`, `consecutiveFailures`; `reason` on the native SDKs |
| 19 | `failureRemembered` | A terminal failure opened a suppression window, or another failure extended one. `suppressUntil` is `0` while the failure is still only counting towards its status's `after` threshold, so nothing is being suppressed yet. | `httpStatus`, `suppressUntil`, `consecutiveFailures`; `reason` on the native SDKs |
| 20 | `failureCleared` | A record was dropped - a probe succeeded, or `clearFailure()` / `clearFailures()` was called. | `suppressedHits` on web; the native event struct has no slot for it, so read it off the record before clearing |

Payload naming runs by type rather than by platform: an **event** says
`httpStatus` / `consecutiveFailures` / `suppressUntil` on every platform, while
a [`FailureRecord`](#reading-and-clearing-failures) says `status` /
`consecutive` / `suppressUntil` on every platform. The native event is one flat
struct serving all 21 types, where a bare `status` would not say which.

### Subscribing

The basic form takes a type and a callback. Each `on(...)` also accepts an
optional third argument to throttle *that* subscription's delivery - see
[Throttling events](#throttling-events).

<!-- docs:tabs fences -->

```typescript
// Web / JS - also React Native / Capacitor
const unsub = cache.on("downloadProgress", (event) => {
  console.log(`${event.cacheKey}: ${event.percent}%`);
});
// later: unsub();

// …or throttle this subscription (optional 3rd arg):
const unsub2 = cache.on(
  "downloadProgress",
  (event) => console.log(`${event.cacheKey}: ${event.percent}%`),
  { everyMs: 100, deltaPercent: 5 },
);
```

```swift
// iOS - MediaCacheKit
let cancel = cache.on(.downloadProgress) { event in
    print("\(event.cacheKey): \(event.percent)%")
}
```

```kotlin
// Android - media-cache-android
cache.onEvent(EventType.DOWNLOAD_PROGRESS) { cacheKey, sizeBytes, percent ->
    println("$cacheKey: $percent%")
}
```

```dart
// Flutter - polling-based event stream
cache.eventStream().listen((event) {
  print('${event.type}: ${event.cacheKey}');
});
```

```c
// C API
mc_on_event(cache, 2 /* DownloadProgress */, my_callback, user_data);
```

<!-- docs:/tabs -->

### Throttling events

Some events fire far more often than a UI can consume - `downloadProgress` (per
network chunk) and `cacheProgress` (per streamed range write) can emit hundreds
of times per file. The cache throttles **event delivery** at two independent
layers, with deliberately different defaults so the noisy events are tamed while
discrete events are never silently dropped:

- **Source-side coalescing - the defaults, always on for the two hot events.**
  `downloadProgress` and `cacheProgress` are rate-limited *at the core*, per
  key, before any bridge crossing, each defaulting to a **100 ms** interval
  (config knobs `downloadProgressIntervalMs` / `cacheProgressIntervalMs`, plus
  optional `downloadProgressMinBytes` / `cacheProgressMinBytes` byte gates). The
  terminal tick (100 % / `downloadCompleted`) always flushes so the final value
  is never lost. **Every other event type - `cacheStored`, `cacheEvicted`,
  `downloadStarted`, `cacheHit`, … - is emitted immediately, never coalesced**,
  so a consumer counting them sees *every* occurrence.
- **Per-subscription `SubscribeOptions` - opt-in, off by default.** Any
  `on(...)` / `handle.on(...)` subscription may additionally throttle its own
  event delivery by passing
  `{ everyMs, deltaPercent, deltaBytes, leading, trailing }`. This defaults to
  **`everyMs: 0` (unthrottled) for every event type** and can be applied to
  *any* event. Gates are OR-combined; terminal events
  (`downloadCompleted` / `downloadFailed` / `downloadCancelled`) always bypass.
- **Subscription-driven producer cadence - automatic, no config.** For the two
  hot events, a subscription's **`everyMs`** doesn't just filter your callback -
  it also *retunes the source*. The producer emits at the **finest `everyMs`
  across all live observers** of that key (floored by the config default above),
  and **relaxes back** as the fast observers unsubscribe. So a progress bar that
  only needs ~2 fps (`{ everyMs: 500 }`) actually stops the core walking buffered
  ranges / crossing the bridge 10× a second - not just a client-side drop. This
  works from a plain `handle.on(...)` on every SDK (JS, React Native, Swift,
  Kotlin, Capacitor, Flutter, and the web `StreamHandle` for `cacheProgress`) -
  no C-ABI or native calls in your app code. Only `everyMs` feeds the producer;
  `deltaPercent` / `deltaBytes` stay pure consumer-side filters.

```typescript
// Throttle THIS subscription's downloadProgress deliveries to ~10 fps,
// or whenever the percentage jumps 5 points, whichever comes first.
// `everyMs: 100` also retunes the producer down to ~10 fps for this key.
const unsub = cache.on(
  "downloadProgress",
  (e) => setPercent(e.percent),
  { everyMs: 100, deltaPercent: 5 },
);
```

> **Throttling is latest-wins (lossy).** It suits progress bars, where you only
> care about the most recent value. Applying it to a **discrete** event like
> `cacheStored` drops intermediate occurrences - so only throttle an event when
> that trade-off is what you want. By default, discrete events are unthrottled
> (`everyMs: 0`) and every one is delivered.

Net default: progress events arrive at ~10 fps, everything else is delivered in
full - and you can tighten (or loosen) either via config or per subscription.

### Awaiting a single event: `once()`

Every SDK that has first-class async primitives exposes a Promise/coroutine/async companion to `on()` called `once()`. It resolves with the next matching event and auto-unsubscribes - so you can write linear "do X after Y happens" code without manual listener bookkeeping or timers.

<!-- docs:tabs fences -->

```typescript
// Web / JS - also React Native / Capacitor
try {
  const event = await cache.once("downloadCompleted", { timeoutMs: 5_000 });
  showToast(`Saved ${event.cacheKey}`);
} catch (err) {
  // Timed out or the AbortSignal fired.
}

// Optional AbortSignal - composes with the same controllers you use with fetch()
const ctrl = new AbortController();
const event = await cache.once("downloadCompleted", { signal: ctrl.signal });
```

```kotlin
// Android - suspend fun, cooperative, non-blocking
lifecycleScope.launch {
    try {
        val event = cache.once(
            MediaCache.EventType.DOWNLOAD_COMPLETED,
            timeoutMs = 5_000L
        )
        showToast("Saved ${event.cacheKey}")
    } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
        // No event within 5s
    }
}
// Cancelling the coroutine (e.g. screen closed) also unsubscribes.
```

```swift
// iOS - async throws, structured concurrency
Task {
    do {
        let event = try await cache.once(.downloadCompleted, timeoutMs: 5_000)
        print("Saved \(event.cacheKey)")
    } catch MediaCacheError.timeout {
        // No event within 5s
    } catch is CancellationError {
        // Task was cancelled; listener already unsubscribed
    }
}
```

```dart
// Flutter - already Promise-shaped via Stream
final event = await cache
    .eventStream()
    .firstWhere((e) => e.type == CacheEventType.downloadCompleted)
    .timeout(const Duration(seconds: 5));
```

<!-- docs:/tabs -->

**Guarantees across all platforms:**
- Non-blocking - JS/main-thread UI keeps running while awaiting.
- Auto-unsubscribes on resolve, timeout, or cancellation. No listener leaks.
- Uses the same native→SDK event bridge as `on()` - not a separate event source.
- Cancellation is automatic: JS `AbortSignal`, Kotlin coroutine cancellation, and Swift `Task.cancel()` all unsubscribe the underlying listener.

### Request Deduplication: and why events are **not** deduplicated

The cache separates two concerns:

1. **Work** (HTTP fetch, disk I/O): deduplicated. 5 concurrent `get()` calls for the same key trigger **1** network request and **1** disk write / read. Every caller shares the same in-flight promise/future and receives the same bytes. Cancellation is subscriber-aware - the fetch is only aborted when the last subscriber cancels.
2. **Observability** (events, metrics): **not** deduplicated at the request/strategy level. 5 concurrent `get()` calls emit **5** `mediaRequested`, **5** `cacheHit`/`cacheMiss`, and `totalRequests` increments by 5.

This split is deliberate. If a developer's UI accidentally requests the same image 3 times, they want their metrics and event stream to say "3 requests". Silently collapsing that to 1 event would hide the bug in their code while the cache was being helpful about the underlying work. Observability should reflect caller intent; work should reflect reality.

Download-lifecycle events follow reality: **1** `downloadStarted`, **1** `downloadCompleted`, **1** `cacheStored` per actual HTTP round-trip, regardless of how many callers were waiting. So a burst of 5 concurrent misses on the same URL emits:

```
5× mediaRequested
5× cacheMiss
1× downloadStarted     ← one real fetch
1× downloadCompleted   ← one real fetch
1× cacheStored         ← one real disk write
```

Derived metrics (`totalRequests`, `cacheHits`, `cacheMisses`) follow the per-caller events automatically. `bytesDownloaded` follows the per-work events.

> **Implementation status** (TEST_MATRIX §P1.5g): aligned.
> - **Native C++** (`libmediacache`): `StrategyEngine::fetchAndStore` runs a shared-future leader gate per key - one HTTP fetch, one storage write, one `DownloadStarted`/`DownloadCompleted`/`CacheStored` event per real round-trip. `MediaRequested`, `CacheHit`, `CacheMiss` are emitted in the per-caller frame and stay K-counted.
> - **JS core** (`packages/media-cache`): `MediaCache.get` emits `mediaRequested` before the queue, `resolveWithStrategy` runs per-caller for the cache-read / hit-miss decision, and `fetchAndStore` routes only its fetch-and-store body through `DownloadQueue.enqueue` for coalescing. K concurrent gets on a warm key emit K `cacheHit`. K concurrent gets on a cold key emit K `cacheMiss` + 1 `downloadStarted`/`downloadCompleted`/`cacheStored`.
> - **Framework bridges** (React Native, Capacitor, Flutter) are thin pass-throughs - they surface whatever the native layer emits, refcounted so one native event delivers once per JS subscriber.

<!-- docs:platforms react-native -->

### React Native events

Events work via the NativeModule bridge:

```typescript
const unsub = cache.on("downloadProgress", (event) => {
  console.log(`${event.cacheKey}: ${event.percent}%`);
});
// later: unsub();
```

#### Awaiting a single event with `once()`

When you need to wait for one specific event - e.g. to show a "Download complete" toast, chain a follow-up request, or gate a UI transition - use the Promise-based `once()` companion instead of wiring up `on()` + a manual timeout:

```typescript
try {
  const event = await cache.once("downloadCompleted", { timeoutMs: 5_000 });
  showToast(`Saved ${event.cacheKey} (${event.sizeBytes} bytes)`);
} catch (err) {
  // Throws "once("downloadCompleted") timed out after 5000ms" if the event
  // never fires. Listener is auto-unsubscribed either way.
}
```

`once()` also accepts an `AbortSignal` so it composes with the same `AbortController` you already use for `fetch()`:

```typescript
const ctrl = new AbortController();
navigation.addListener("blur", () => ctrl.abort()); // user left the screen

try {
  const event = await cache.once("downloadCompleted", { signal: ctrl.signal });
  // …
} catch (err) {
  // Throws "once() aborted" when the signal fires.
}
```

Behaviour:
- Subscribes via the same native→JS event bridge as `on()` - no polling, no extra listener on the native side.
- Auto-unsubscribes on first matching event, timeout, or abort (so it cannot leak).
- Non-blocking: the JS/UI thread continues running while you `await` the promise.
- Same signature is available on the JS core (`media-cache`) and on the React Native `MediaCache` (both engines).

<!-- docs:/platforms -->

<!-- docs:platforms ionic -->

### Capacitor events

```typescript
// The subscription is already scoped to this cache and this event type - there
// is no broadcast to filter and no listener id to keep. It is live as soon as
// `on` returns, on either engine.
const off = cache.on('downloadProgress', (event) => {
  console.log(`${event.cacheKey}: ${event.percent}%`);
}, { everyMs: 250 });

// Cleanup
off();
```

<!-- docs:/platforms -->

<!-- docs:platforms js -->

### State Adapters (JS)

The JS event system integrates with popular state management libraries via `CacheStore` - a framework-agnostic observable store that maintains an immutable snapshot updated on every event:

| Adapter | Import | Integration |
|---------|--------|-------------|
| **React** | `media-cache/react` | `useCachedMedia()` hook, `useSyncExternalStore` compatible |
| **Redux** | `state-adapters.ts` | `createReduxBinding()` - dispatches granular actions per event type, `mediaCacheReducer` |
| **Zustand** | `state-adapters.ts` | `createZustandSlice()` - shallow-merges only changed fields |
| **MobX** | `state-adapters.ts` | `createMobxBinding()` - updates individual observable properties |
| **Vue / Vuex** | `media-cache/vue` | `createCachePlugin()`, `createVuexPlugin()` with namespaced mutations |
| **Vue / Pinia** | `media-cache/vue` | `createPiniaCacheStore()` with computed getters |
| **Svelte** | `media-cache/svelte` | `createCachedMediaStore()` readable store, `cachedSrc` action |
| **Angular** | `media-cache/angular` | `MediaCacheService` with `CacheObservable<T>`, injection token |
| **Solid** | `media-cache/solid` | `createCachedMedia()`, `createCachedVideo()`, `createVideoStream()`, `createCacheState()` reactive primitives, `CachedImage`, `CachedVideo`, `StreamingVideo`, `CacheBufferBar` components |
| **Preact** | `media-cache/preact` | Preact-compatible hooks + `CachedImage`, `CachedVideo`, `StreamingVideo`, `CacheBufferBar` components |

**Not yet bundled, but trivial to wire up via the generic `CacheStore` interface:** Jotai, Valtio, Recoil, Effector, XState, nano-stores. The pattern is the same as Redux/Zustand/MobX - subscribe to `cacheStore.subscribe(...)`, read from `cacheStore.getSnapshot()`, and mirror the snapshot (or a selected slice of it) into your target store. The adapters in `state-adapters.ts` are ~20–40 lines each and serve as reference implementations.

On native platforms, the C++ `EventEmitter` fires the same events. Native SDKs expose `on(eventType, callback)` which bridges to Swift closures, Kotlin lambdas, Dart streams, or Capacitor plugin events.

#### React Native + Native Backend

When using the C++ native backend on iOS/Android, the cache index lives in native memory. `createBackendCacheStore()` bridges native events to the same `CacheStore` / `CacheSnapshot` contract used by all JS state adapters. Entries are keyed by cache key (`Record<string, StoreEntry>`) and updated incrementally via `getEntry(cacheKey)` on mutation events - only the affected entry crosses the bridge, not the full index.

**`useCachedEntry` - smart resolve hook** (recommended for images/files):

```tsx
import { NativeMediaCache } from "media-cache-react-native";
import { createBackendCacheStore, useCachedEntry } from "media-cache/react-native";

const cache = await NativeMediaCache.create({ name: "mediacache", maxSizeBytes: 500 * 1024 * 1024 });
const store = createBackendCacheStore(cache);

function CachedImage({ url }: { url: string }) {
  const { uri, resolveStatus, progress, error } = useCachedEntry(store, url);

  if (resolveStatus === "error") return <Text>{error}</Text>;
  if (resolveStatus === "resolving") return <Progress value={progress} />;
  if (uri) return <Image source={{ uri }} />;
  return null;
}
```

One `backend.get()` call per URL. Subsequent renders with the same URL return from the store with zero bridge crossings. The hook auto-triggers `store.resolve()` on mount - no manual fetching needed.

**With signed URLs** (S3, CloudFront, etc.):

```tsx
function SecureImage({ assetKey }: { assetKey: string }) {
  // assetKey is the cache key - e.g. "user-avatars/alice", "products/hero-banner"
  const entry = useCachedEntry(store, assetKey, {
    resolveSignedUrl: async (cacheKey) => {
      const res = await fetch(`/api/signed-url?key=${cacheKey}`);
      const { url, expiresAt } = await res.json();
      return { url, expiresAt };
    },
  });

  if (entry.src) return <Image source={{ uri: entry.src }} />;
  return <ActivityIndicator />;
}
```

The second argument to `useCachedEntry` is the cache key - any stable identifier for the asset. The `resolveSignedUrl` callback hits your backend to obtain a short-lived download URL from S3/CloudFront/GCS. On 403 errors, the resolver is called again automatically.

**Plain hooks** (zero dependencies):

```tsx
import { useCacheState } from "media-cache/react-native";

function CacheStats() {
  const { metrics, entries, downloads } = useCacheState(store);
  return (
    <View>
      <Text>Hit rate: {(metrics.hitRate * 100).toFixed(1)}%</Text>
      <Text>Entries: {Object.keys(entries).length}</Text>
      <Text>Active downloads: {Object.keys(downloads).length}</Text>
    </View>
  );
}
```

**Zustand** - shallow-merges only changed fields:

```ts
import { create } from "zustand";
import { createBackendCacheStore } from "media-cache/react-native";
import { createZustandSlice } from "media-cache";

const store = createBackendCacheStore(backend);

const useAppStore = create((set) => ({
  ...createZustandSlice(store)(set),
  // ...other slices
}));

// In a component - only re-renders when entries change
function EntryList() {
  const entries = useAppStore((s) => s.cacheEntries);
  return Object.values(entries).map((e) => <Text key={e.cacheKey}>{e.cacheKey} ({e.size} B)</Text>);
}
```

**Redux Toolkit** - granular actions per event type:

```ts
import { configureStore, combineReducers } from "@reduxjs/toolkit";
import { createBackendCacheStore } from "media-cache/react-native";
import { createReduxBinding, mediaCacheReducer } from "media-cache";

const store = createBackendCacheStore(backend);

const reduxStore = configureStore({
  reducer: combineReducers({
    mediaCache: mediaCacheReducer,
  }),
});

const binding = createReduxBinding(store);
binding.syncToRedux(reduxStore.dispatch);
```

**With `MediaCache.create`** - the store wraps whichever engine was picked:

```ts
import { MediaCache, JsMediaCache, createBackendCacheStore } from "media-cache/react-native";
import { NativeMediaCache } from "media-cache-react-native";

const cache = await MediaCache.create({
  ios: () => NativeMediaCache.create({ name: "mediacache", maxSizeBytes: 500 * 1024 * 1024 }),
  android: () => NativeMediaCache.create({ name: "mediacache", maxSizeBytes: 500 * 1024 * 1024 }),
  default: () => JsMediaCache.create({ storage, maxSizeBytes: 500 * 1024 * 1024 }),
});
const store = createBackendCacheStore(cache);
```

<!-- docs:/platforms -->

---

## Retry & Network Reconnect

One `RetryConfig` at the cache level (`CacheConfig.retry`) or per request
(`GetOptions.retry`), composed of two independent lane objects: `transport` and
`http`. Item-level fields sparse-merge **per lane** onto the cache-level
policy, so anything you leave `null` / `undefined` inherits the cache default
for that lane.

### Two-lane model

Retry is split into two fully independent lanes so you never confuse "phone has
no signal" with "server returned an error". Each lane has its own `enabled`
switch, its own retry budget, and its own backoff curve:

- **`transport` lane** - status code `== 0` (DNS, TCP reset, timeout, offline).
  **Enabled by default** with `waitForReconnect: true`, `reconnectWaitMs: -1`
  (unbounded patience for an `online` event) and `maxRetries: 3` (bounded total
  retry attempts). Downloads pause while offline and resume the instant the
  network comes back, but a persistently failing transport (e.g. CORS refused,
  dead host) can't spin an unbounded retry loop.
- **`http` lane** - status code `> 0` (e.g. `500`, `429`). **Disabled by
  default**: server errors are **not** blindly retried. Opt in explicitly via
  `http.enabled: true` (with `http.maxRetries`, default `3` once enabled) or
  open individual codes via `http.perStatusCode`.

Each lane carries its own backoff controls (`backoff`, `backoffDelayMs`,
`maxBackoffDelayMs`, `backoffJitter`). Backoff sleeps and reconnect waits are fully
interruptible - cancelling or destroying the cache unblocks every worker immediately.

### How it works

1. **`ConnectivityObserver`** drives the transport lane: on a status-zero failure
   the worker optionally waits for an `online` event (`waitForOnline(timeoutMs,
   isCancelled)`) before applying the backoff sleep. Platform bridges push real
   connectivity into the observer (`NWPathMonitor` on iOS, `ConnectivityManager`
   on Android, `navigator.onLine` on web).
2. **`DownloadManager::executeDownload`** drives the HTTP lane: counts attempts,
   consults `http.perStatusCode`, computes delay via
   `RetryPolicy::computeBackoffDelay(policy.http, attempt, statusCode)`, then sleeps
   on a shared condition variable so `cancel()` / `stop()` wakes it up.
3. **Retry events** (`scheduled`, `reconnectWaiting`, `reconnectResumed`,
   `reconnectTimeout`, `exhausted`) are emitted on every transition so your UI can
   show "Waiting for network…" / "Retrying in 4 s" spinners without guesswork.

#### Transport-lane decision matrix

`transport.maxRetries` is the **single bound** for transport-lane retries.
`transport.waitForReconnect` only controls whether the engine waits for an
`online` event between retries; it never disables retries on its own. To
disable the transport lane entirely, set `transport.enabled: false` or
`transport.maxRetries: 0`.

| `waitForReconnect` | observer wired? | runtime online? | behaviour                                         |
|--------------------|-----------------|-----------------|---------------------------------------------------|
| `true` (default)   | yes             | no (offline)    | wait for `online` (up to `reconnectWaitMs`) → backoff → retry |
| `true`             | yes             | yes             | backoff → retry                                   |
| `true`             | no              | n/a             | backoff → retry (no online-wait fallback)         |
| `false`            | n/a             | n/a             | backoff → retry (skip online-wait)                |

In every case the loop is bounded by `transport.maxRetries` (default `3`,
`-1` for unbounded). The backoff sleep between retries uses the transport
lane's own `backoff*` curve and prevents thundering on reconnect storms.

### Configuration shape

All platforms use the same field names (TypeScript style):

**`retry.transport`** - connectivity lane (ON by default):

| Field               | Type                                    | Default             |
|---------------------|-----------------------------------------|---------------------|
| `enabled`           | `boolean`                               | `true`              |
| `maxRetries`        | `number` (`-1` = unbounded, `0` = off)  | `3`                 |
| `waitForReconnect`  | `boolean`                               | `true`              |
| `reconnectWaitMs`   | `number` (ms, `-1` = unbounded)         | `-1`                |
| `backoff`           | `'fixed' \| 'exponential' \| 'linear'`  | `'exponential'`     |
| `backoffDelayMs`    | `number` (ms)                           | `1000`              |
| `maxBackoffDelayMs` | `number` (ms)                           | `60_000`            |
| `backoffJitter`     | `number` (0..1)                         | `0.2`               |

**`retry.http`** - HTTP-error lane (OFF by default - opt in):

| Field               | Type                                    | Default             |
|---------------------|-----------------------------------------|---------------------|
| `enabled`           | `boolean`                               | `false` (opt-in)    |
| `maxRetries`        | `number`                                | `3` (once enabled)  |
| `backoff`           | `'fixed' \| 'exponential' \| 'linear'`  | `'exponential'`     |
| `backoffDelayMs`    | `number` (ms)                           | `1000`              |
| `maxBackoffDelayMs` | `number` (ms)                           | `60_000`            |
| `backoffJitter`     | `number` (0..1)                         | `0.2`               |
| `perStatusCode`     | `Record<number, StatusCodeRetryConfig>` | `{}`                |

### Examples

Every field is shown **explicitly set to its default value** so you can see the
complete `RetryConfig` shape - copy a block and change only what you need. The
`transport` lane is ON by default; the `http` lane is OFF (opt in via
`http.enabled`). `perStatusCode` is shown commented-out to illustrate the
per-code override shape (`{ retry?, backoffMs?, maxRetries? }`, the same 3
fields on every binding).

<!-- docs:tabs -->

#### Web / JS

```ts
const cache = MediaCache.create({
  retry: {
    transport: {                   // connectivity lane - ON by default
      enabled: true,
      maxRetries: 3,               // -1 = unbounded, 0 = off
      waitForReconnect: true,      // park on the `online` event before retrying
      reconnectWaitMs: -1,         // ms; -1 = wait forever for reconnect
      backoff: 'exponential',      // 'fixed' | 'exponential' | 'linear'
      backoffDelayMs: 1000,        // base delay
      maxBackoffDelayMs: 60_000,   // ceiling per retry
      backoffJitter: 0.2,          // 0..1 - ±fraction added on top of backoff
    },
    http: {                        // HTTP-error lane - OFF by default (opt in)
      enabled: false,
      maxRetries: 3,               // budget once enabled
      backoff: 'exponential',
      backoffDelayMs: 1000,
      maxBackoffDelayMs: 60_000,
      backoffJitter: 0.2,
      // perStatusCode: {          // per-code overrides win over the lane defaults
      //   429: { retry: true, backoffMs: 5000, maxRetries: 10 },  // rate-limited - be patient
      //   403: { retry: true },                                   // often a stale signed URL - worth one retry
      //   500: { retry: false },                                  // don't hammer a broken origin
      // },
    },
  },
});

// Per-request override - sparse-merges per lane onto the cache policy.
// Here: opt just this one request into HTTP-error retries.
await cache.get(url, { retry: { http: { enabled: true, maxRetries: 2 } } });
```

#### React Native

The `RetryConfig` matches the web shape and `StatusCodeRetryConfig` is
the same 3-field override (`retry` / `backoffMs` / `maxRetries`) used by every
other binding - the C++ core only consumes those three keys per-status, so
fields like `backoff` or `backoffJitter` only make sense on the parent
`HttpRetryConfig`.

```ts
import { NativeMediaCache } from "media-cache-react-native";

await NativeMediaCache.create({
  name: "mediacache",
  retry: {
    transport: {                   // connectivity lane - ON by default
      enabled: true,
      maxRetries: 3,               // -1 = unbounded, 0 = off
      waitForReconnect: true,      // park on the `online` event before retrying
      reconnectWaitMs: -1,         // ms; -1 = wait forever for reconnect
      backoff: 'exponential',      // 'fixed' | 'exponential' | 'linear'
      backoffDelayMs: 1000,        // base delay
      maxBackoffDelayMs: 60_000,   // ceiling per retry
      backoffJitter: 0.2,          // 0..1 - ±fraction added on top of backoff
    },
    http: {                        // HTTP-error lane - OFF by default (opt in)
      enabled: false,
      maxRetries: 3,               // budget once enabled
      backoff: 'exponential',
      backoffDelayMs: 1000,
      maxBackoffDelayMs: 60_000,
      backoffJitter: 0.2,
      // perStatusCode: {          // per-code overrides win over the lane defaults
      //   "429": { retry: true, backoffMs: 5000, maxRetries: 10 },  // rate-limited - be patient
      //   "403": { retry: true },                                   // often a stale signed URL - worth one retry
      //   "500": { retry: false },                                  // don't hammer a broken origin
      // },
    },
  },
});

// Per-request override - sparse-merges per lane onto the cache policy.
// Here: opt just this one request into HTTP-error retries.
await cache.get(url, { retry: { http: { enabled: true, maxRetries: 2 } } });
```

#### Ionic / Capacitor

```typescript
import { NativeMediaCache } from 'media-cache-capacitor';

const cache = await NativeMediaCache.create({
  name: 'mediacache',
  retry: {
    transport: {                 // connectivity lane - ON by default
      enabled: true,
      maxRetries: 3,             // -1 = unbounded, 0 = off
      waitForReconnect: true,    // park on the `online` event before retrying
      reconnectWaitMs: -1,       // ms; -1 = wait forever for reconnect
      backoff: 'exponential',    // 'fixed' | 'exponential' | 'linear'
      backoffDelayMs: 1000,      // base delay
      maxBackoffDelayMs: 60_000, // ceiling per retry
      backoffJitter: 0.2,        // 0..1 - ±fraction added on top of backoff
    },
    http: {                      // HTTP-error lane - OFF by default (opt in)
      enabled: false,
      maxRetries: 3,             // budget once enabled
      backoff: 'exponential',
      backoffDelayMs: 1000,
      maxBackoffDelayMs: 60_000,
      backoffJitter: 0.2,
      // perStatusCode: {        // per-code overrides win over the lane defaults
      //   429: { retry: true, backoffMs: 5000, maxRetries: 10 },  // rate-limited - be patient
      //   403: { retry: true },                                   // often a stale signed URL - worth one retry
      //   500: { retry: false },                                  // don't hammer a broken origin
      // },
    },
  },
});

// Per-request override - sparse-merges per lane onto the cache policy.
// Here: opt just this one request into HTTP-error retries.
await cache.get(url, { retry: { http: { enabled: true, maxRetries: 2 } } });
```

#### Flutter

`StatusCodeRetryConfig` is the same 3-field override used by every other
binding (`retry`, `backoffMs`, `maxRetries`).

```dart
final cache = await MediaCache.create(CacheConfig(
  basePath: path,
  retry: RetryConfig(
    transport: TransportRetryConfig(    // connectivity lane - ON by default
      enabled: true,
      maxRetries: 3,                    // -1 = unbounded, 0 = off
      waitForReconnect: true,           // park on reconnect before retrying
      reconnectWaitMs: -1,              // ms; -1 = wait forever for reconnect
      backoff: RetryBackoff.exponential, // fixed | exponential | linear
      backoffDelayMs: 1000,             // base delay
      maxBackoffDelayMs: 60000,         // ceiling per retry
      backoffJitter: 0.2,               // 0..1 - ±fraction on top of backoff
    ),
    http: HttpRetryConfig(              // HTTP-error lane - OFF by default (opt in)
      enabled: false,
      maxRetries: 3,                    // budget once enabled
      backoff: RetryBackoff.exponential,
      backoffDelayMs: 1000,
      maxBackoffDelayMs: 60000,
      backoffJitter: 0.2,
      // perStatusCode: const {         // per-code overrides win over the lane defaults
      //   429: StatusCodeRetryConfig(retry: true, backoffMs: 5000, maxRetries: 10),
      //   403: StatusCodeRetryConfig(retry: true),
      //   500: StatusCodeRetryConfig(retry: false),
      // },
    ),
  ),
));

// Per-request override - sparse-merges per lane onto the cache policy.
// Here: opt just this one request into HTTP-error retries.
await cache.get(url, options: GetOptions(
  retry: RetryConfig(http: HttpRetryConfig(enabled: true, maxRetries: 2)),
));
```

#### iOS / Swift

```swift
let config = CacheConfig(
    retry: RetryConfig(
        transport: TransportRetryConfig(    // connectivity lane - ON by default
            enabled: true,
            maxRetries: 3,                  // -1 = unbounded, 0 = off
            waitForReconnect: true,         // park on reconnect before retrying
            reconnectWaitMs: -1,            // ms; -1 = wait forever for reconnect
            backoff: .exponential,          // .fixed | .exponential | .linear
            backoffDelayMs: 1000,           // base delay
            maxBackoffDelayMs: 60_000,      // ceiling per retry
            backoffJitter: 0.2              // 0..1 - ±fraction on top of backoff
        ),
        http: HttpRetryConfig(              // HTTP-error lane - OFF by default (opt in)
            enabled: false,
            maxRetries: 3,                  // budget once enabled
            backoff: .exponential,
            backoffDelayMs: 1000,
            maxBackoffDelayMs: 60_000,
            backoffJitter: 0.2
            // perStatusCode: [             // per-code overrides win over the lane defaults
            //     429: StatusCodeRetryConfig(retry: true, backoffMs: 5000, maxRetries: 10),
            //     403: StatusCodeRetryConfig(retry: true),
            //     500: StatusCodeRetryConfig(retry: false),
            // ]
        )
    )
)
let cache = MediaCache.create(config)

// Per-request override - sparse-merges per lane onto the cache policy.
// Here: opt just this one request into HTTP-error retries.
try cache.get(url, options: GetOptions(
    retry: RetryConfig(http: HttpRetryConfig(enabled: true, maxRetries: 2))
))
```

#### Android / Kotlin

```kotlin
val config = CacheConfig(
    retry = RetryConfig(
        transport = TransportRetryConfig(   // connectivity lane - ON by default
            enabled = true,
            maxRetries = 3,                 // -1 = unbounded, 0 = off
            waitForReconnect = true,        // park on reconnect before retrying
            reconnectWaitMs = -1,           // ms; -1 = wait forever for reconnect
            backoff = RetryBackoff.EXPONENTIAL,  // FIXED | EXPONENTIAL | LINEAR
            backoffDelayMs = 1000,          // base delay
            maxBackoffDelayMs = 60_000,     // ceiling per retry
            backoffJitter = 0.2,            // 0..1 - ±fraction on top of backoff
        ),
        http = HttpRetryConfig(             // HTTP-error lane - OFF by default (opt in)
            enabled = false,
            maxRetries = 3,                 // budget once enabled
            backoff = RetryBackoff.EXPONENTIAL,
            backoffDelayMs = 1000,
            maxBackoffDelayMs = 60_000,
            backoffJitter = 0.2,
            // perStatusCode = mapOf(       // per-code overrides win over the lane defaults
            //     429 to StatusCodeRetryConfig(retry = true, backoffMs = 5000, maxRetries = 10),
            //     403 to StatusCodeRetryConfig(retry = true),
            //     500 to StatusCodeRetryConfig(retry = false),
            // ),
        ),
    ),
)
val cache = MediaCache.create(context, config)

// Per-request override - sparse-merges per lane onto the cache policy.
// Here: opt just this one request into HTTP-error retries.
cache.get(url, GetOptions(retry = RetryConfig(http = HttpRetryConfig(enabled = true, maxRetries = 2))))
```

<!-- docs:/tabs -->

### Timeouts

`timeouts` bounds how long one network attempt may go without making progress.
It is set at the cache level (`CacheConfig.timeouts`) and per request
(`GetOptions.timeouts`, `stream`, prefetch items and video member stores).
Fields resolve one at a time: the request wins, then the cache config, then the
defaults. `0` or unset means "inherit".

| Field       | Default  | Bounds                                     |
|-------------|----------|--------------------------------------------|
| `connectMs` | `15000`  | TCP + TLS handshake                        |
| `stallMs`   | `30000`  | The longest gap between received bytes     |

There is no total-duration limit: a large file on a slow but steady connection
keeps downloading for as long as bytes keep arriving. A timed-out attempt is a
transport failure (`NetworkTimeoutError` on the web), so the `transport` retry
lane above decides whether it is retried. A cancelled request is still reported
as a cancellation, never as a timeout.

On the web the browser does not expose the handshake on its own, so the wait for
response headers is bounded by `connectMs + stallMs`, and each read of the body
after that has `stallMs`. Retries cover the wait for headers; a body that stalls
after the headers arrived fails the request with `NetworkTimeoutError`. A custom
`request` fetcher that only resolves once the whole body is in (some XHR
adapters) should call `init.onProgress`: each report counts as progress.

<!-- docs:tabs -->

#### Web / JS

```ts
const cache = MediaCache.create({
  timeouts: { connectMs: 10_000, stallMs: 20_000 },
});

// Per request: only `stallMs` changes, `connectMs` stays 10 s.
await cache.get(url, { timeouts: { stallMs: 60_000 } });
```

#### React Native

```ts
import { NativeMediaCache } from "media-cache-react-native";

const cache = await NativeMediaCache.create({
  name: "mediacache",
  timeouts: { connectMs: 10_000, stallMs: 20_000 },
});

await cache.get(url, { timeouts: { stallMs: 60_000 } });
```

#### Ionic / Capacitor

```typescript
import { NativeMediaCache } from 'media-cache-capacitor';

const cache = await NativeMediaCache.create({
  name: 'mediacache',
  timeouts: { connectMs: 10_000, stallMs: 20_000 },
});

await cache.get(url, { timeouts: { stallMs: 60_000 } });
```

#### Flutter

```dart
final cache = await MediaCache.create(CacheConfig(
  basePath: path,
  timeouts: const TransportTimeouts(connectMs: 10000, stallMs: 20000),
));

await cache.get(url, options: GetOptions(
  timeouts: const TransportTimeouts(stallMs: 60000),
));
```

#### iOS / Swift

```swift
let config = CacheConfig(
    timeouts: TransportTimeouts(connectMs: 10_000, stallMs: 20_000)
)

try cache.get(url, options: GetOptions(
    timeouts: TransportTimeouts(stallMs: 60_000)
))
```

#### Android / Kotlin

```kotlin
val config = CacheConfig(
    timeouts = TransportTimeouts(connectMs = 10_000, stallMs = 20_000),
)
val cache = MediaCache.create(context, config)

cache.get(url, GetOptions(timeouts = TransportTimeouts(stallMs = 60_000)))
```

<!-- docs:/tabs -->

### Retry events

Structured retry lifecycle signals (`scheduled`, `reconnectWaiting`,
`reconnectResumed`, `reconnectTimeout`, `exhausted`) are computed inside the
retry engine, but a **consumer-facing subscription API is not shipped yet** on
any platform. It's **planned** - see the `retry-events-surfacing-design.md`
design note for the audit and proposed shape.

> **Today (web/JS only):** you can detect *that* a retry happened - though not
> the structured lifecycle - via the standard event bus: `cache.on('downloadFailed', …)`
> fires once per scheduled retry attempt (and once on final failure).

---

## Negative Caching

Remembering that a fetch **failed**, so a permanently broken asset stops being
re-requested on every render. One `NegativeCacheConfig` at the cache level
(`CacheConfig.negativeCache`) or per request (`GetOptions.negativeCache`), and
it is **off until you turn it on**:

```ts
const cache = MediaCache.create({
  negativeCache: { enabled: true },
});
```

That one line is the whole opt-in. Every other field has a recommended default,
which is also why there is no boolean shorthand - the config is always an
object, matching `retry`.

### The problem it solves

A gallery renders 200 thumbnails. One URL 404s because the asset was deleted
last week. Without negative caching, every re-render, every scroll back, every
remount re-requests it: the cache has nothing stored, so it is a miss, so it
fetches, so it fails. The user sees a broken image either way - the only
difference is whether your origin also sees 4,000 requests for a file it
already told you does not exist.

Negative caching writes down the failure and answers subsequent requests from
that record instead of the network. The request never leaves.

### How it differs from retry

They look adjacent and are often confused, so it is worth being exact.
[Retry](#retry--network-reconnect) decides **how hard to try within one
request**; negative caching decides **when the asset may be tried again**.

|                  | Retry                                | Negative cache                          |
|------------------|--------------------------------------|-----------------------------------------|
| Scope            | One request, in flight               | Across requests, across app launches    |
| State lives in   | Memory, for the life of the call     | The index, on the entry (`entry.failure`) |
| Unit             | Attempts and backoff timers          | A suppression window and a clock         |
| Default          | Transport lane on, HTTP lane off     | Off entirely                            |

They compose **in series, not in competition**: a suppressed request never
reaches the retry machinery, because no request is made. Retry exhausts its
attempts first, and only the final terminal failure is what gets remembered.

### Why it is off by default

Suppression swallows errors, and in development you want to see them. A
mistyped URL that fails once and then silently returns the same failure for
five minutes is a genuinely confusing debugging experience. This is damage
control for production traffic, so it asks to be switched on:

```ts
MediaCache.create({
  negativeCache: { enabled: process.env.NODE_ENV === "production" },
});
```

### The recommended policy

Once enabled, the defaults are deliberately conservative, and they differ by
status because the statuses mean genuinely different things. A `404` is a
statement about the **asset**; a `503` is a statement about the **moment**; a
`403` is a statement about the **client**.

| Status                          | Remembered | After | Window   | Ceiling  | Why                                                        |
|---------------------------------|------------|-------|----------|----------|------------------------------------------------------------|
| `410`, `451`                    | yes        | 1     | 6 h      | 24 h     | The strongest "not coming back" the web has                |
| `400`, `404`, `405`, `414`, `415`, `501` | yes | 1     | 5 min    | 1 h      | Deterministic: the same request gets the same answer       |
| other `4xx`                     | yes        | 1     | 5 min    | 1 h      | An unlisted 4xx is wrong in the same way a 404 is          |
| `408`, `429`, all `5xx`         | yes        | 3     | 30 s     | 10 min   | Transient: three chances, then stop hammering              |
| `401`, `403`                    | **no**     | -     | -        | -        | About credentials, which can change invisibly from here    |
| transport failure (status `0`)  | **no**     | -     | -        | -        | About *your* network, not the asset                        |

The last two rows are the ones that matter most.

Remembering a `401` or `403` would mean an app that re-authenticates stays
broken: the credentials changed, the asset was always fine, and the record has
no way to know. Remembering a transport failure would be worse - a train tunnel
would poison the cache for every asset you touched while underground. Both are
`remember: false`, and both can be overridden if your deployment genuinely
differs (`transport: true`, or `perStatusCode: { 403: { remember: true } }`).

Windows **escalate**: each consecutive failure doubles the window (`backoff`,
default `'exponential'`) up to `maxTtlSeconds`, so a dead URL is retried at
5 min, 10, 20, 40, then hourly forever rather than every 5 minutes for eternity.

### The origin gets the last word

By default (`honorServerHeaders: true`) a `Retry-After` or `Cache-Control` on
the **error response** wins over any of the above. RFC 9111 already makes `404`
and `410` cacheable, so an origin with an opinion about its own errors should
beat a client-side default. `Cache-Control: no-store` on an error means "do not
remember this", and is honoured.

### Configuration shape

All platforms use the same field names (TypeScript style):

| Field                      | Type                                              | Default          |
|----------------------------|---------------------------------------------------|------------------|
| `enabled`                  | `boolean`                                         | `false`          |
| `consult`                  | `boolean`                                         | `true`           |
| `remember`                 | `boolean`                                         | `true`           |
| `after`                    | `number` (consecutive failures)                   | per status       |
| `ttlSeconds`               | `number`                                          | per status       |
| `maxTtlSeconds`            | `number`                                          | per status       |
| `backoff`                  | `'fixed' \| 'exponential' \| 'linear'`            | `'exponential'`  |
| `honorServerHeaders`       | `boolean`                                         | `true`           |
| `transport`                | `boolean`                                         | `false`          |
| `perStatusCode`            | `Record<number, StatusNegativeCacheConfig>`       | per status       |
| `maxEntries`               | `number`                                          | `2048`           |
| `retainAfterExpirySeconds` | `number`                                          | `3600`           |

`StatusNegativeCacheConfig` is a 4-field override (`remember`, `after`,
`ttlSeconds`, `maxTtlSeconds`) - the same four keys on every binding.

Two fields are non-obvious. `maxEntries` bounds an app that walks thousands of
dead URLs (2048 records is roughly 400 KB of index, evicted least-recent-first).
`retainAfterExpirySeconds` is why a record outlives its own window: dropping it
also drops `consecutive`, which would reset the escalation and hand a
chronically dead asset its full request budget back every hour.

### Rollout mode: count without suppressing

`consult: false` records and logs every failure but suppresses nothing. Turn it
on in production, watch `suppressedRequests` climb in your metrics for a day,
and only then let it actually suppress:

```ts
MediaCache.create({
  negativeCache: { enabled: true, consult: false },
});
```

### Examples

Every field is shown **explicitly set to its default value** so you can see the
complete `NegativeCacheConfig` shape - copy a block and change only what you
need. `perStatusCode` is shown commented-out to illustrate the per-code
override shape.

<!-- docs:tabs -->

#### Web / JS

```ts
const cache = MediaCache.create({
  negativeCache: {
    enabled: false,              // master switch - nothing happens until true
    consult: true,               // read records, i.e. actually suppress
    remember: true,              // write records
    // after / ttlSeconds / maxTtlSeconds default per status - see the table
    // above. Setting them here overrides every status at once.
    backoff: 'exponential',      // 'fixed' | 'exponential' | 'linear'
    honorServerHeaders: true,    // Retry-After / Cache-Control on the error wins
    transport: false,            // don't remember offline/DNS - that's your network
    maxEntries: 2048,            // ceiling on records, least-recent evicted first
    retainAfterExpirySeconds: 3600,  // keep the record (and its escalation) after the window
    // perStatusCode: {          // per-code overrides win over everything above
    //   403: { remember: true, ttlSeconds: 60 },  // if your 403s are about the asset
    //   503: { after: 5, ttlSeconds: 10 },        // a flaky origin you trust to recover
    //   404: { remember: false },                 // an origin that 404s while warming up
    // },
  },
});

// Per-request escape hatch - forces one request through an active window.
// This is what a "try again" button should send.
await cache.get(url, { negativeCache: { consult: false } });
```

#### React Native

`StatusNegativeCacheConfig` is the same 4-field override (`remember` / `after` /
`ttlSeconds` / `maxTtlSeconds`) used by every other binding.

```ts
import { NativeMediaCache } from "media-cache-react-native";

await NativeMediaCache.create({
  name: "mediacache",
  negativeCache: {
    enabled: false,              // master switch - nothing happens until true
    consult: true,               // read records, i.e. actually suppress
    remember: true,              // write records
    backoff: 'exponential',      // 'fixed' | 'exponential' | 'linear'
    honorServerHeaders: true,    // Retry-After / Cache-Control on the error wins
    transport: false,            // don't remember offline/DNS - that's your network
    maxEntries: 2048,
    retainAfterExpirySeconds: 3600,
    // perStatusCode: {
    //   "403": { remember: true, ttlSeconds: 60 },
    //   "503": { after: 5, ttlSeconds: 10 },
    // },
  },
});

// Per-request escape hatch - forces one request through an active window.
await cache.get(url, { negativeCache: { consult: false } });
```

#### Ionic / Capacitor

```typescript
import { NativeMediaCache } from 'media-cache-capacitor';

const cache = await NativeMediaCache.create({
  name: 'mediacache',
  negativeCache: {
    enabled: false,            // master switch - nothing happens until true
    consult: true,             // read records, i.e. actually suppress
    remember: true,            // write records
    backoff: 'exponential',    // 'fixed' | 'exponential' | 'linear'
    honorServerHeaders: true,  // Retry-After / Cache-Control on the error wins
    transport: false,          // don't remember offline/DNS - that's your network
    maxEntries: 2048,
    retainAfterExpirySeconds: 3600,
    // perStatusCode: {
    //   403: { remember: true, ttlSeconds: 60 },
    //   503: { after: 5, ttlSeconds: 10 },
    // },
  },
});

// Per-request escape hatch - forces one request through an active window.
await cache.get(url, { negativeCache: { consult: false } });
```

#### Flutter

```dart
final cache = await MediaCache.create(CacheConfig(
  basePath: path,
  negativeCache: NegativeCacheConfig(
    enabled: false,                     // master switch - nothing until true
    consult: true,                      // read records, i.e. actually suppress
    remember: true,                     // write records
    backoff: RetryBackoff.exponential,  // fixed | exponential | linear
    honorServerHeaders: true,           // Retry-After / Cache-Control wins
    transport: false,                   // don't remember offline/DNS
    maxEntries: 2048,
    retainAfterExpirySeconds: 3600,
    // perStatusCode: const {
    //   403: StatusNegativeCacheConfig(remember: true, ttlSeconds: 60),
    //   503: StatusNegativeCacheConfig(after: 5, ttlSeconds: 10),
    // },
  ),
));

// Per-request escape hatch - forces one request through an active window.
await cache.get(url, options: GetOptions(
  negativeCache: NegativeCacheConfig(consult: false),
));
```

#### iOS / Swift

```swift
let config = CacheConfig(
    negativeCache: NegativeCacheConfig(
        enabled: false,             // master switch - nothing until true
        consult: true,              // read records, i.e. actually suppress
        remember: true,             // write records
        backoff: .exponential,      // .fixed | .exponential | .linear
        honorServerHeaders: true,   // Retry-After / Cache-Control wins
        transport: false,           // don't remember offline/DNS
        maxEntries: 2048,
        retainAfterExpirySeconds: 3600
        // perStatusCode: [
        //     403: StatusNegativeCacheConfig(remember: true, ttlSeconds: 60),
        //     503: StatusNegativeCacheConfig(after: 5, ttlSeconds: 10),
        // ]
    )
)
let cache = MediaCache.create(config)

// Per-request escape hatch - forces one request through an active window.
try cache.get(url, options: GetOptions(
    negativeCache: NegativeCacheConfig(consult: false)
))
```

#### Android / Kotlin

```kotlin
val config = CacheConfig(
    negativeCache = NegativeCacheConfig(
        enabled = false,            // master switch - nothing until true
        consult = true,             // read records, i.e. actually suppress
        remember = true,            // write records
        backoff = RetryBackoff.EXPONENTIAL,  // FIXED | EXPONENTIAL | LINEAR
        honorServerHeaders = true,  // Retry-After / Cache-Control wins
        transport = false,          // don't remember offline/DNS
        maxEntries = 2048,
        retainAfterExpirySeconds = 3600,
        // perStatusCode = mapOf(
        //     403 to StatusNegativeCacheConfig(remember = true, ttlSeconds = 60),
        //     503 to StatusNegativeCacheConfig(after = 5, ttlSeconds = 10),
        // ),
    ),
)
val cache = MediaCache.create(context, config)

// Per-request escape hatch - forces one request through an active window.
cache.get(url, GetOptions(negativeCache = NegativeCacheConfig(consult = false)))
```

#### C++

The C ABI takes the policy as a JSON string, the same way it takes `retry`:

```cpp
mc_config_t cfg{};
cfg.base_path = "/var/cache/media";
cfg.negative_cache_json = R"({
  "enabled": true,
  "consult": true,
  "remember": true,
  "backoff": "exponential",
  "honorServerHeaders": true,
  "transport": false,
  "maxEntries": 2048,
  "retainAfterExpirySeconds": 3600,
  "perStatusCode": {
    "403": { "remember": true, "ttlSeconds": 60 },
    "503": { "after": 5, "ttlSeconds": 10 }
  }
})";
mc_cache_t cache = mc_create(&cfg);

// Per-request escape hatch - forces one request through an active window.
mc_get_options_t opts{};
opts.negative_cache_json = R"({ "consult": false })";
mc_get_result_t r = mc_get(cache, url, &opts);
```

Using the C++ API directly instead of the C ABI, `CacheConfig::negativeCache`
is a `NegativeCachePolicy` struct with the same field names.

<!-- docs:/tabs -->

### Reading and clearing failures

Suppression is invisible by construction - no request leaves, no server answers
- so a UI has no way to explain itself unless you ask. Three methods, on every
binding:

```ts
// What is known about this asset's failures, or null if nothing is.
// `getFailureSync(url)` is the same read for a web render pass that cannot
// await; every binding has the async one.
const failure = await cache.getFailure(url);
if (failure) {
  const retryAt = new Date(failure.suppressUntil);
  // → "Unavailable - retrying at 14:32" beats a broken image icon
}

// Forget this asset's failures - the escape hatch behind a "try again" button.
// Resolves false when there was no record.
await cache.clearFailure(url);

// Forget every record. Resolves the number dropped.
const dropped = await cache.clearFailures();
```

A `FailureRecord` carries `status` (`0` for a transport failure), `errorCode`,
`reason`, `firstFailedAt`, `lastFailedAt`, `consecutive`, `suppressUntil` and
`suppressedHits`. `suppressUntil` is `0` while a failure is being *counted* but
not yet suppressed - the status has an `after` threshold that has not been
reached yet.

`invalidate()` and `clear()` also drop records, since forgetting an entry means
forgetting all of it.

An asset can have **both bytes and a failure**: a cached image whose
revalidation now `500`s keeps being served under
[`staleIfError`](#ttl--cache-headers) while the origin is spared. The failure is
an annotation on the entry (`entry.failure`), not an entry of its own.

### What a suppressed request looks like

It throws, with a stable error code, so you can tell "we did not even ask" from
"the request failed":

```ts
import { SuppressedRequestError } from 'media-cache';

try {
  await cache.get(url);
} catch (err) {
  if (err instanceof SuppressedRequestError) {
    // No request was made. err.status is the remembered HTTP status,
    // err.retryAt is when the asset will next be probed, and
    // err.consecutive is how many failures got it here.
  }
}
```

The code is `REQUEST_SUPPRESSED` on every platform. Kotlin and Dart expose it
as `MediaCacheException.isSuppressed`; Swift throws
`MediaCacheError.suppressed(cacheKey:message:)`, a distinct case from `.getFailed`
because retrying it immediately will just be suppressed again.

### Metrics and events

Two counters land on `metrics()` on every platform:

| Metric               | Meaning                                                  |
|----------------------|----------------------------------------------------------|
| `suppressedRequests` | Requests answered from a record rather than the network - the headline number, i.e. how many origin requests it saved |
| `activeFailures`     | Records currently inside their suppression window        |

Three events join the [event bus](#event-system):

| Event                | Fires when                                                    | Payload beyond `cacheKey` |
|----------------------|---------------------------------------------------------------|----------------------|
| `fetchSuppressed`    | A request was answered from a record                          | `httpStatus`, `suppressUntil`, `consecutiveFailures` |
| `failureRemembered`  | A failure was written, or its window extended by another one  | `httpStatus`, `suppressUntil`, `consecutiveFailures` |
| `failureCleared`     | A record was dropped, manually or because a probe succeeded   | `suppressedHits` (web only - see [event types](#all-21-event-types)) |

The native SDKs add `reason`, the failure's discriminant, which their flat
event struct already carries. Note the field names are the *event's*, not the
record's: a `FailureRecord` calls the same two values `status` and
`consecutive` on every platform, and that is the shape `getFailure()` returns.

```ts
cache.on('fetchSuppressed', (e) => {
  console.log(`${e.cacheKey} suppressed until ${new Date(e.suppressUntil)}`);
});
```

`fetchSuppressed` can be chatty in exactly the pathology it exists for - once
per render for a broken thumbnail - so throttle it if you are logging:
`cache.on('fetchSuppressed', handler, { everyMs: 1000 })`.

### Not yet

**Service Worker interception is not wired.** With a service worker in front of
the cache, a suppressed asset is suppressed at the `cache.get()` layer but a
plain `<img src>` still reaches the network, because the worker's `fetch`
handler does not consult failure records yet. Explicit `get()` calls are
suppressed on every platform including web; implicit `<img>`/`<video>` requests
routed through the worker are not.

**Streaming members are out of scope.** A video's segments and byte ranges are
not individually remembered - the parent entry is, so a video whose manifest
404s is suppressed, but a single dead segment inside a working manifest is not.

---

## Networking & HTTP Adapters

MediaCache never hard-wires an HTTP client. Each core exposes one injection
point:

- **JS core** - the `request` config option: any `(url, init?) => Promise<Response>`
  function (defaults to `globalThis.fetch`).
- **C++ core** - the `PlatformHttp` interface: `URLSessionPlatformHttp` on
  iOS/macOS and `OkHttpPlatformHttp` on Android are built into the SDKs
  (streaming delegates, no full-response buffering); desktop hosts provide
  their own (e.g. cURL). See [PlatformHttp Interface](#platformhttp-interface).

### Avoid double-caching: disable other caches

MediaCache *is* the disk + network cache. Any layer beneath or beside it that
also stores bytes gives you two copies of every file, two independent expiry
policies, and misleading hit/miss metrics - and the other cache can hand
MediaCache a stale body that then gets stored as though it were fresh.

The rule is the same for every layer: **leave its in-memory cache alone** -
decoded bitmaps and parsed manifests are complementary, not duplicated bytes -
**and turn off its disk / network cache.**

#### HTTP clients

**Using the SDKs? Nothing to do** - the bundled implementations already opt out:

- **iOS / macOS** - the shared session *and* every per-call streaming session set
  `URLCache = nil` plus `requestCachePolicy =
  NSURLRequestReloadIgnoringLocalCacheData`, so `NSURLSession` never reads or
  writes its own cache.
- **Android** - the `OkHttpClient` is built without a `Cache`, and OkHttp
  installs no response cache unless you supply one.
- **JS core (browser, Node)** - the default fetcher sends
  `cache: 'no-store'`, so the browser's HTTP cache neither answers MediaCache's
  requests nor keeps a second copy. Under React Native the mode is left unset,
  because React Native's `fetch` polyfill implements `no-store` by appending
  `_=<timestamp>` to the URL, which breaks signed URLs.

**Bringing your own HTTP layer** - a custom `PlatformHttp`, your own
`request` fetcher, or a pre-configured client handed to the SDK - turn its cache
off explicitly:

| Layer | How to disable |
|---|---|
| `NSURLSession` | `config.URLCache = nil` and `config.requestCachePolicy = .reloadIgnoringLocalCacheData` |
| `OkHttp` | don't call `.cache(…)` on the builder (no cache is the default) - remove it if present |
| `fetch` / Axios / ky (JS `request`) | pass `cache: 'no-store'` in the `RequestInit` (not under React Native - see above) |
| cURL or another custom `PlatformHttp` | disable any on-disk response cache |

Also don't add your own `If-None-Match` / `If-Modified-Since` headers: MediaCache
stores each entry's validators and sends them itself when a strategy
revalidates, so a second layer doing the same will fight it.

#### Image libraries

The same applies when MediaCache sits underneath an image loader: it *is* that
library's disk + network layer, so the library's own **disk** cache has to be
off, or every image is stored twice - once by MediaCache, and again re-encoded
by the library. Keep its **memory** cache on; that division of labour is the
whole point of [Third-Party Image Library
Integration](#third-party-image-library-integration).

| Library | Disable its disk cache with |
|---|---|
| **Glide** (Android) | `.diskCacheStrategy(DiskCacheStrategy.NONE)` on the request |
| **Coil** (Android) | `.diskCachePolicy(CachePolicy.DISABLED)` on the `ImageRequest` |
| **Kingfisher** (iOS) | `.cacheMemoryOnly` in the options |
| **SDWebImage** (iOS) | store memory-only - disable `SDImageCache` disk storage |
| anything else | disable its disk / file cache; leave its memory cache enabled |

Because MediaCache hands the library a local file, the library never performs the
network fetch at all - so its *network* cache is moot, but its *disk* cache would
still write a redundant re-encoded copy. And if you hand Glide or Coil a
pre-configured `OkHttpClient`, make sure that client has no `Cache` either, for
the same reason as above.

#### Video players

Nothing to disable, but worth knowing why: on Android, `MediaCacheDataSource`
*replaces* ExoPlayer's `DataSource`, so every byte the player reads already
flows through the C++ core - don't additionally wrap it in ExoPlayer's
`CacheDataSource` / `SimpleCache`. The iOS path is equivalent via
`AVAssetResourceLoaderDelegate`. See [Native Video Playback - DataSource &
Resource Loader](#native-video-playback-datasource--resource-loader).

The rest of this section covers the JS core's `request` fetcher.

### The Fetcher interface

```typescript
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
```

Any function matching the standard `fetch` signature works. The library passes
`RequestInit` options (headers, abort `signal`, method) and expects a standard
`Response` back. If your HTTP library doesn't return `Response` objects
natively, wrap it to construct one.

### Default fetch + headers

If you don't provide `request`, `globalThis.fetch` is used. The `headers`
config option adds default headers to every request; per-request headers merge
on top via `cache.get(url, { headers })`:

```typescript
const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter(),
  headers: {
    Authorization: "Bearer my-token",
    "X-App-Version": "2.1.0",
  },
});
```

<!-- docs:platforms js -->

### axios

```typescript
import axios from "axios";

const api = axios.create({
  baseURL: "https://cdn.example.com",
  headers: { Authorization: "Bearer my-token" },
  timeout: 30000,
});

const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter(),
  request: async (url, init) => {
    const response = await api.get(url, {
      headers: init?.headers
        ? Object.fromEntries(new Headers(init.headers).entries())
        : undefined,
      signal: init?.signal,
      responseType: "arraybuffer",   // binary data must stay binary
    });
    return new Response(response.data, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(
        typeof response.headers?.toJSON === "function"
          ? response.headers.toJSON()
          : response.headers
      ),
    });
  },
});
```

Axios interceptors (auth refresh, logging) still fire; `init?.signal` passes
through for cancellation.

### ky

```typescript
import ky from "ky";

const api = ky.create({
  prefixUrl: "https://cdn.example.com",
  headers: { Authorization: "Bearer my-token" },
});

const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter(),
  request: (url, init) => api.get(url, { headers: init?.headers, signal: init?.signal }),
});
```

ky returns a standard `Response` - no wrapping needed. If you use both ky's
retry and MediaCache's [retry](#retry--network-reconnect), disable one to
avoid double-retrying.

<!-- docs:/platforms -->

### Dynamic auth headers

When tokens rotate (refresh flows), inject them per request - this pattern
works with any HTTP library:

```typescript
const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter(),
  request: async (url, init) => {
    const token = await getLatestAuthToken();   // your auth logic
    return fetch(url, {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init?.headers).entries()),
        Authorization: `Bearer ${token}`,
      },
    });
  },
});
```

### Cookies and sessions

Cookies work the way they do everywhere else in your app, because MediaCache
deliberately does not get involved: the cache keeps no jar of its own, and the
platform's HTTP stack - the one your other requests already use - stores what
`Set-Cookie` returns and presents it on the next request to that host.

That means a session established anywhere in the app is one cache requests
already have. Log in through a WebView, your own HTTP client, or a `get()` that
happens to hit the login endpoint, and the cookie is in place for the media
fetches that follow, including background revalidation and range requests.

| Platform | Where the cookies live |
|---|---|
| Apple (iOS / macOS) | `HTTPCookieStorage`, shared with the rest of the app |
| Android | The WebView cookie store, shared with `WKWebView`'s counterpart, React Native's `fetch`, and anything else using it |
| Web | The browser's jar, subject to `credentials`: `"include"` for cross-origin, `"same-origin"` otherwise. Capacitor's `cookies: true` sets `"include"` for you; RN's web backend takes `credentials` directly. Note that `"include"` also requires the origin to answer with `Access-Control-Allow-Credentials: true` and a concrete `Access-Control-Allow-Origin` - a wildcard makes the browser reject the response, which is why neither binding turns it on by default on web |
| C++ core (curl) | Not handled - desktop builds on the curl adapter send no cookies unless you pass the header |

One exception to "anywhere in the app": Flutter. Cache requests use the platform
stores above like everywhere else, but Dart's own `HttpClient` does not - it
keeps cookies inside the Dart VM, where OkHttp and `URLSession` cannot see them.
`MediaCache.create` joins the two for you, so a `package:http` or dio login is a
cache session too;
[Flutter: sharing the session with Dart](#flutter-sharing-the-session-with-dart)
below describes what it installs, and how to take it back.

Turn the whole thing off with `cookies: false` on the cache config, for a cache
that must never present ambient credentials - a public CDN origin, say, where a
stray session cookie fragments the edge cache or ends up in its logs:

```typescript
const cache = MediaCache.create({ name: "public-assets", cookies: false });
```

You can always send one explicitly instead, which wins over whatever the store
holds for that request - on every platform except the browser, where `Cookie`
is a forbidden header name and `fetch` drops it silently, so a web build has to
go through the store:

```typescript
const media = await cache.get(url, {
  headers: { Cookie: `sid=${session.id}` },
});
```

Two things to know before you rely on either. A credential passed as a header is
persisted with the entry so it can be replayed on revalidation - see
[Signed URLs](#signed-urls--custom-cache-keys) for the alternative when you would
rather not store one. And cookies play no part in the cache key: an asset cached
while one user's session was active is served to the next user from cache without
a request. If entries are per-user, put the identity in the key with `cacheKey`.

<!-- docs:platforms flutter -->

#### Flutter: sharing the session with Dart

React Native's `fetch` *is* OkHttp on Android and `URLSession` on iOS, and
Capacitor bridges the WebView's cookies into both, so in those SDKs a login
anywhere in the app is already presented on cache requests. Dart is the
exception: `dart:io`'s `HttpClient` - and therefore `package:http` and dio -
keeps cookies in the VM, where the cache's client cannot reach them.

**You don't have to do anything about it.** Creating the cache installs the
bridge, so a login through whatever HTTP client the app already uses is a
session the cache has too:

```dart
import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:media_cache/media_cache.dart';
import 'package:path_provider/path_provider.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();

  final dir = await getTemporaryDirectory();
  final cache = await MediaCache.create(
    CacheConfig(basePath: '${dir.path}/media-cache'),
  );

  runApp(MyApp(cache: cache));
}

/// An ordinary package:http login - nothing here knows about the cache.
Future<CachedMedia?> signIn(MediaCache cache, String email, String pass) async {
  await http.post(
    Uri.parse('https://api.example.com/login'),
    body: {'email': email, 'password': pass},
  );

  // The session cookie that login just set is presented by this request.
  return cache.get('https://api.example.com/me/avatar.jpg');
}
```

Behind that: `MediaCache.create` installs a global
[`HttpOverrides`](https://api.dart.dev/dart-io/HttpOverrides-class.html) that
puts the cache's cookies on outgoing `dart:io` requests and hands their
`Set-Cookie` responses back before your code sees them. `await login()` followed
immediately by `cache.get(...)` is safe: the hand-off completes inside
`close()`, not after it. `cache.dispose()` removes the bridge again, and an
override the app or another package had already installed is delegated to rather
than replaced.

Two reasons you might not want a global. It touches every `dart:io` request the
app makes, including ones to hosts the cache never sees, and each costs a
platform channel round trip. Opt out with `shareDartCookies: false` and either
scope the bridge to the origins that matter, or hand cookies over yourself -
both come from the same `package:media_cache/media_cache.dart` import as
everything else:

```dart
final cache = await MediaCache.create(
  CacheConfig(basePath: path, shareDartCookies: false),
);

// scoped: identical behaviour, one origin
MediaCacheHttpOverrides.install(
  cache.cookies,
  shouldSync: (url) => url.host == 'api.example.com',
);

// or by hand, once per login - no override installed at all
final response = await http.post(loginUri, body: credentials);
await cache.cookies.storeFromHeaders(loginUri, response.headers['set-cookie']);

// and the other direction, if your own client needs the cache's session
final header = await cache.cookies.load(mediaUri);
```

Three limits worth knowing. A request that already carries a `Cookie` header is
left untouched, because naming a cookie is a decision. A `Set-Cookie` issued on
a redirect hop that `dart:io` followed internally cannot be seen - log in with
`followRedirects: false` if your origin sets the session on a 302. And on
desktop, or on a cache created with `cookies: false`, there is no shared store to
join: nothing is installed, and `cache.cookies` throws
`CookieSharingUnavailableError` rather than pretending, since curl has no store
to share and an opted-out cache should not become a back door into the app
session. `cache.cookies.available` answers that question up front.

<!-- docs:/platforms -->

<!-- docs:platforms react-native electron -->

### React Native & Node

React Native's global `fetch` works out of the box - no config needed; wrap it
as above for auth. Node.js 18+ (and Electron 25+) also ship a global `fetch`
via undici; on older Node pass `request: fetch` from `node-fetch` or `undici`
explicitly:

```typescript
import { MediaCache } from "media-cache";
import { FilesystemStorageAdapter } from "media-cache/node";

const cache = MediaCache.create({
  storage: new FilesystemStorageAdapter({ directory: "/tmp/media-cache" }),
  // request: fetch,   // only needed on Node < 18
});
```

<!-- docs:/platforms -->

### Adapter rules of thumb

1. **One fetcher per cache instance** - different networking for different
   caches means separate `MediaCache` calls.
2. **Pass the `Range` header through** - resumable downloads and streaming
   depend on it; don't strip or override `init.headers`.
3. **Pass `init?.signal` through** - it powers cancellation and timeouts.
4. **Return raw binary** - the body must be the raw bytes
   (`responseType: "arraybuffer"` on axios and friends), never parsed JSON.
5. **Return non-ok `Response`s, don't throw** - MediaCache needs the status
   code for its [retry](#retry--network-reconnect) and error handling; only
   transport-level failures should reject.

---

## Cache Invalidation

Four ways to remove or refresh entries, on every platform: **by key**, **by a
known set of keys**, **by tag**, and **everything at once** - plus
[`revalidate()`](#revalidating-an-entry) to fetch the latest version of one
entry right now. Invalidation is unconditional - unlike eviction it ignores TTL,
pinning, and policy scoring; if you name an entry, it goes.

| Operation | What it does | Platforms |
|---|---|---|
| `invalidate(cacheKey)` | Delete one entry (bytes + index record). With `{ mode: "soft" }` the entry is marked stale instead of deleted, so the next `get()` revalidates while stale-while-revalidate can still serve it. `invalidateMany` and `invalidateByTag` take the same mode. | All |
| `invalidateMany(cacheKeys)` | Delete a known set of keys in one call. Returns how many of them had an entry, so a list built from stale state tells you what was actually there. | All |
| `invalidateByTag(tag)` | Delete every entry carrying the tag (assigned via the per-request `tags` option). Returns the number of entries removed. | All |
| `delete(cacheKey)` / `deleteMany(cacheKeys)` | Aliases of `invalidate` / `invalidateMany` that discard the count. | JS core |
| `clear()` | Delete everything - bytes, index, stats. | All |
| `revalidate(cacheKey, { force })` | Fetch the most recent version of one entry now, whatever its strategy or TTL - see [Revalidating an entry](#revalidating-an-entry). Also on the handle as `handle.revalidate()`. | All |

<!-- docs:tabs fences -->

```typescript
// Web / JS - hard delete, soft (revalidate) delete, batch, tag, all
await cache.invalidate("https://cdn.example.com/image.jpg");
await cache.invalidate("https://cdn.example.com/config.json", { mode: "soft" });
const gone = await cache.invalidateMany(staleCacheKeys);       // → keys that were there
const n = await cache.invalidateByTag("user-avatars");   // → entries removed
await cache.clear();

const r = await cache.revalidate("https://cdn.example.com/config.json");
if (r.status === "updated") render(r.entry);
await cache.revalidate("https://cdn.example.com/config.json", { force: true });  // skip ETag / Last-Modified
```

```swift
// iOS
cache.invalidate("https://cdn.example.com/image.jpg")
cache.invalidate("https://cdn.example.com/config.json", mode: .soft)
let gone = cache.invalidateMany(staleCacheKeys)
let n = cache.invalidateByTag("user-avatars")
cache.clear()

let r = await cache.revalidate("https://cdn.example.com/config.json")
if r.status == .updated, let entry = r.entry { render(entry) }
_ = await cache.revalidate("https://cdn.example.com/config.json", force: true)
```

```kotlin
// Android
cache.invalidate("https://cdn.example.com/image.jpg")
cache.invalidate("https://cdn.example.com/config.json", InvalidationMode.SOFT)
val gone = cache.invalidateMany(staleCacheKeys)
val n = cache.invalidateByTag("user-avatars")
cache.clear()

val r = cache.revalidate("https://cdn.example.com/config.json")   // suspend; revalidateBlocking() off a coroutine
if (r.status == RevalidateStatus.UPDATED) render(r.entry!!)
cache.revalidate("https://cdn.example.com/config.json", force = true)
```

```dart
// Flutter
await cache.invalidate('https://cdn.example.com/image.jpg');
await cache.invalidate('https://cdn.example.com/config.json', mode: InvalidationMode.soft);
final gone = await cache.invalidateMany(staleCacheKeys);
final n = await cache.invalidateByTag('user-avatars');
await cache.clear();

final r = await cache.revalidate('https://cdn.example.com/config.json');
if (r.status == RevalidateStatus.updated) render(r.entry!);
await cache.revalidate('https://cdn.example.com/config.json', force: true);
```

```typescript
// Ionic / Capacitor
await cache.invalidate('image.jpg');
await cache.invalidate('config.json', { mode: 'soft' });
await cache.invalidateMany(staleCacheKeys);
await cache.invalidateByTag('user-avatars');
await cache.clear();

const r = await cache.revalidate('config.json');
if (r.status === 'updated') render(r.entry);
await cache.revalidate('config.json', { force: true });
```

<!-- docs:/tabs -->

**Tag your writes, invalidate your reads.** Tags are the workhorse here: tag
every request belonging to a user/session/screen (`tags: ["user-123"]`), then
one `invalidateByTag("user-123")` on logout removes exactly that slice of the
cache - no key bookkeeping.

**Observability:** each invalidation emits a `cacheInvalidated` event (with the
`mode`), and `clear()` emits `cacheCleared` - subscribe via the
[Event System](#event-system) to keep UI or state stores in sync.

### Revalidating an entry

`revalidate(cacheKey)` fetches the most recent version of a cached entry now,
whatever its strategy or TTL - for a "pull to refresh", or after a push message
says the content changed. It goes back to the entry's original URL with the
request options it was stored with:

- **The entry has an ETag or Last-Modified:** a conditional request. A `304`
  renews the entry's freshness and keeps the bytes (`not-modified`); a `200`
  replaces them (`updated`).
- **It has neither:** the whole body is downloaded again.
- **`force: true`:** skip the conditional request and always download.

The result is an answer, not an exception - a failed fetch comes back as a
status, the same shape on every platform:

| `status` | Meaning | Also carries |
|---|---|---|
| `updated` | The origin sent a new body; it replaced the cached one. | `entry` |
| `not-modified` | `304`: the cached bytes stand and their freshness was renewed. | `entry` |
| `failed` | No entry (`ENTRY_NOT_FOUND`), no source URL (`NO_SOURCE_URL`), a [suppressed](#negative-caching) URL, or the fetch failed. The old bytes are kept, unless a new body broke off mid-download - that drops the entry, as a failed `get()` refetch does. | `error`, `errorCode` |
| `unsupported` | A partial, video or composite entry (or a member of one); nothing was fetched and the entry is unchanged. | `reason`: `partial`, `video`, `composite` or `member` |

`cache-only` entries are revalidated too - an explicit call is the one time
they go to the network. A `revalidate()` for a key that already has a request in
flight joins it rather than starting a second download. `updated` and
`not-modified` both emit `entryRevalidated`.

`handle.revalidate()` does the same for the handle's own entry, after the
handle's request has settled. A JS core handle then moves its `src` to the new
bytes, and `onChange` / `bind()` targets see it; on native the file is rewritten
in place, so the handle's `src` stays valid as it is. In the JS core,
`{ signal }` cancels the fetch.

For *policy-driven* removal (size budgets, TTL expiry, decay), see
[Eviction & Expiry](#eviction--expiry) - invalidation and eviction share the
delete machinery but are triggered differently. To refresh a signed URL rather
than the cached bytes, nothing is needed - the resolver re-mints automatically
on expiry or `403` (see [Signed URLs & Custom Cache Keys](#signed-urls--custom-cache-keys)).

---

## Logging & Error Handling

A library does not own the host's output. MediaCache emits **structured
records** - a level, a stable event name, and a bag of typed fields - and lets
the app decide where they go and how loud. The default level is `warn`, so a
cache that is working is silent; nothing is written anywhere you did not ask
for.

The same three-part shape exists on every platform, so a team that learns it
once carries it across all of them:

```
log(level, event, context)
      │      │        └── structured fields: cacheKey, bytes, durationMs, httpStatus, error…
      │      └─────────── stable low-cardinality name: "download.failed", "cache.hit"
      └────────────────── trace | debug | info | warn | error
                          (`silent` is a threshold you set, never a record you get)
```

### Levels

| Level | What lives here |
|---|---|
| `trace` | Per-chunk and per-read events - `download.progress`, `video.window_extended`. High frequency; native keeps these on its own side unless you ask otherwise. |
| `debug` | The normal life of a request: `cache.hit`, `download.start`, `eviction.run`. What you turn on to answer "what did it actually do?". |
| `info` | Milestones worth one line each: `lifecycle.created`, `index.loaded`, `video.proxy_started`. |
| `warn` | **Default.** Something went wrong and was recovered: `cache.stale_served`, `download.retry`, `signed_url.expired`, `config.option_downgraded`. |
| `error` | Something went wrong and was not recovered: `download.failed`, `storage.write_failed`, `listener.threw`. |
| `silent` | Emit nothing at all. A threshold only - it is the one level `logLevel` accepts that no record can ever carry, which is why the sink signature is typed against the five above it. |

### A record is an event, not a sentence

Event names come from a single registry - `logging/vocabulary.json` - from
which the constants for every language are generated, so the same failure is
called `download.failed` in TypeScript, Kotlin, Swift, Dart and C++. Names are
low-cardinality on purpose: they are what you group by and alert on, while the
human wording stays free to change. 74 events across 15 subsystems:

| Subsystem | Events cover |
|---|---|
| `lifecycle` `config` | Cache created, destroyed, config rejected or quietly downgraded |
| `cache` | Hit, miss, stored, expired, invalidated, stale-served |
| `download` | Start, progress, complete, failed, retry, offline, deduped, cancelled |
| `revalidate` `http` `signed_url` | 304s, range support, signed-URL resolution and expiry |
| `storage` `index` `eviction` | Writes, reads, corruption, pressure, index flush/sync, eviction passes |
| `video` | Sessions, windows, seeks, segments, the HLS proxy |
| `plugin` `listener` `api` `bridge` | App-supplied code that threw, misused API, failed boundary calls |

Fields are typed and named from the same registry (`cacheKey`, `url`, `bytes`,
`durationMs`, `httpStatus`, `attempt`, `errorCode`, …), so they arrive at your
aggregator as queryable columns rather than text to regex.

Every event, its default level and the fields it carries are listed in the
[Log Event Reference](logging/EVENTS.md) - generated from the registry, so it
cannot fall behind the code.

### Installing a sink

One method to implement, everywhere. Note the level goes on the **cache**, not
the sink: MediaCache checks it before building any context, so a `trace` call
under a `warn` cache costs a comparison.

<!-- docs:tabs fences -->

```typescript
// Web / JS - anything with a log method works; here, pino
import pino from "pino";
const pinoLogger = pino();

const cache = MediaCache.create({
  logLevel: "debug",
  logger: {
    log: (level, event, context) => pinoLogger[level]({ event, ...context }),
  },
});
```

```swift
// iOS - MediaCacheKit. Omit `logger` and records go to os_log under "dev.mediacache".
struct SentryLogger: MediaCacheLogger {
    func log(level: LogLevel, event: String, context: [String: Any]) {
        let crumb = Breadcrumb(level: level.sentryLevel, category: "mediacache")
        crumb.message = event
        crumb.data = context
        SentrySDK.addBreadcrumb(crumb)
    }
}

let cache = MediaCache.create(CacheConfig(
    logLevel: .debug,
    logger: SentryLogger()
))
```

```kotlin
// Android - a fun interface, so a Timber adapter is a lambda.
// Omit `logger` and records go to logcat under the "MediaCache" tag.
val cache = MediaCache.create(context, CacheConfig(
    logLevel = LogLevel.DEBUG,
    logger = MediaCacheLogger { level, event, context ->
        Timber.log(level.toAndroidPriority(), "%s %s", event, context)
    },
))
```

```dart
// Flutter - a function typedef. Omit `logger` for dart:developer's log().
final cache = await MediaCache.create(CacheConfig(
  logLevel: LogLevel.debug,
  logger: (level, event, context) =>
      myLogger.log(level.name, event, context),
));
```

```typescript
// React Native - one sink for the JS bridge *and* the native core beneath it
const cache = await NativeMediaCache.create({
  name: "mediacache",
  logLevel: "debug",
  logger: { log: (level, event, context) => myLogger[level](event, context) },
});
```

```typescript
// Ionic / Capacitor - one sink for the JS bridge *and* the native core beneath it
const cache = await NativeMediaCache.create({
  name: "mediacache",
  logLevel: "debug",
  logger: { log: (level, event, context) => myLogger[level](event, context) },
});
```

```c
// C API - a callback, called from any thread, never re-entrantly.
// Field pointers are valid for the duration of the call only.
static void sink(int level, const char* event,
                 const mc_log_field_t* fields, int n, void* user) {
    fprintf(stderr, "[%d] %s (%d fields)\n", level, event, n);
}

mc_set_cache_log_callback(cache, sink, NULL);
mc_set_cache_log_level(cache, MC_LOG_DEBUG);
```

<!-- docs:/tabs -->

**Your sink is called from arbitrary threads** - download workers, the index
flush thread, eviction, cache sync - and there is no queue in front of it, so a
slow sink stalls whichever worker happened to log. Timber, `os.Logger`, pino and
`android.util.Log` are all thread-safe; a sink that appends to a file or mutates
an array is not. Both native SDKs ship a wrapper for that case
(`MediaCacheLogger.serialized(on:)` on Apple, `serialized(executor)` on
Android). A sink that throws cannot take the cache down with it: the record is
dropped to the platform log - the one destination that cannot be the broken
sink - and the operation continues.

### What crosses the bridge

On a bridged platform there are two emitters: the SDK in your language, and the
C++ core beneath it. Both feed the one sink you installed, correctly
interleaved, so you do not need `logcat` on one platform and Console.app on the
other to read a single request's story.

| Your setup | Where native records go |
|---|---|
| No `logger` | Platform log - logcat (`MediaCache` tag), `os_log` (`dev.mediacache`), `dart:developer`, console |
| `logger` installed | Forwarded across the bridge into your sink; the platform write is suppressed so nothing is duplicated |
| `logger` + `forwardTrace: true` | As above, and `trace` records cross too |

`trace` is excluded by default because at chunk frequency it would contend for
the JS or Dart thread with the work it is describing. The filtering happens on
the **native** side of the boundary, so a `warn`-level cache moves nothing
across it at all. A pure-native app has no bridge to contend for, so
`forwardTrace` there is simply a preference.

### Turning it up without a rebuild

Two escape hatches for the case where the level you shipped is the wrong one:

- **`MEDIACACHE_LOG_LEVEL`** - read from the environment, or from
  `localStorage` in a browser. It overrides the configured level, because its
  whole purpose is debugging an app you cannot rebuild. It overrides the
  **level only, never the sink**: an environment variable must not be able to
  redirect an app's logs somewhere else.
- **Per-request `logLevel`** - `cache.get(url, { logLevel: "trace" })` traces
  one problematic URL without turning up the volume on everything else the
  cache is doing.

### Redaction

Signed URLs carry their authorisation in the query string, so logging one at
`debug` would put an S3 signature into your log aggregator. **URLs are redacted
by default** - query strings and credentials are stripped before a record
reaches the sink, on every platform, including URLs that appear as cache keys.
Set `redactUrls: false` only when debugging locally.

### Logged, or thrown?

Logging is observability; it is not a substitute for returning an error. The
line MediaCache draws:

| Outcome | What you get |
|---|---|
| Recovered - a retry succeeded, expired bytes were served after a failed fetch, a config option was quietly downgraded | A `warn` record with the error in context. The call succeeds; nothing is thrown. |
| Not recovered - nothing cached and the network failed, a storage write failed | An `error` record **and** the failure returned to you: a thrown `MediaCacheError`, a rejected promise, `Handle.error`, or the documented failure value on the C ABI. |
| App-supplied code threw - a plugin hook, an event listener, an eviction policy, a signed-URL resolver | Contained at the boundary and logged (`plugin.hook_failed`, `listener.threw`) so one bad callback cannot take the cache - or the process - down. |

Failures that recover are never silent, and failures that do not recover are
never *only* logged. On the C ABI, where there is no exception to throw, every
`mc_*` function leaves its reason in thread-local `mc_last_error()` /
`mc_last_error_code()` in addition to emitting `bridge.call_failed`.

### When an adapter, policy or plugin throws

A custom storage adapter, index adapter, eviction policy or plugin is called
from your own calls, and also from the cache's background work: the index
flush, eviction sweeps, and storage/index sync. On your own calls, a throw comes
back to you as described above. On background work there is no caller to
return it to, so the native core contains it, logs it, and carries on:

| What threw | What the cache does | Logged as |
|---|---|---|
| Index adapter, while writing | The changes stay pending in memory and the background flush retries them, backing off from 1 s to 60 s. An explicit `persist()` still throws to its caller, and is retried too. | `index.flush_failed` |
| Storage or index adapter, while evicting a key | The key is left in place and skipped for the rest of that pass; the pass moves on to the next candidate. | `eviction.failed` (`remove-threw`), then `eviction.blocked` (`removal-failed`) if nothing else could go |
| Eviction policy, while ranking | That pass ends. The next scheduled pass asks again. | `eviction.failed` (`policy-threw`) |
| Plugin `cacheWillEvict` | Counts as a veto, so the entry is kept. JS does the same. | `plugin.hook_failed` |
| Anything during a sync pass | The pass stops. A failed startup pass does not count as done, so `waitForStartupSync` returns false; periodic passes keep their schedule. | `index.sync_failed` |
| Anything else in a background sweep, such as the free-space probe | That stage is skipped for this tick; the cleanup thread keeps running. | `eviction.failed` (the stage name) |

So throw when your backend genuinely failed. Returning a made-up value
instead - an empty read, a missing record - is worse: the cache cannot tell it
from the truth and acts on it.

An extension written in C fails a call with `mc_call_fail` rather than
throwing, and a deferred call that never completes fails with
`EXTENSION_TIMEOUT`. Both follow this table unchanged (see
[Extensions](#extensions-mediacache_exth)).

---

## Metrics & Observability

Every cache keeps a running **metrics snapshot** with the same 16 fields on
every platform - collected by the JS core on web and the C++
`MetricsCollector` everywhere else, so dashboards built against one platform
read identically on all of them.

| Field | Meaning |
|---|---|
| `totalRequests` / `cacheHits` / `cacheMisses` | Request counters across all strategies |
| `hitRate` | `cacheHits / totalRequests` (0–1) |
| `totalBytesDownloaded` / `totalBytesServedFromCache` | Byte counters for network vs cache serving |
| `bandwidthSaved` / `bandwidthSavedPercent` | Bytes served from cache; share of all bytes served (0–1) |
| `avgCacheLatencyMs` / `avgNetworkLatencyMs` | Mean serve latency per source |
| `totalErrors` / `totalRetries` / `failedDownloads` | Failure + [retry](#retry--network-reconnect) counters |
| `activeDownloads` / `queuedDownloads` / `completedDownloads` | Live download-queue gauges |
| `suppressedRequests` / `activeFailures` | Requests answered without touching the network, and keys currently inside a [negative-cache](#negative-caching) window |

<!-- docs:tabs fences -->

```typescript
// Web / JS
const m = await cache.metrics();
console.log(`hit rate ${(m.hitRate * 100).toFixed(1)}%`,
            `saved ${m.bandwidthSaved} bytes (${(m.bandwidthSavedPercent * 100).toFixed(1)}%)`);
```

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

```dart
// Flutter
final m = await cache.metrics();
print('Hit rate: ${m.hitRate}');
```

```typescript
// React Native
const m = await cache.metrics();
```

```typescript
// Ionic / Capacitor
const m = await cache.metrics();
```

```c
// C API
mc_metrics_t m = mc_get_metrics(cache);
```

<!-- docs:/tabs -->

Alongside the snapshot: **`cache.stats()`** answers the storage question
(`totalFiles` / `totalSizeBytes` / `maxSizeBytes` - what's on disk right now, used by
quota UIs), while metrics answer the behavior question (how well is the cache
performing). For *push*-style observability - feeding live dashboards, logging
failures, tracking per-key progress - subscribe to the 21 events in the
[Event System](#event-system) (`cacheHit`, `cacheMiss`, `downloadFailed`,
`fetchSuppressed`, `cacheEvicted`, …) or bind a state adapter
([Redux / Zustand / MobX / Vuex / Pinia](#state-adapters-js)) and read the
live snapshot from your store. Metrics are in-memory and reset with the
process; persist them yourself if you need history across launches.

**`resetMetrics()`** clears the counters so the next snapshot describes only
what followed - useful for per-screen or per-session accounting. The three live
gauges (`activeDownloads`, `queuedDownloads`, `activeFailures`) are read from
the queue and the index rather than counted, so a reset leaves them alone: an
in-flight download still reports as in flight.

---

## Eviction & Expiry

MediaCache supports pluggable eviction policies. The eviction policy is an **object** that you pass at configuration time - just like `storage`. Three built-in policies are provided, and you can implement the `EvictionPolicy` interface to create your own.

All policies share the same two-phase eviction cycle:

1. **Phase 1** -- Remove TTL-expired entries. Entries with revalidation tokens (`ETag` / `Last-Modified`) are kept so the next access can 304-revalidate cheaply; they still count toward the size budget and can be reclaimed by Phase 2 under pressure.
2. **Phase 2** -- If still over `maxSizeBytes`, evict by policy sort order until under budget.

**When each phase runs:**

| Path | Phase 1 (expired reap) | Phase 2 (size reclaim) |
|---|---|---|
| Hot path (`cache.get()` / `getAsync()` returns) | **No** - expired entries are kept so `stale-while-revalidate` can serve them stale + revalidate in the background | Yes - `enforceSizeLimit()` runs synchronously if the cache is over budget |
| Streaming writes (`stream()` / native streaming session) | **No** | Yes - `enforceSizeLimit()` runs (throttled) as streamed chunks land, so long streams can't blow past `maxSizeBytes`; the in-flight key being streamed is protected from its own eviction |
| Per-key lazy check before a non-SWR read | Yes - `checkAndEvict(cacheKey)` reaps an expired entry without revalidation tokens before cache-first / network-first / cache-only read it | No |
| Background sweep (proactive + idle, on a timer) | Yes - `runBackgroundSweep()` + `runIdleSweep()` reap truly-dead expired entries | Yes - when over budget or the idle budget shrinks |
| Explicit `cache.clear()` / `cache.invalidate(cacheKey)` | - | - (deletes unconditionally) |

This split is deliberate: the SWR 3-state model (see *Reactive Stale-While-Revalidate*) relies on expired entries staying in the index so a subsequent SWR request can serve them immediately while revalidating in the background. The full two-phase cycle still runs on the background sweep, so expired entries without revalidation tokens don't accumulate forever.

### Built-in Eviction Policies

| Policy | Class | Eviction order | Best for |
|--------|-------|---------------|----------|
| **LRU** | `LRUEvictionPolicy` | Least recently accessed first | Simple, predictable, zero overhead |
| **LFU** | `LFUEvictionPolicy` | Least frequently accessed first | Workloads with permanently popular items |
| **Decay** (default) | `DecayEvictionPolicy` | Lowest decay score first | General-purpose, adapts to changing usage patterns |

**Decay** balances how recently *and* how often an item was used. Items that haven't been accessed in a while gradually lose priority, even if they were popular before. **LRU** and **LFU** are simpler alternatives when predictability is preferred over adaptiveness.

### Examples

<!-- docs:platforms js -->

**TypeScript (JS / Web)**

```ts
import { MediaCache, DecayEvictionPolicy, LRUEvictionPolicy, LFUEvictionPolicy } from "media-cache"

// Decay policy (default) with custom tuning
const cache = MediaCache.create({
  storage,
  maxSizeBytes: 500 * 1024 * 1024,
  evictionPolicy: new DecayEvictionPolicy({
    decayHalfLifeMs: 86_400_000,   // 1 day - aggressive, unused items fade fast
    sizeWeight: -0.01,             // penalize large files (evict sooner)
    ageWeight: 0.0,                // neutral - age has no effect
  }),
})

// Simple LRU
const lruCache = MediaCache.create({
  storage,
  maxSizeBytes: 200 * 1024 * 1024,
  evictionPolicy: new LRUEvictionPolicy(),
})

// LFU - keep the most frequently accessed items
const lfuCache = MediaCache.create({
  storage,
  maxSizeBytes: 200 * 1024 * 1024,
  evictionPolicy: new LFUEvictionPolicy(),
})
```

The type strings `"decay"`, `"lru"` and `"lfu"` are accepted too, but a string has nowhere to put tuning, so the policy objects are the form to reach for.

<!-- docs:/platforms -->

<!-- docs:platforms ios -->

**Swift (iOS)**

```swift
// Decay with custom half-life and size penalty
let cache = MediaCache.create(CacheConfig(
    maxSizeBytes: 500_000_000,
    evictionPolicy: DecayEvictionPolicy(
        decayHalfLifeMs: 86_400_000,   // 1 day
        sizeWeight: -0.01,             // penalize large files
        ageWeight: -0.005              // penalize old items
    )
))

// Simple LRU
let lruCache = MediaCache.create(CacheConfig(
    evictionPolicy: LRUEvictionPolicy()
))
```

<!-- docs:/platforms -->

<!-- docs:platforms android -->

**Kotlin (Android)**

```kotlin
// Decay with custom tuning
val cache = MediaCache.create(context, CacheConfig(
    evictionPolicy = DecayEvictionPolicy(
        decayHalfLifeMs = 86_400_000L,   // 1 day
        sizeWeight = -0.01,              // penalize large files
        ageWeight = 0.0                  // neutral
    )
))

// Simple LFU
val lfuCache = MediaCache.create(context, CacheConfig(
    evictionPolicy = LFUEvictionPolicy()
))
```

<!-- docs:/platforms -->

<!-- docs:platforms cpp -->

**C++ (libmediacache)**

```cpp
#include <mediacache/eviction_policy.h>
#include <mediacache/media_cache.h>

// Decay with custom config
mediacache::DecayConfig decay;
decay.halfLifeMs = 86400000;    // 1 day
decay.sizeWeight = -0.01;
decay.ageWeight = 0.0;

mediacache::MediaCacheConfig config;
config.evictionPolicy = std::make_shared<mediacache::DecayEvictionPolicy>(decay);

// Simple LRU
config.evictionPolicy = std::make_shared<mediacache::LRUEvictionPolicy>();

// Factory convenience
config.evictionPolicy = mediacache::createEvictionPolicy(mediacache::EvictionPolicyType::LFU);
```

**C API**

```c
mc_config_t config;
mc_config_init(&config);              // zeroes, then ttl = MC_TTL_UNSET
config.base_path = "/tmp/mediacache";
config.max_size_bytes = 500 * 1024 * 1024;
config.eviction_policy = 2;           // 0=LRU, 1=LFU, 2=Decay
config.decay_half_life_ms = 86400000; // 1 day
config.size_weight = -0.01;
config.age_weight = 0.0;

// Or by name - a built-in or a registered policy - with its params as JSON.
// The name wins over the enum; an unknown one fails mc_create.
config.eviction_policy_type = "decay";
config.eviction_policy_config_json = "{\"decayHalfLifeMs\": 86400000}";

mc_cache_t cache = mc_create(&config);
```

<!-- docs:/platforms -->

<!-- docs:platforms js -->

### Custom Eviction Policies

The eviction policy is pluggable. Implement `EvictionPolicy` in TypeScript or `IEvictionPolicy` in C++. Swift, Kotlin, Flutter, React Native and Capacitor run eviction in the C++ core, so they select a C++ policy by its registered type - see [Custom C++ Eviction Policies](#custom-c-eviction-policies-ios--android).

**TypeScript**

```ts
import type { EvictionPolicy, CacheEntry } from "media-cache"

class FIFOEvictionPolicy implements EvictionPolicy {
  readonly type = "fifo"

  onAccess(entry: CacheEntry, now: number): void {
    entry.accessCount++
    entry.lastAccessedAt = now
  }

  getEvictionCandidates(entries: CacheEntry[]): CacheEntry[] {
    return entries.slice().sort((a, b) => a.createdAt - b.createdAt)
  }
}

const cache = MediaCache.create({
  storage,
  evictionPolicy: new FIFOEvictionPolicy(),
})
```

> **Optional - opt into tier-3 query pushdown.** If your ordering can be
> expressed as a single backend sort key, add a `queryDescriptor()` method so a
> query-capable index adapter can rank candidates in the backend instead of the
> core materializing every entry (see §"Tier-3 query pushdown"). FIFO would
> return `{ orderBy: "createdAt", direction: "asc" }`. Omit it (or return
> `null`) and the policy always uses `getEvictionCandidates` - the default for
> custom policies. The C++ `IEvictionPolicy` has the same optional
> `queryDescriptor()` returning `std::optional<IndexQueryDescriptor>`.

**C++**

```cpp
#include <mediacache/eviction_policy.h>

class FIFOEvictionPolicy : public mediacache::IEvictionPolicy {
public:
    std::string type() const override { return "fifo"; }

    void onAccess(mediacache::CachedMedia& entry, int64_t now) override {
        entry.accessCount++;
        entry.lastAccessedAt = now;
    }

    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, mediacache::CachedMedia>& entries,
        int count) override
    {
        std::vector<const mediacache::CachedMedia*> sorted;
        for (auto& [k, e] : entries) sorted.push_back(&e);
        std::sort(sorted.begin(), sorted.end(),
                  [](auto* a, auto* b) { return a->createdAt < b->createdAt; });
        std::vector<std::string> result;
        for (int i = 0; i < std::min(count, (int)sorted.size()); ++i)
            result.push_back(sorted[i]->cacheKey);
        return result;
    }
};

mediacache::MediaCacheConfig config;
config.evictionPolicy = std::make_shared<FIFOEvictionPolicy>();
```

<!-- docs:/platforms -->

<!-- docs:platforms cpp -->

### Custom C++ Eviction Policies (iOS & Android)

On iOS and Android eviction runs in the C++ core, so a custom policy is written in C++ and registered with the factory registry. Swift and Kotlin then select it by type with `NativeCustomEvictionPolicy`; their `EvictionPolicy` types are closed to the built-ins and that one. One implementation serves both platforms and survives app process restarts (e.g. background sweep workers).

#### Step 1: Write the C++ policy

Create a `.cpp` file in your app project (not inside `libmediacache`). The factory function receives a `ScalarConfig` map whose values can be `int64_t`, `double`, `std::string`, or `bool`. Use the `configDouble()`, `configInt()`, `configString()`, and `configBool()` helpers for type-safe extraction with defaults:

```cpp
// my_eviction_policy.cpp
#include <mediacache/eviction_policy.h>
#include <algorithm>
#include <vector>

class PriorityEvictionPolicy : public mediacache::IEvictionPolicy {
    double threshold_;
    std::string mode_;
public:
    PriorityEvictionPolicy(double threshold = 100.0, std::string mode = "fifo")
        : threshold_(threshold), mode_(std::move(mode)) {}
    std::string type() const override { return "priority"; }

    void onAccess(mediacache::CachedMedia& entry, int64_t now) override {
        entry.accessCount++;
        entry.lastAccessedAt = now;
    }

    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, mediacache::CachedMedia>& entries,
        int count) override
    {
        std::vector<const mediacache::CachedMedia*> sorted;
        for (auto& [k, e] : entries) sorted.push_back(&e);
        std::sort(sorted.begin(), sorted.end(),
                  [](auto* a, auto* b) { return a->createdAt < b->createdAt; });
        std::vector<std::string> result;
        for (int i = 0; i < std::min(count, (int)sorted.size()); ++i)
            result.push_back(sorted[i]->cacheKey);
        return result;
    }
};

static std::shared_ptr<mediacache::IEvictionPolicy> createPriorityPolicy(
    const mediacache::ScalarConfig& cfg) {
    // Config values can be int64_t, double, std::string, or bool.
    // Use the helper accessors for type-safe extraction with defaults:
    double threshold = mediacache::configDouble(cfg, "threshold", 100.0);
    std::string mode = mediacache::configString(cfg, "mode", "fifo");
    bool verbose = mediacache::configBool(cfg, "verbose", false);
    return std::make_shared<PriorityEvictionPolicy>(threshold, mode);
}

// Auto-register at library load time
__attribute__((constructor))
static void registerPriorityPolicy() {
    mediacache::registerEvictionPolicyFactory("priority", createPriorityPolicy);
}
```

The `__attribute__((constructor))` ensures the factory is registered as soon as the binary loads - before any `MediaCache` instance is created.

#### Step 2: Wire it up in Swift / Kotlin

**iOS (Swift):**

```swift
import MediaCacheKit

// Without config
let cache = MediaCache.create(CacheConfig(
    evictionPolicy: NativeCustomEvictionPolicy(type: "priority")
))

// With config parameters (Int, Double, String, and Bool values)
let cache = MediaCache.create(CacheConfig(
    evictionPolicy: NativeCustomEvictionPolicy(
        type: "priority",
        config: ["threshold": 0.5, "maxAge": 86_400_000, "mode": "strict", "verbose": true]
    )
))
```

**Android (Kotlin):**

```kotlin
import dev.mediacache.*

// Without config
val cache = MediaCache.create(context, CacheConfig(
    evictionPolicy = NativeCustomEvictionPolicy("priority")
))

// With config parameters (Long, Double, String, and Boolean values)
val cache = MediaCache.create(context, CacheConfig(
    evictionPolicy = NativeCustomEvictionPolicy(
        "priority",
        mapOf("threshold" to 0.5, "maxAge" to 86_400_000L, "mode" to "strict", "verbose" to true)
    )
))
```

`NativeCustomEvictionPolicy` stores the type name and an optional config map (values can be `Int`/`Long`, `Double`, `String`, or `Bool`) - both are lightweight, serializable values. Each time a `MediaCache` is created - including from a background sweep worker after an app kill - a fresh C++ instance is obtained from the factory registry with the stored config. No stale pointers, no serialization issues.

#### Step 3: Build setup

**iOS:** Add the `.cpp` file to your Xcode target. `MediaCacheKit` already exposes the `mediacache/` headers through its module. The file is compiled as C++17 alongside the rest of your app.

**Android:** Add `externalNativeBuild` to your app module's `build.gradle`:

```gradle
android {
    externalNativeBuild {
        cmake { path "src/main/cpp/CMakeLists.txt" }
    }
    defaultConfig {
        externalNativeBuild { cmake { cppFlags "-std=c++17" } }
    }
}
```

```cmake
# app/src/main/cpp/CMakeLists.txt
cmake_minimum_required(VERSION 3.22)
project(app_native)

add_library(app_native SHARED my_eviction_policy.cpp)
target_link_libraries(app_native mediacache_jni)
```

#### Writing a policy in C

A policy can also be written against the C vtable in `mediacache_ext.h`, the
route for a language with no C++ interop (Rust, Zig, Go via cgo, Dart FFI).
The core wraps it in an `IEvictionPolicy`, so it is selected by name, called
and contained exactly like the C++ one above. The
[`"c-largest-first"` example](native/tester-plugins/eviction_policy_example.c)
is a complete reference in plain C99.

Only one method is required. It gets the candidates the core would hand a C++
policy and pushes up to `count` keys, the first to go first:

```c
#include <mediacache/mediacache.h>

static int oldest_first(const void* a, const void* b) {
    const mc_policy_entry_t* x = *(const mc_policy_entry_t* const*)a;
    const mc_policy_entry_t* y = *(const mc_policy_entry_t* const*)b;
    return (x->created_at > y->created_at) - (x->created_at < y->created_at);
}

static void fifo_candidates(void* self, const mc_policy_entry_t* const* entries,
                            size_t entry_count, int count, mc_call_t* call) {
    const mc_policy_entry_t** sorted = malloc(entry_count * sizeof *sorted);
    if (sorted == NULL) {
        mc_call_fail(call, NULL, "out of memory");
        return;
    }
    memcpy(sorted, entries, entry_count * sizeof *sorted);
    qsort(sorted, entry_count, sizeof *sorted, oldest_first);
    for (size_t i = 0; i < entry_count && i < (size_t)count; ++i) {
        mc_call_push_str(call, sorted[i]->key);
    }
    free(sorted);
    mc_call_complete(call, MC_CALL_OK);
}

static int fifo_create(void* factory_data, const char* config_json, void** out_self) {
    *out_self = NULL;                      // stateless; config_json holds your params
    return 0;
}

static const mc_eviction_policy_vtable_t kFifo = {
    .struct_size = sizeof(mc_eviction_policy_vtable_t),
    .eviction_candidates = fifo_candidates,
};

// Once at startup, before a cache that names it is created:
mc_register_eviction_policy("fifo", &kFifo, fifo_create, NULL, NULL);
```

Swift and Kotlin then pass `NativeCustomEvictionPolicy(type: "fifo")`, and the
hybrid bindings `evictionPolicy: "fifo"`, exactly as for a C++ factory. From C,
set `config.eviction_policy_type = "fifo"`, or hand one cache its own instance
with `config.eviction_policy_instance = mc_eviction_policy_wrap(&kFifo, self)`.

Where it differs from C++:

- **Bookkeeping.** `on_access` is optional. Left NULL, hits keep the LRU
  bookkeeping (`score`, `access_count`, `last_accessed_at`). Set, it runs on
  every hit with the index locked, so it only adjusts the `mc_policy_access_t`
  it's given and returns: there is no call to complete, and a vtable that sets
  `MC_EXT_DEFERS` can't have it.
- **Pushdown.** The optional `query_descriptor` sets JSON bytes
  `{"orderBy": ..., "ascending": ..., "params": {...}}` for a query-capable
  index to rank by (see §"Tier-3 query pushdown"), or completes
  `MC_CALL_NOT_FOUND` to always rank in memory, as leaving it NULL does.
- **Failing.** `mc_call_fail` ends the eviction pass the way a throwing C++
  policy does: `eviction.failed` with `policy-threw`, nothing evicted, and the
  next pass tries again. So does pushing more than `count` keys, or anything
  but keys.
- **Built-ins are names too.** `"lru"`, `"lfu"` and `"decay"` are in the same
  registry, so `mc_has_eviction_policy_factory("lru")` is 1. Registering over
  one replaces it wherever a policy is picked by name: `eviction_policy_type`,
  `mc_eviction_policy_create`, the JSON config and `NativeCustomEvictionPolicy`.
  The typed `LRUEvictionPolicy()` and friends, and the hybrid bindings'
  built-in strings, still mean the built-in. Unregistering brings the built-in
  back.

#### Cross-Platform Apps (React Native / Flutter / Ionic)

Cross-platform apps can use custom C++ policies on native while keeping a JS implementation for web:

| Target | Mechanism |
|--------|-----------|
| **Web** | JS `EvictionPolicy` interface (see [Custom Eviction Policies](#custom-eviction-policies) above) |
| **iOS / Android** | C++ factory registry + `NativeCustomEvictionPolicy` |

The approach is the same as a native app - add a `.cpp` file to the native project:

- **iOS**: Add your `.cpp` file to the Xcode workspace. React Native, Flutter, and Ionic all generate an Xcode project you can modify.
- **Android**: Add `externalNativeBuild` to the app module's `build.gradle` and compile your `.cpp` alongside the existing native library.

All three framework bridges (Capacitor, React Native, Flutter) automatically resolve unrecognized `evictionPolicy` strings against the C++ factory registry.

You can use the **class-style** pattern for a clean, typed API - just like the built-in `DecayEvictionPolicy`. Define a small wrapper class in your app and use it everywhere.

> **`type` is required.** Whether you use an object literal or a class, the `type` property must be present and must match the factory name you registered in C++ with `registerEvictionPolicyFactory()`. All other properties are forwarded as config parameters.

**TypeScript (React Native / Ionic / Capacitor):**

```typescript
// priority-eviction-policy.ts - define once in your app
import type { EvictionPolicyConfig } from 'media-cache-react-native'; // or 'media-cache-capacitor'

export class PriorityEvictionPolicy implements EvictionPolicyConfig {
  readonly type = 'priority'; // required - must match the C++ factory name
  threshold: number;
  mode: string;
  verbose: boolean;

  constructor(config: { threshold?: number; mode?: string; verbose?: boolean } = {}) {
    this.threshold = config.threshold ?? 100;
    this.mode = config.mode ?? 'fifo';
    this.verbose = config.verbose ?? false;
  }
}
```

```typescript
// Usage - the policy is C++, so only the native engines take it
const shared = {
  name: 'mediacache',
  evictionPolicy: new PriorityEvictionPolicy({ threshold: 0.5, mode: 'strict' }),
};
const cache = await MediaCache.create({
  ios: () => NativeMediaCache.create(shared),
  android: () => NativeMediaCache.create(shared),
});
```

The bridge sends a class instance as a plain object of its own fields, which must be `number`, `string` or `boolean`; React Native rejects the config if one is not. The object-literal form, `{ type: 'priority', threshold: 0.5 }`, is typed as `EvictionPolicyDescriptor`.

**Dart (Flutter):**

```dart
// priority_eviction_policy.dart - define once in your app
import 'package:media_cache/media_cache.dart';

class PriorityEvictionPolicy extends EvictionPolicyWithConfig {
  PriorityEvictionPolicy({
    double threshold = 100,
    String mode = 'fifo',
    bool verbose = false,
  }) : super('priority', { // 'priority' = required type (the C++ factory name)
         'threshold': threshold,
         'mode': mode,
         'verbose': verbose,
       });
}
```

```dart
final cache = await MediaCache.create(CacheConfig(
  evictionPolicy: PriorityEvictionPolicy(threshold: 0.5, mode: 'strict'),
));
```

You can also use the **object/string shorthand** if you prefer not to create a class:

```typescript
// Object form - `type` is required, everything else is config:
evictionPolicy: { type: 'priority', threshold: 0.5, mode: 'strict' }

// String shorthand (no config):
evictionPolicy: 'priority'
```

<!-- docs:/platforms -->

### Tuning the Decay Policy

The decay policy has three knobs. All are neutral by default -- only adjust what you need.

**`decayHalfLifeMs`** -- How long until an unused item's priority drops to half. Controls the balance between recency and frequency:

| Half-life | Effect |
|-----------|--------|
| 1 day (`86400000`) | Aggressive -- unused items fade fast, heavily favors recency |
| 7 days (`604800000`, default) | Balanced -- items accessed weekly maintain priority |
| 30 days (`2592000000`) | Conservative -- favors frequency, long-lived cache |

**`sizeWeight`** -- Controls whether file size influences eviction priority. Positive values protect large files; negative values penalize them:

| Value | Effect on a 100 MB file | Use case |
|-------|------------------------|----------|
| `0.0` (default) | No effect | Most apps |
| `-0.01` | Score multiplied by 0.37 (penalized) | Storage-constrained devices, prefer many small assets |
| `+0.01` | Score multiplied by 2.72 (protected) | Expensive-to-refetch assets (video, large downloads) |

**`ageWeight`** -- Controls whether time-in-cache influences eviction priority. Measured from when the item first entered the cache, independent of access patterns:

| Value | Effect on a 90-day-old item | Use case |
|-------|----------------------------|----------|
| `0.0` (default) | No effect | Most apps |
| `-0.01` | Score multiplied by 0.41 (penalized) | News feeds, social media -- force cache freshness |
| `+0.01` | Score multiplied by 2.46 (protected) | Expensive-to-regenerate content -- reward long-term residents |

### Tuning Guidelines

| Goal | Setting |
|------|---------|
| Keep frequently used items longer | Use `DecayEvictionPolicy` (default) or `LFUEvictionPolicy` |
| Simple, predictable eviction | Use `LRUEvictionPolicy` |
| Faster decay for ephemeral content | Lower `decayHalfLifeMs` (e.g. 1 day) |
| Slower decay for long-lived content | Raise `decayHalfLifeMs` (e.g. 30 days) |
| Evict large files sooner | Set `sizeWeight` to a small negative (e.g. `-0.01`) |
| Protect large files from eviction | Set `sizeWeight` to a small positive (e.g. `+0.01`) |
| Force cache freshness over time | Set `ageWeight` to a small negative (e.g. `-0.01`) |
| Reward long-term cached items | Set `ageWeight` to a small positive (e.g. `+0.01`) |
| Domain-specific ordering | Implement `EvictionPolicy` / `IEvictionPolicy` with your own logic |
| Wrap every cache read/write in your own crypto or hashing | Use a [Cache Plugin](#cache-plugins) |

---

## Proactive Storage Sweep

Standard eviction only triggers when the cache hits its `maxSizeBytes` limit. Proactive sweep adds a **periodic cleanup** that trims the cache to a target percentage of `maxSizeBytes`, even when the cache is well below its limit. This prevents gradual storage bloat - useful for social media apps, news readers, or any app that accumulates data over time.

When enabled, the sweep runs on a configurable interval (default: every 24 hours). It removes expired entries first, then evicts low-priority items (per the configured eviction policy) until the total cache size is at or below the target.

### Configuration

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `false` | Enable proactive sweep |
| `targetPercent` | `number` | `50` | Target cache size as a percentage of `maxSizeBytes` (0–100) |
| `intervalHours` | `number` | `24` | How often to run the sweep (in hours) |

### Examples

<!-- docs:platforms js -->

**TypeScript (JS / Web)**

```ts
const cache = MediaCache.create({
  storage,
  maxSizeBytes: 1024 * 1024 * 1024, // 1 GB
  proactiveSweep: {
    enabled: true,
    targetPercent: 50,   // trim to ~500 MB
    intervalHours: 24,   // once a day
  },
})
```

<!-- docs:/platforms -->

<!-- docs:platforms ios -->

**Swift (iOS)**

```swift
let cache = MediaCache.create(CacheConfig(
    maxSizeBytes: 1_000_000_000,
    proactiveSweep: ProactiveSweepConfig(
        enabled: true,
        targetPercent: 50,
        intervalHours: 24
    )
))
```

<!-- docs:/platforms -->

<!-- docs:platforms android -->

**Kotlin (Android)**

```kotlin
val cache = MediaCache.create(context, CacheConfig(
    maxSizeBytes = 1_000_000_000,
    proactiveSweep = ProactiveSweepConfig(
        enabled = true,
        targetPercent = 50.0,
        intervalHours = 24.0
    )
))
```

<!-- docs:/platforms -->

<!-- docs:platforms cpp -->

**C++ (libmediacache)**

```cpp
mediacache::MediaCacheConfig config;
config.maxSizeBytes = 1000000000;
config.proactiveSweep.enabled = true;
config.proactiveSweep.targetPercent = 50.0;
config.proactiveSweep.intervalHours = 24.0;
```

**C API**

```c
mc_config_t config;
mc_config_init(&config);
config.max_size_bytes = 1000000000;
config.proactive_sweep_enabled = 1;
config.proactive_sweep_target_pct = 50.0;
config.proactive_sweep_interval_hours = 24.0;
```

<!-- docs:/platforms -->

### How It Works

- **In-app**: The sweep runs on a background timer (C++ thread or JS `setInterval`).
- **Android background**: A `WorkManager` periodic worker runs the sweep even when the app is killed.
- **iOS background**: A `BGProcessingTask` runs the sweep during system-determined maintenance windows.
- **Startup catch-up**: On every `MediaCache.init`, a sweep runs immediately to handle any cleanup missed while the app was inactive.

---

## Idle Cache Decay

Idle Cache Decay progressively reduces the cache's effective storage limit when the app isn't being used. A cache that is 800 MB today might shrink to 400 MB after a week of inactivity, and further to 200 MB after two weeks - freeing device storage for other apps. When the user returns, the full limit is restored immediately.

The decay follows an **exponential half-life** curve: after one `halfLifeDays` of inactivity, the effective budget drops to 50% of `maxSizeBytes`. After two half-lives, 25%. After three, 12.5%. A configurable `minBudgetBytes` floor prevents the cache from being emptied entirely.

### Configuration

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `false` | Enable idle cache decay |
| `halfLifeDays` | `number` | `7` | Days of inactivity before the budget halves |
| `minBudgetBytes` | `number` | `0` | Minimum cache budget in bytes (floor) |
| `sweepIntervalHours` | `number` | `12` | How often to check and enforce the decayed budget |

### Budget Formula

```
effectiveBudget = maxSizeBytes × 2^(-idleDays / halfLifeDays)
effectiveBudget = max(effectiveBudget, minBudgetBytes)
```

| Idle time | Half-life 7d | Half-life 3d |
|-----------|-------------|-------------|
| 0 days | 100% | 100% |
| 3 days | 74% | 50% |
| 7 days | 50% | 20% |
| 14 days | 25% | 4% |
| 30 days | 6% | 0.1% |

### Examples

<!-- docs:platforms js -->

**TypeScript (JS / Web)**

```ts
const cache = MediaCache.create({
  storage,
  maxSizeBytes: 500 * 1024 * 1024, // 500 MB
  idleCacheDecay: {
    enabled: true,
    halfLifeDays: 7,
    minBudgetBytes: 50 * 1024 * 1024,  // never drop below 50 MB
    sweepIntervalHours: 12,
  },
})
```

<!-- docs:/platforms -->

<!-- docs:platforms ios -->

**Swift (iOS)**

```swift
let cache = MediaCache.create(CacheConfig(
    maxSizeBytes: 500_000_000,
    idleCacheDecay: IdleCacheDecayConfig(
        enabled: true,
        halfLifeDays: 7,
        minBudgetBytes: 50_000_000,
        sweepIntervalHours: 12
    )
))

// Register background sweep (call once at app startup, e.g. in AppDelegate)
MediaCache.registerBackgroundSweep(config: cacheConfig, identifier: "com.myapp.cachesweep")
```

<!-- docs:/platforms -->

<!-- docs:platforms android -->

**Kotlin (Android)**

```kotlin
val cache = MediaCache.create(context, CacheConfig(
    maxSizeBytes = 500_000_000,
    idleCacheDecay = IdleCacheDecayConfig(
        enabled = true,
        halfLifeDays = 7.0,
        minBudgetBytes = 50_000_000,
        sweepIntervalHours = 12.0
    )
))

// Schedule background sweep (WorkManager, call once at app startup)
CacheSweepWorker.schedule(context, cacheConfig)
```

The worker reopens the cache with the config it was scheduled with - storage and index adapters, `layout`, `naming`, video shape and `plugins` included - so the background sweep sees the same index and files as your app, and a `cacheWillEvict` veto still holds. Custom C++ plugins, policies and adapters are re-created from their factories, so register those at library load (`__attribute__((constructor))`), not lazily from app code. Call `schedule` again after changing the config.

<!-- docs:/platforms -->

<!-- docs:platforms cpp -->

**C++ (libmediacache)**

```cpp
mediacache::MediaCacheConfig config;
config.maxSizeBytes = 500000000;
config.idleCacheDecay.enabled = true;
config.idleCacheDecay.halfLifeDays = 7.0;
config.idleCacheDecay.minBudgetBytes = 50000000;
config.idleCacheDecay.sweepIntervalHours = 12.0;
```

**C API**

```c
mc_config_t config;
mc_config_init(&config);
config.max_size_bytes = 500000000;
config.idle_decay_enabled = 1;
config.idle_decay_half_life_days = 7.0;
config.idle_decay_min_budget_bytes = 50000000;
config.idle_decay_sweep_interval_hours = 12.0;

mc_cache_t cache = mc_create(&config);
mc_mark_active(cache);  // call on app foregrounding
```

<!-- docs:/platforms -->

### Combining Both Features

Proactive sweep and idle cache decay work independently and can be enabled together. When both are active, `runBackgroundSweep()` executes both - the proactive sweep trims to the target percentage, then the idle sweep further reduces if the app has been inactive.

```ts
const cache = MediaCache.create({
  storage,
  maxSizeBytes: 1024 * 1024 * 1024, // 1 GB limit
  proactiveSweep: {
    enabled: true,
    targetPercent: 60,    // daily trim to ~600 MB
    intervalHours: 24,
  },
  idleCacheDecay: {
    enabled: true,
    halfLifeDays: 7,       // if unused for a week, budget halves
    minBudgetBytes: 100 * 1024 * 1024, // never below 100 MB
    sweepIntervalHours: 12,
  },
})
```

### How Activity Tracking Works

The cache tracks `lastActiveAt` - the timestamp of the most recent `get()` or `put()` call. This value is:

- Persisted to disk (survives app restarts)
- Reset on every cache access via `markActive()`
- Read by background workers to compute the idle budget
- On web, persisted on `visibilitychange` (tab hidden) and swept on tab return

---

## Storage Pressure Eviction

Native-only, **disabled by default**. When enabled, the cache reacts to the *device* running low on storage - as opposed to the cache exceeding its own budget - by proactively evicting low-importance entries until the device recovers a configured amount of free space. Being a good storage citizen this way is what keeps the OS (and the user) from nuking your app's data wholesale.

Every trigger funnels into one core routine: TTL-expired entries are removed first, then the configured eviction policy runs (pinned and in-flight entries excluded, chunk granularity respected), capped per round by `aggressiveness` and floored by `minBudgetBytes`. Evictions emit the normal `evicted` events with reason `"storage-pressure"`.

### Configuration

```ts
storagePressure: {
  enabled: true,                                // default: false (opt-in per cache)
  thresholdBytes: 1024 * 1024 * 1024,           // react when device free < 1 GiB
  targetFreeBytes: 2 * 1024 * 1024 * 1024,      // evict until device free ≥ 2 GiB
  minBudgetBytes: 10 * 1024 * 1024,             // never shrink the cache below 10 MiB
  aggressiveness: 'moderate',                   // 'gentle' ≤25% | 'moderate' ≤50% | 'aggressive' all above floor
  cooldownMs: 60_000,                           // at most one eviction round per minute
}
```

The same object shape (with identical defaults) exists on `CacheConfig` in Swift, Kotlin, Dart, and the RN / Capacitor TypeScript configs.

### Triggers

| Platform | Event-driven | Periodic (app alive) | Periodic (app dead/suspended) |
|---|---|---|---|
| **Android** | `ACTION_DEVICE_STORAGE_LOW` / `_OK` broadcast receiver | Background-cleanup thread polls `StatFs` on its normal tick | `CacheSweepWorker` (WorkManager) checks during its sweep |
| **iOS** | - (no OS signal exists) | `didBecomeActive` observer + background-thread poll of `volumeAvailableCapacityForImportantUsage` | `BGProcessingTask` sweep checks per registered cache |

On Android, the Kotlin SDK exposes `registerStoragePressureReceiver(context)` (the `CacheConfig` itself is `Context`-free); the RN / Flutter / Capacitor bindings call it automatically at create time when `storagePressure.enabled`. On iOS everything is installed by `MediaCache.init` - no app wiring needed.

### Manual checks

Every SDK exposes a push API - also what makes the feature e2e-testable without filling a real disk:

<!-- docs:platforms react-native ionic -->

```ts
// RN / Capacitor (web resolves 0 - native-only feature)
const evictedBytes = await cache.checkStoragePressure();          // native measures free space
await cache.checkStoragePressure({ deviceFreeBytes: 0 });         // synthetic push (tests)
```

<!-- docs:/platforms -->

<!-- docs:platforms ios -->

```swift
let evicted = cache.checkStoragePressure()                        // measures free space itself
let evicted = cache.checkStoragePressure(deviceFreeBytes: 0)      // synthetic push
```

<!-- docs:/platforms -->

<!-- docs:platforms android -->

```kotlin
val evicted = cache.checkStoragePressure()                        // StatFs on basePath volume
val evicted = cache.checkStoragePressure(deviceFreeBytes = 0, signalled = true)
```

<!-- docs:/platforms -->

<!-- docs:platforms flutter -->

```dart
final evicted = await cache.checkStoragePressure();               // -1 = self-measure
```

<!-- docs:/platforms -->

<!-- docs:platforms cpp -->

```c
int64_t evicted = mc_check_storage_pressure(cache, -1, 0);          // measures free space itself
int64_t evicted = mc_check_storage_pressure(cache, 0, 1);           // synthetic push, OS-signalled

// Replace the measurement - the default is std::filesystem::space on base_path.
int64_t free_bytes(void* ctx) { return my_platform_free_bytes(ctx); }  // < 0 = unknown
mc_set_device_free_bytes_provider(cache, free_bytes, my_ctx);
mc_set_device_free_bytes_provider(cache, NULL, NULL);               // back to the default
```

<!-- docs:/platforms -->

`deviceFreeBytes = -1` (the default) tells the native layer to measure free space itself. `signalled: true` marks the check as OS-signal-driven, bypassing the `thresholdBytes` gate (the OS trigger level may be lower than yours); the deficit math, aggressiveness cap, and cooldown still apply. Returns the number of bytes evicted (`0` = no pressure, cooldown active, or feature disabled).

### Interactions

- **`maxSizeBytes`** - unchanged; pressure may shrink the cache below it, and normal writes grow it back.
- **Pinning** - pinned entries are never evicted by pressure rounds.
- **TTL** - expired entries go first in every round (they were free wins anyway).
- **Idle cache decay / proactive sweep** - independent and additive; all funnel through the same eviction machinery.
- **`indexCoherence.shared`** - pressure eviction is force-disabled on secondary realms (one eviction owner per shared index).

---

## Pinned Entries

Pin individual cache entries to protect them from eviction policies, proactive sweeps, and idle cache decay. Pinned entries still respect TTL expiry and count towards the total cache size - they simply cannot be removed by eviction.

Use pinning for critical assets that must remain cached regardless of storage pressure: offline-essential resources, user-selected downloads, license files, etc.

### API

| Method | Description |
|--------|-------------|
| `pin(cacheKey)` | Mark an entry as pinned - it survives all eviction and sweep operations |
| `unpin(cacheKey)` | Remove the pin - the entry becomes eligible for eviction again |

### Examples

<!-- docs:platforms js -->

**TypeScript (Web / Node)**

```ts
const cache = MediaCache.create({ storage, maxSizeBytes: 500 * 1024 * 1024 });

await cache.put("https://cdn.example.com/critical-asset.json", response);
await cache.pin("https://cdn.example.com/critical-asset.json");

// Later, to allow eviction again:
await cache.unpin("https://cdn.example.com/critical-asset.json");
```

<!-- docs:/platforms -->

<!-- docs:platforms ios -->

**Swift (iOS)**

```swift
let cache = MediaCache.create(config)
cache.pin("https://cdn.example.com/critical-asset.json")
cache.unpin("https://cdn.example.com/critical-asset.json")
```

<!-- docs:/platforms -->

<!-- docs:platforms android -->

**Kotlin (Android)**

```kotlin
val cache = MediaCache.create(context, config)
cache.pin("https://cdn.example.com/critical-asset.json")
cache.unpin("https://cdn.example.com/critical-asset.json")
```

<!-- docs:/platforms -->

<!-- docs:platforms cpp -->

**C++ (libmediacache)**

```cpp
cache.pin("https://cdn.example.com/critical-asset.json");
cache.unpin("https://cdn.example.com/critical-asset.json");
```

**C API**

```c
mc_pin(cache, "https://cdn.example.com/critical-asset.json");
mc_unpin(cache, "https://cdn.example.com/critical-asset.json");
```

<!-- docs:/platforms -->

<!-- docs:platforms flutter -->

**Flutter (Dart)**

```dart
await cache.pin("https://cdn.example.com/critical-asset.json");
await cache.unpin("https://cdn.example.com/critical-asset.json");
```

<!-- docs:/platforms -->

<!-- docs:platforms react-native -->

**React Native**

```ts
await cache.pin("https://cdn.example.com/critical-asset.json");
await cache.unpin("https://cdn.example.com/critical-asset.json");
```

<!-- docs:/platforms -->

### Behavior

- **Eviction policies** (LRU, LFU, Decay, custom): pinned entries are excluded from candidate selection
- **Proactive sweep**: pinned entries are never swept, even when the cache is over the target percentage
- **Idle cache decay**: pinned entries survive budget reduction during inactivity
- **TTL expiry**: pinned entries **are** removed when their TTL expires - pinning does not override TTL
- **Cache size**: pinned entries count towards `maxSizeBytes` / total cache size reporting
- **Persistence**: the pinned flag is saved to the index and survives app restarts

---

## Storage Layout & Filenaming

Two **orthogonal** knobs decide where every cached entry lives on disk:

| Knob          | Decides         | Where it lives                            |
| ------------- | --------------- | ----------------------------------------- |
| `location` / `name` / `basePath` | *Where the cache root is* | Platform-specific (cache dir, files dir, OPFS bucket, IDB DB, Cache API name). |
| `layout`      | *How each entry is laid out below the root* | One of `"mirror"` / `"flat"` / `"hashed"`. |

The two layers compose - `location` picks the bucket, `layout` decides the shape inside it. A third knob, `naming`, decides what the *file* itself is called when no explicit `filename` is supplied per request.

### `layout` (cache-level)

| Layout     | On-disk shape                                  | When to pick                       |
| ---------- | ---------------------------------------------- | ---------------------------------- |
| `"mirror"` (default) | `<root>/cdn.example.com/team/img.png` | URL hierarchy preserved as folders. Sibling URLs cluster naturally - easy to inspect via Finder / DevTools, predictable filesystem paths for downstream consumers (image libs, video players reading from disk). |
| `"flat"`   | `<root>/img.png` (or `img-<8-hex>.png` on collision) | Single dir, just basenames. Lowest path overhead, easiest to migrate into / out of. Distinct keys with the same basename automatically gain a deterministic `-<8-hex(cacheKey)>` suffix. |
| `"hashed"` | `<root>/<fnv1a64-hex(cacheKey)>/<basename>`        | Opaque, collision-free per-entry dirs; useful when keys may contain characters your filesystem dislikes. |

### `naming` (cache-level and per-request)

| Naming      | What ends up as the filename                                  |
| ----------- | ------------------------------------------------------------- |
| `"original"` (default) | The URL's last path segment (`img.png` from `cdn.com/team/img.png`). |
| `"uuid"`    | A freshly minted `<uuid>.<ext>` (extension preserved from the URL). |

Per-request `naming` always wins; otherwise the cache-level `naming` decides. An explicit per-request `filename` beats both: the entry is stored under exactly that name whatever the naming strategy. Both are honored on every binding (RN, Flutter, Capacitor, MediaCacheKit, Node, Web).

### Layout × Naming matrix

For URL `https://cdn.example.com/team/img.png` (no per-request overrides), each `(layout, naming)` pair lands at:

| layout \ naming        | `original`                               | `uuid`                                   | explicit `filename: "hero.png"`   |
| ---------------------- | ---------------------------------------- | ---------------------------------------- | --------------------------------- |
| `mirror`               | `cdn.example.com/team/img.png`           | `cdn.example.com/team/<uuid>.png`        | `cdn.example.com/team/hero.png`   |
| `flat`                 | `img.png`                                | `<uuid>.png`                             | `hero.png`                        |
| `hashed`               | `<fnv1a64-hex>/img.png`                  | `<fnv1a64-hex>/<uuid>.png`               | `<fnv1a64-hex>/hero.png`          |

Filename rules in mirror layout:

- `naming: "original"` → URL basename is preserved as the file (no nested folder).
- `naming: "uuid"` or an explicit `filename` → URL basename is **replaced** in the path, not turned into a folder. So `cdn.com/team/img.png` + `filename: "hero.png"` becomes `cdn.com/team/hero.png`. This avoids file-vs-folder collisions if a key is later renamed.

### Custom cacheKeys with slashes shape the on-disk tree

Mirror layout treats `/` as a path separator regardless of whether the key originated as a URL - slashes always become directory boundaries. This is the user-facing contract for callers who want to design their own on-disk layout via `options.cacheKey`:

```ts
// URL-shaped key - scheme stripped, path preserved
await cache.get('https://cdn.com/photos/sunset.jpg');
// → <root>/cdn.com/photos/sunset.jpg

// Custom cacheKey - slashes become real folders
await cache.get(srcUrl, { cacheKey: 'assets/images/hero.jpg' });
// → <root>/assets/images/hero.jpg

// Mix: custom key + explicit filename replaces the leaf
await cache.get(srcUrl, { cacheKey: 'assets/images/hero.jpg', filename: 'thumb.jpg' });
// → <root>/assets/images/thumb.jpg
```

Same behaviour on every binding (libmediacache C++, Node FS, OPFS, Cache API, IDB, RN, Flutter, Capacitor, MediaCacheKit) - `/` always means "make a folder".

### Configuring

```ts
// Web / JS core
import { MediaCache } from 'media-cache';

const cache = MediaCache.create({
  name: 'images',
  layout: 'mirror',          // default - preserve URL hierarchy
  naming: 'original', // default - URL basename
});
```

```swift
let cache = MediaCache.create(.init(
    name: "images",
    layout: "mirror",          // default
    naming: "original"         // default
))
```

```kotlin
val cache = MediaCache.create(ctx, CacheConfig(
    name = "images",
    layout = "mirror",          // default
    naming = "original", // default
))
```

```dart
final cache = await MediaCache.create(MediaCacheConfig(
  name: 'images',
  layout: 'mirror',          // default
  naming: 'original', // default
));
```

```ts
// Capacitor / Ionic
await MediaCache.create({
  name: 'images',
  layout: 'mirror',          // default
  naming: 'original', // default
});
```

### Web bindings

Layout is honored on every web adapter, but the storage primitives differ:

- **OPFS** - real nested directory handles via `getDirectoryHandle({ create: true })`. Mirror = real folders inspectable in Chrome DevTools' OPFS panel. Flat = single folder. Hashed = one opaque folder per entry.
- **Cache API** - synthesised request URLs (`https://media-cache.internal/<layout-shaped path>`). Mirror preserves URL segments so Cache API DevTools view groups entries by path.
- **IndexedDB** - flat KV at the storage layer; layout reshapes the IDB primary key string. Mirror keys naturally support prefix queries via `IDBKeyRange.bound(prefix, prefix + "\uffff")`.

---

## The Metadata Index: Adapters, Capability Tiers & Persistence

Every cache has **two persistence surfaces**, and they are configured
independently:

| Surface | Holds | Config | Default |
| --- | --- | --- | --- |
| **Data store** (`StorageAdapter`) | the binary blobs / byte ranges | `storage` | per-platform (Cache API on web; filesystem on native) |
| **Index store** (`IndexAdapter`) | the metadata index - keys, sizes, timestamps, tags, TTL, coverage, the packed video chunk table | `indexStorage` | the same adapter as `storage`, wrapped as a blob-tier index |

The index is always held in memory as a `Map` (so per-entry/per-chunk lookups on
the playback hot path are O(1) regardless of backend); the **adapter only governs
persistence** - how cheaply changes are written back and how the index is
re-hydrated on cold start.

### Capability tiers

Backends differ wildly in how cheaply they persist the index: a **blob** store
(Cache API / any KV) can only replace a whole value, while a **record** store
(IndexedDB / OPFS / SQLite / Redis) can touch one entry - or one chunk - in
place. Rather than force one shape, an `IndexAdapter` **declares its
capabilities** and the core picks the right strategy automatically. Custom
adapters implement only the mandatory tier-0 methods and work everywhere;
declaring higher tiers unlocks the granular fast paths.

| Tier | Capability flag | Adds | Backends |
| --- | --- | --- | --- |
| **0** | _(always required)_ | `getBlob` / `setBlob` / `deleteBlob` - one whole-value KV | Cache API, any KV, the default blob-tier wrapper |
| **1** | `granularEntries` | `getEntry` / `putEntry` / `deleteEntry` / `iterate` - one record per cache key | IndexedDB, OPFS, native C++, SQLite |
| **2** | `granularChunks` | `putChunk` / `deleteChunk` / `getChunks` keyed `[parentCacheKey, chunkId]` - per-segment rows for video | IndexedDB, OPFS, SQLite, Redis |
| **3** | `query` | `evictionCandidates(...)` - eviction ranked **by the backend** (`ORDER BY … LIMIT`) | SQLite, Redis (future) |
| - | `append` | random-access / append (delta logs) | OPFS / file |
| - | `atomic` | native atomic counters (Redis `HINCRBY`, SQLite `x=x+1`) for shared stats | Redis, SQLite |

The shape decision is **automatic, driven by the declared capabilities** - not a
user-facing knob:

| Declared | Persistence strategy | Resulting shape |
| --- | --- | --- |
| blob only | in-memory `Map` authoritative; whole-blob coalesced write-back (batched/debounced) | video chunks **packed** inside the parent entry |
| `granularEntries` | per-entry `putEntry` / `iterate`; adapter authoritative | one **record per entry**; chunks packed in the record |
| `+ granularChunks` | per-chunk `putChunk` / `deleteChunk` | **separate chunk rows** - no per-video rewrite |
| `+ query` | eviction pushed down to the backend | backend computes candidates; no full in-memory scan |

So a 1000-segment video that would rewrite the whole index on every segment at
the blob tier writes **one record** (tier 1) or **one chunk row** (tier 2) per
segment instead.

#### Tier-3 query pushdown

When an adapter declares `query: true` and implements `evictionCandidates`, the
core stops materializing + sorting the whole index for eviction and instead asks
the backend to rank candidates (`WHERE … ORDER BY … LIMIT`). Available in **both
cores** (JS `IndexAdapter.evictionCandidates` / C++
`IIndexAdapter::evictionCandidates`):

- **Only the ranking is replaced** - the policy's `onAccess` bookkeeping is
  untouched; state reaches the backend through ordinary tier-1 writes.
- The policy describes its ordering via `queryDescriptor()`: LRU →
  `lastAccessedAt asc`, LFU → `accessCount asc`, decay → the derived
  `decayRank = ln(score) + λ·lastAccessedAt` (ascending, `score <= 0` first) -
  order-equivalent to the in-memory effective-score sort. Custom policies (and
  decay with `sizeWeight`/`ageWeight`) return `null` and keep the in-memory path.
- **Freshness:** the core flushes its dirty keys to the adapter before every
  query round, so the backend never ranks stale rows.
- **Correctness never depends on the query:** returned keys are re-checked
  against the authoritative in-memory index (raced deletes/pins, in-flight
  downloads); chunk-granularity video parents, unrecognized `orderBy` values,
  empty pages, and adapter errors all fall back to the in-memory ranking.

The `tester-plugins` SQLite example adapter is the reference implementation
(generated columns over the record JSON + one `ORDER BY` query; note `decayRank`
needs `SQLITE_ENABLE_MATH_FUNCTIONS` for `ln()`).

<!-- docs:platforms web -->

### Built-in index adapters (web)

```ts
import {
  // record/granular index backends (tier 1 + 2)
  CacheApiIndexAdapter,    // one Response per entry/chunk in a dedicated Cache API bucket
  IndexedDBIndexAdapter,   // one IDB record per entry + a chunks store
  OPFSIndexAdapter,        // one file per entry/chunk under an OPFS dir
} from "media-cache/web";
import {
  MemoryIndexAdapter,        // ephemeral, blob-tier (tests / in-memory caches)
  StorageBackedIndexAdapter, // blob-tier wrapper over any data StorageAdapter (the default)
  BLOB_ONLY_CAPABILITIES,    // the all-false capability set, for custom blob adapters
} from "media-cache";

const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter({ cacheName: "media-data" }),
  // Granular index → per-record write-back, no whole-index rewrites:
  indexStorage: new CacheApiIndexAdapter({ cacheName: "media-index" }),
});
```

| Adapter | Import | Tiers | Notes |
| --- | --- | --- | --- |
| _(none - default)_ | - | 0 · 1 · 2 | Your data adapter's companion index, via `createIndexAdapter()` (`CacheApiIndexAdapter` for the default Cache API storage). A custom data adapter with no companion falls back to a blob-tier index under one namespaced key (`${name}::__meta_index__`). |
| `CacheApiIndexAdapter` | `media-cache/web` | 0 · 1 · 2 | One `Response` per record/chunk in a dedicated Cache API bucket. Config: `{ cacheName? }`. |
| `IndexedDBIndexAdapter` | `media-cache/web` | 0 · 1 · 2 | One IDB record per entry (indexed on `lastAccessedAt`) + a `[parentCacheKey, chunkId]` chunks store. Config: `{ dbName? }`. |
| `OPFSIndexAdapter` | `media-cache/web` | 0 · 1 · 2 | One file per record. Config: `{ directoryName?, layout? }` (`"hashed"` default, `"mirror"`, `"flat"` - same `StorageLayout` as data). |
| `MemoryIndexAdapter` | `media-cache` | 0 | Non-persistent; for tests / ephemeral caches. |
| `StorageBackedIndexAdapter` | `media-cache` | 0 | Wraps any binary `StorageAdapter` as a blob-tier index - the default. |

> **Native (C++ core).** On iOS / Android / desktop the index is **already a
> granular per-entry store** with the same coalesced write-back, backed by the
> `"filesystem"` adapter - the default, and registered by name like any other, so
> nothing needs configuring and nothing is privileged.
>
> How records are laid out is entirely that adapter's business: the core only
> tells it *"this is every entry there is"* on a full flush, and it answers with a
> **pack plus a delta tail** - one packed file for the whole set, then
> `entries.<gen>/<hash>.json` for each change after it. Writes stay O(changed) -
> the thing the tiers above are about - while a cold start reads one file instead
> of one per entry, and a 10k-entry index occupies **~6 MB rather than the 39 MB**
> that 10k small files allocate in 4 KiB blocks. Publishing a new pack is a single
> atomic pointer flip, so a crash lands on one whole generation or the other. A
> `shared` or read-through index keeps one file per record instead, since the core
> cannot claim to know the whole set when another realm writes it too.
>
> Both surfaces are also **host-swappable** by type name (an example **SQLite**
> backend you compile into your app, plus any user-authored C++ adapters) - see [Native pluggable backends (C++)](#native-pluggable-backends-c-swappable-storage--index) below.

<!-- docs:/platforms -->

### Index persistence cadence: `indexPersistence`

The index is persisted by **coalesced write-back**: a burst of mutations (e.g.
per-segment chunk-table updates during a download) is collapsed onto a debounced
background flush instead of rewriting on every change. Lifecycle flushes (on
`destroy()` / page hide) are always on, so a clean shutdown is durable; a hard
crash inside the debounce window loses only the last few ms of *index* updates -
the **data** is already on disk and a stale index just re-probes.

```ts
const cache = MediaCache.create({
  storage,
  indexStorage: new CacheApiIndexAdapter(),
  indexPersistence: {
    mode: "auto",        // 'auto' (default) | 'coalesced' | 'through'
    debounceMs: 100,     // quiet-period before a write-back fires
    maxDelayMs: 1000,    // cap: a steady write stream still flushes at least this often
    maxBatch: 256,       // flush after N pending changes regardless of the timer
    flushOnHidden: true, // also flush on destroy / pagehide / visibilitychange:hidden
  },
});
```

- `auto` (default) → **blob backend** ⇒ coalesced write-back; **granular backend**
  ⇒ through-capable.
- `coalesced` → always debounced write-back.
- `through` → persist each mutation immediately. Honoured **only on granular
  backends** (it's cheap there - one record per write); on a blob backend it
  warns and falls back to coalesced (a whole-blob write per mutation is O(n)).

### Cross-realm coherence: `indexCoherence`

For sharing **one index across realms** (multiple tabs / native processes /
replicas) - which strict naming (below) deliberately prevents within a single
realm - opt in on a **granular** backend:

```ts
const cache = MediaCache.create({
  storage,
  indexStorage: new CacheApiIndexAdapter(),
  indexCoherence: {
    shared: true,          // opt into cross-realm sharing (default false; implies readThrough, turns local sweeps OFF)
    readThrough: true,     // consult the shared backend on reads so another realm's create/delete is visible
    staleMs: 2000,         // re-read an entry only if the local copy is older than 2s (0/absent = every read)
  },
});
```

This is opt-in and granular-only; same-realm sharing is handled by strict naming,
not this. Under `shared: true` local periodic sweeps are disabled - designate one
holder as the eviction owner. The writing realm can push its pending records to
the shared backend at any explicit durability point with `cache.flushIndex()`.

Both config groups (and `flushIndex()`) exist with the same shape on the native
C++ core and all bindings (Swift, Kotlin, React Native, Flutter, Capacitor) -
the native per-entry filesystem index (or a custom granular backend such as the
SQLite example) is the shared store there.

### Multi-cache naming: index + data isolation

`name` is the **universal isolation prefix** applied to *both* surfaces: every
data key, the index, the range manifests and the composite sidecars are stored
under `${name}::…`. This is what lets two caches share one adapter without
colliding.

- **`name` is effectively required once 2+ caches share a storage backend.** Two
  live caches with the **same** resolved name on the **same** backend **throw** at
  construction (they would clobber each other's index). Two caches on *different*
  backends, or with *different* names, are fine.
- The name is **freed on `destroy()`**, so the re-open / HMR pattern works:

```ts
const cache = MediaCache.create({ storage, name: "images" });
if (import.meta.hot) import.meta.hot.dispose(() => cache.destroy());
```

<!-- docs:platforms js -->

### Writing a custom index adapter

Implement the **3 tier-0 methods** and it works everywhere (blob strategy);
declare higher tiers and implement them for a high-performance record/file
backend. The core never assumes more than tier 0.

```ts
import type { IndexAdapter, IndexCapabilities } from "media-cache";
import { BLOB_ONLY_CAPABILITIES } from "media-cache";

class RedisIndexAdapter implements IndexAdapter {
  // Declare what you implement - the core branches on this, no duck-typing.
  readonly capabilities: IndexCapabilities = {
    ...BLOB_ONLY_CAPABILITIES,
    granularEntries: true,
    granularChunks: true,
  };

  // Tier 0 - mandatory.
  async getBlob(cacheKey: string) { /* GET */ return null; }
  async setBlob(cacheKey: string, value: string) { /* SET */ }
  async deleteBlob(cacheKey: string) { /* DEL */ }

  // Tier 1 - because granularEntries is true.
  async getEntry(cacheKey: string) { /* HGETALL → CacheEntry */ return null; }
  async putEntry(entry) { /* HSET one record */ }
  async deleteEntry(cacheKey: string) { /* DEL */ }
  async *iterate() { /* SCAN → yield CacheEntry */ }

  // Tier 2 - because granularChunks is true.
  async putChunk(parentCacheKey, chunkId, meta) { /* HSET chunk field */ }
  async deleteChunk(parentCacheKey, chunkId) { /* HDEL */ }
  async getChunks(parentCacheKey) { /* HGETALL */ return {}; }
}
```

For **file-backed** custom adapters (OPFS / Node FS), the same key→path helpers
the built-in adapters use are exported from `media-cache`, alongside the
`StorageLayout` type so your adapter can accept the same `mirror` / `flat` /
`hashed` option:

```ts
import {
  fnv1a64Hex, mirrorPath, flatPathSafe, hashedPath,
  resolvePhysicalPath, sanitizeKeySegment,
} from "media-cache";
import type { StorageLayout } from "media-cache";
```

<!-- docs:/platforms -->

<!-- docs:platforms cpp -->

### Native pluggable backends (C++): swappable storage & index

On the native core (iOS / Android / desktop) **both** persistence surfaces are
host-swappable, selected **by type name** with an optional **scalar config map**
- exactly the mechanism used for [custom C++ eviction policies](#custom-c-eviction-policies-ios--android)
and [native cache plugins](#native-c-plugins). The default is the filesystem
backend (zero config, unchanged behaviour); you opt into another by naming it:

| Field | Selects | Config map |
| --- | --- | --- |
| `storageAdapterType` | the **data store** (raw byte blobs / ranges) | `storageAdapterConfig` |
| `indexAdapterType` | the **index store** (metadata records) | `indexAdapterConfig` |

Only a **string name + a handful of scalar params** ever cross the bridge - never
cache bytes. The core injects `basePath` into the config automatically, so a
factory always knows where to put its files. **Precedence:** an explicit adapter
object (in-process C++) → a registered `*Type` factory. Leaving `*Type` unset
resolves `"filesystem"` through that same registry, so the default is a name
rather than a special case - which means you can also state it explicitly, ask
whether it exists (`hasIndexAdapterFactory` / `hasStorageAdapterFactory`), or
**register your own `"filesystem"` factory to replace it**. An **unknown type
name is a hard error** at construction (it won't silently fall back to plaintext
filesystem - important for an encrypted store).

Every factory registry - storage and index adapters, eviction policies,
plugins, strategies - works the same way:

- **Registering a name again replaces its factory.** Replacing a built-in logs
  `extension.builtin_overridden`, so an override is never silent.
- **`unregister*Factory(name)` removes a registration** and returns whether
  there was one. Unregistering an override of `"filesystem"` brings the
  built-in back. The built-in itself can't be unregistered.
- **Registries are safe from any thread.** A factory runs outside the
  registry's lock, so it can use a registry itself.
- **A change applies from then on.** Adapters, policies and plugins are created
  with the cache, so existing caches keep theirs. A strategy is resolved the
  first time a cache uses its type, and then kept.

> **Results from an adapter that keeps no files.** When the stored bytes aren't
> one file - an adapter that can't hand back a path (SQLite, an encrypting
> adapter), or a video streamed with chunked storage - nothing is copied out to
> disk. The bytes are read through the adapter when you ask for them, so an
> encrypting adapter's bytes stay encrypted at rest:
>
> - **iOS (Swift) and Flutter:** `src` is empty; read the body with `data()`
>   (`Image.memory(await media.data())` on Flutter). Reading the empty `src` logs
>   `storage.src_unavailable` once per cache; Swift's `hasSrc` tells you without
>   the warning.
> - **Android (Kotlin):** `src` is a private `content://` URI that streams the
>   bytes through the cache, so Glide, Coil and `ImageView.setImageURI` load it as
>   they would a file; `data()` reads them the same way.
> - **Byte-range gets** return an empty `src`; read the window with
>   `readRange(cacheKey, from, to)` (`readBlocking` on Flutter). `stream()` always
>   reads through the adapter.
> - **React Native:** `data()` reads the body through the cache. On Android `src`
>   is the `content://` URI above; on iOS it is a `blob:` URL `<Image>` loads,
>   for bodies up to `maxInMemoryBodyBytes` (default 100 MB; larger ones get an
>   empty `src`, and `data()` still works). Either stays loadable while you hold the result, or until
>   `handle.release()` / `cache.release(cacheKey)`.
> - **Capacitor:** the body crosses the bridge once, so `src` is a `blob:` URL
>   the webview loads and `data()` returns the same bytes. Bodies over
>   `maxInMemoryBodyBytes` (default 100 MB) keep
>   an empty `src` (iOS) or the `content://` URI (Android), which the webview
>   can't load; use a file-backed adapter for those.
> - **`mapFile` / `mappedData`** return nothing, since there is no file to map.

#### Example SQLite backend (`"sqlite"`)

SQLite is **not bundled** in the cache core - keeping the shipped library slim
(no ~1 MB/arch amalgamation, no SQLite in your binary unless you ask for it). The
`"sqlite"` backend is instead provided as a **complete, copy-paste example** at
[`tester-plugins/sqlite_adapters_example.{h,cpp}`](native/tester-plugins/sqlite_adapters_example.cpp):
a single file that implements **both** the storage and index contracts over
SQLite and self-registers under the name `"sqlite"`. It's the worked reference for
["Writing a custom C++ adapter"](#writing-a-custom-c-adapter) below - compile it
into your app's native target (exactly like a demo plugin / eviction policy) and
select it by name:

```swift
// iOS (MediaCacheKit) - SQLite for the index, filesystem for bytes
let cache = MediaCache.create(CacheConfig(
    indexAdapterType: "sqlite"                       // one row per entry; in-place updates
    // storageAdapterType: "sqlite"                  // also available (blob-per-segment)
))
```

```kotlin
// Android - media-cache-android
val cache = MediaCache.create(context, CacheConfig(
    indexAdapterType = "sqlite",
    // optional - omit it and the core injects this cache's own basePath
    indexAdapterConfig = mapOf("path" to "${context.cacheDir}/mediacache/index.sqlite")
))
```

```typescript
// React Native / Capacitor (TypeScript)
const cache = await MediaCache.create({
  indexAdapterType: "sqlite",       // recommended: SQLite index, filesystem bytes
  // storageAdapterType: "sqlite",  // demonstration only - see note below
});
```

```dart
// Flutter (Dart)
final cache = await MediaCache.create(CacheConfig(
  indexAdapterType: 'sqlite',
  indexAdapterConfig: {'path': '$dir/index.sqlite'},
));
```

**Which half is actually worth using?**

- **Index → SQLite can be a genuine win for large caches.** `SqliteIndexAdapter`
  keeps one indexed row per entry, so lookups stay `O(log n)`. It also implements
  **tier-2 `granularChunks`**, so a 1000-segment video stores each segment as its
  own `chunks` row and a coverage change rewrites **only the changed chunk rows**
  - not a growing per-video index blob (which would be O(segments²) over a full
  download). Once you're holding thousands of entries, that indexed,
  incremental-update path scales far better than a flat-file index - this is the
  half we'd recommend reaching for.
- **Storage → keep the default filesystem.** `SqliteStorageAdapter` (bytes in a
  BLOB column) is provided **only to demonstrate** the storage contract - it's not
  a recommended production backend. Stuffing media bytes into SQLite gives up the
  filesystem store's `mmap`/zero-copy reads + `installFile` (adopt-in-place) fast
  paths and adds DB overhead, with no real upside for opaque blobs. Prefer the
  built-in filesystem storage (the default when you leave `storageAdapterType`
  unset); the one niche where the SQLite storage half is defensible is
  **chunk-stored** video, where each chunk is a single whole-row write. See the
  design notes for the full trade-offs.

In short: a common, sensible setup is `indexAdapterType: "sqlite"` **with the
filesystem storage default** (as the Swift snippet above shows) - SQLite where its
indexing pays off, the filesystem where raw byte throughput matters.

> **Don't vendor SQLite - fetch it.** The example `#include`s `sqlite3.h` but the
> amalgamation isn't committed. Run [`scripts/fetch_sqlite.sh`](scripts/fetch_sqlite.sh)
> once to pull a pinned, sha256-verified release into the git-ignored
> `tester-plugins/third_party/sqlite3/`, then point your app build at it. Bump the
> `VERSION` + checksums in that script to upgrade.
>
> **Compile-it-in (per platform).** All five tester apps already wire this up -
> copy their setup:
>
> | Platform | Add `sqlite_adapters_example.cpp` + `sqlite3.c` via |
> | --- | --- |
> | **Android** (RN / Flutter / Capacitor / native) | the app's `CMakeLists.txt` - `target_sources(... sqlite_adapters_example.cpp sqlite3.c)`, `-w` on the `.c`, defines `SQLITE_OMIT_LOAD_EXTENSION SQLITE_DQS=0 SQLITE_THREADSAFE=1`. |
> | **iOS - CocoaPods** (RN / Flutter / Capacitor) | the demo Podspec `source_files` glob (add `c`) + `pod_target_xcconfig` defines. |
> | **iOS - SwiftPM** (`test-app-ios`) | the C++ target's `cSettings`/`cxxSettings` (defines + header search path). |
> | **Desktop tests** (gtest) | `-DMC_BUILD_SQLITE_EXAMPLE_TESTS=ON` compiles it into `mediacache_tests`. |
>
> If you'd rather not vendor at all on iOS, link the **system** `libsqlite3`
> instead of fetching - Apple ships it (App-Store-safe). Android's NDK has no
> public system SQLite, so the fetch (or your own vendoring) is required there.

#### Writing a custom C++ adapter

Drop a `.cpp` into your **app's own native target** (not inside `libmediacache`),
implement `IStorageAdapter` and/or `IIndexAdapter`, and self-register a factory at
library-load - identical to the custom-eviction / plugin pattern. The factory
receives a `ScalarConfig` (with `basePath` injected); use the
`configString` / `configInt` / `configBool` helpers. The [SQLite example](native/tester-plugins/sqlite_adapters_example.cpp)
is a complete, both-surfaces reference; the snippet below is a storage-only one.
Without C++ in your toolchain, see [Writing an adapter in C](#writing-an-adapter-in-c).

**Encryption at rest belongs here, in a storage adapter** - not in a
[cache plugin](#cache-plugins), whose byte hooks only observe or reject. Wrap the
public `FilesystemStorageAdapter` so the files keep the default layout, and
transform the bytes on their way through. The
[`"xor-fs"` example](native/tester-plugins/xor_fs_adapter_example.cpp) is this pattern,
complete and tested, with a repeating-key XOR standing in for the cipher:

```cpp
// my_encrypted_store.cpp - compiled into your app target
#if __has_include(<CMediaCache/mediacache/storage_adapter.h>)
#  include <CMediaCache/mediacache/storage_adapter.h>   // iOS xcframework
#else
#  include <mediacache/storage_adapter.h>               // Android NDK source build
#endif
#include <filesystem>
#include <memory>
#include <vector>

class EncryptedFsStorage final : public mediacache::IStorageAdapter {
public:
    EncryptedFsStorage(std::filesystem::path dataDir, std::string keyId)
        : files_(std::move(dataDir)), keyId_(std::move(keyId)) {}
    // The core names the files; pass its path policy to the filesystem adapter.
    void attachPathResolver(PathResolver r) override { files_.attachPathResolver(std::move(r)); }
    void writeAt(std::string_view cacheKey, int64_t off, const uint8_t* d, size_t n) override {
        std::vector<uint8_t> sealed(d, d + n);
        crypt(sealed.data(), n, off);
        files_.writeAt(cacheKey, off, sealed.data(), n);
    }
    int64_t readAt(std::string_view cacheKey, int64_t off, int64_t len, uint8_t* dst) override {
        int64_t n = files_.readAt(cacheKey, off, len, dst);
        if (n > 0) crypt(dst, static_cast<size_t>(n), off);
        return n;
    }
    int64_t size(std::string_view cacheKey) override { return files_.size(cacheKey); }
    void    remove(std::string_view cacheKey) override { files_.remove(cacheKey); }
    int64_t totalBytes() override { return files_.totalBytes(); }
    // Caps stay at the default { mmap:false, installFile:false }: no file is
    // handed out or adopted, so every read comes back through readAt.
private:
    // The core reads and writes at arbitrary offsets, so use a cipher that can
    // start anywhere - e.g. AES-CTR with the counter derived from `off`.
    void crypt(uint8_t* bytes, size_t n, int64_t off);
    mediacache::FilesystemStorageAdapter files_;
    std::string keyId_;
};

__attribute__((constructor))   // fires at dlopen/load, before any cache is created
static void registerMyStore() {
    mediacache::registerStorageAdapterFactory("encrypted-fs",
        [](const mediacache::ScalarConfig& cfg) -> std::shared_ptr<mediacache::IStorageAdapter> {
            std::string base = mediacache::configString(cfg, "basePath", ".");
            return std::make_shared<EncryptedFsStorage>(
                std::filesystem::path(base) / "data",
                mediacache::configString(cfg, "keyId", "default"));
        });
}
```

Because the adapter turns off `mmap`, its results have no file (see "Results
from an adapter that keeps no files" above): the plaintext lives only in the
buffers you read into.

An `IIndexAdapter` is the same shape - implement `getEntry` / `putEntry` /
`removeEntry` / `iterate` / `getMeta` / `putMeta` (the core owns serialization;
your adapter just moves opaque record strings) and register with
`registerIndexAdapterFactory(...)`. Then select it from any host language:

> **Optional tier-2 (`granularChunks`).** A granular backend (SQLite / any
> row-store) can additionally implement `putChunk` / `removeChunk` /
> `removeChunks` / `iterateChunks` and advertise `caps().granularChunks = true`.
> The core then stores each HLS/DASH segment as **its own row** and rewrites only
> the chunks that actually changed on each flush (an O(changed) shadow-diff),
> instead of packing the whole chunk table into the parent record and rewriting
> it per segment (O(segments²) over a download). These methods are **additive and
> default to no-ops**, so a tier-0/1 adapter that ignores them keeps working
> unchanged; the core only calls them when the capability is declared. The
> [SQLite example](native/tester-plugins/sqlite_adapters_example.cpp) implements them
> against a `chunks(parent, id, record)` table.

```typescript
storageAdapterType: "encrypted-fs",
storageAdapterConfig: { keyId: "k1" }
```

#### App build wiring

The adapter `.cpp` compiles into your app exactly like a custom eviction policy /
plugin - the factory's `__attribute__((constructor))` runs when the binary loads:

| Framework | How the `.cpp` is compiled in |
| --- | --- |
| **RN / Flutter / Capacitor - Android** | app-level `CMakeLists.txt` builds `libapp_adapters.so`, links the prebuilt `mediacache_jni`; `System.loadLibrary` at startup runs the constructor. |
| **RN / Flutter / Capacitor - iOS** | add the `.cpp` to the app's Xcode target; it sees the `mediacache/` headers via the Pod / xcframework. |
| **Native Swift / Kotlin app** | same as the [custom C++ eviction setup](#custom-c-eviction-policies-ios--android) - Xcode target / `externalNativeBuild`. |

> Register **before** the cache is created. `__attribute__((constructor))` covers
> this once the library is loaded; on Android make sure the app's adapter `.so` is
> `System.loadLibrary`'d during startup (as the tester apps do for plugins).

#### Writing an adapter in C

Either backend can also be written against the C vtables in
`mediacache_ext.h`. That's the route for a language with no C++ interop -
Rust, Zig, Go via cgo, Dart FFI - since all it needs is to export C functions.
The core wraps the vtable in an `IStorageAdapter` or `IIndexAdapter`, so a C
adapter is selected, called and contained exactly like a C++ one. The
[`"c-memory"` example](native/tester-plugins/memory_adapters_example.c) is a
complete reference in plain C99: storage, plus an index with the
granular-chunks tier. The core's test suite runs it through the same
conformance tests as the built-in filesystem adapters, once as written and
once with every call completed from another thread.

A storage adapter needs three methods:

```c
#include <mediacache/mediacache.h>

static void kv_write_at(void* self, mc_str_t key, int64_t offset,
                        const uint8_t* data, size_t len, mc_call_t* call) {
    if (kv_write(self, key.ptr, key.len, offset, data, len) != 0) {
        mc_call_fail(call, MC_ERROR_STORAGE_ERROR, "write failed");
        return;
    }
    mc_call_complete(call, MC_CALL_OK);
}

static void kv_read_at(void* self, mc_str_t key, int64_t offset,
                       uint8_t* dst, size_t len, mc_call_t* call) {
    int64_t n = kv_read(self, key.ptr, key.len, offset, dst, len);
    if (n < 0) {
        mc_call_complete(call, MC_CALL_NOT_FOUND);  // no such object: a miss
        return;
    }
    mc_call_set_int(call, n);                       // bytes read; 0 at or past the end
    mc_call_complete(call, MC_CALL_OK);
}

static void kv_remove(void* self, mc_str_t key, mc_call_t* call) {
    kv_delete(self, key.ptr, key.len);              // absent is not an error
    mc_call_complete(call, MC_CALL_OK);
}

static int kv_create(void* factory_data, const char* config_json, void** out_self) {
    *out_self = kv_open(config_json);               // {"basePath": ..., plus your params}
    return *out_self != NULL ? 0 : 1;               // non-zero fails mc_create
}

static const mc_storage_adapter_vtable_t kKvStorage = {
    .struct_size = sizeof(mc_storage_adapter_vtable_t),
    .destroy = kv_close,                            // once, when the last cache lets go
    .write_at = kv_write_at,
    .read_at = kv_read_at,
    .remove = kv_remove,
};

// Once at startup, before a cache that uses it is created:
mc_register_storage_adapter("kv-store", &kKvStorage, kv_create, NULL, NULL);
```

Any binding then selects it with `storageAdapterType: "kv-store"`, exactly as
it would a C++ adapter. From C you can also skip the registry and hand a single
cache its own instance: `config.storage_adapter =
mc_storage_adapter_wrap(&kKvStorage, self)`. `mc_create` takes the instance
over, even when it fails.

Where it differs from C++:

- **Failing.** Where C++ would throw, call `mc_call_fail` with an `MC_ERROR_*`
  code. The cache handles it the same way (see
  [When an adapter, policy or plugin throws](#when-an-adapter-policy-or-plugin-throws)).
  A `create` that returns non-zero fails `mc_create` with `EXTENSION_FAILED`.
- **A backend that can't read its bytes back** completes `read_at` with
  `MC_CALL_UNSUPPORTED`. The read then fails with `STORAGE_UNREADABLE`
  instead of looking like a cache miss.
- **Files are opt-in by method, not by caps.** Implement `file_path` and the
  core may `mmap` your file and hand it out as the result's file. Implement
  `install_file` and `putFromPath` adopts the source file instead of copying it
  through `write_at`. Leave either NULL to turn it off, as `xor-fs` does.
- **`size` and `total_bytes` are optional.** The core takes sizes from the
  index and from what it has written, not from the adapter, so leaving them
  out costs nothing today.
- **Logging and paths** come from the host handed to `attach`: `mc_ext_log`
  emits through the owning cache's logger, with its `cacheId`, and
  `mc_ext_resolve_path` gives the path the cache's layout picks for a key, for
  an adapter that keeps files of its own.
- **Threading.** Storage methods run under the cache's store lock, from any
  core thread. A runtime that can't answer synchronously on a foreign thread,
  such as Dart's `NativeCallable.listener`, sets `MC_EXT_DEFERS` and completes
  each call later.

An index adapter has the same shape: `get_entry`, `put_entry`, `remove_entry`,
`iterate`, `get_meta` and `put_meta`, moving opaque record strings. The
granular-chunks and query tiers are declared in `caps`, and registration
fails if a declared tier is missing a method. The full vtables are in the
[C API reference](#extensions-mediacache_exth).

<!-- docs:/platforms -->

---

## Inserting Entries Manually: `put()`

Most callers reach for `get(url)` and let the cache handle the fetch. `put(url, data, options)` is the escape hatch for the cases where you already have the bytes in hand (or on disk) and just want them in the cache:

- assets shipped inside your app bundle that you want addressable through the same `cache.get(...)` surface as remote assets,
- responses you fetched yourself (e.g. behind a custom auth layer the cache can't see),
- a downloader (Background Downloads, your own range-fetcher) that wrote to a temp file and now wants the cache to take ownership,
- pre-warming a cache from a server-signed payload during boot.

```ts
// Bytes you already have. They cross the bridge once and live on disk
// from then on - no fetch, no refetch unless the entry expires.
const arrayBuffer = await someBundleLoader();
await cache.put("https://cdn.example.com/asset.bin", arrayBuffer, {
  strategy: "stale-while-revalidate",
  headers: { Authorization: "Bearer xyz" },
  ttl: 86_400, // seconds
});
```

### Three input shapes: bytes, base64, or file-path

`data` is a discriminated union (`PutData`) so the same `put()` covers every common "I have this thing - store it" shape without a verbose options soup:

| Input | When to use | Behaviour |
|---|---|---|
| `ArrayBuffer` / `Uint8Array` | You already have the bytes in JS / Dart / Swift / Kotlin memory | Fastest in-memory path; on Flutter / Capacitor / Swift / Kotlin / **React Native (both old and new arch)** the bytes go straight to native via a synchronous JSI host fn (zero-copy, no base64). The base64-over-JSON-bridge wire format is preserved as a fallback for the install-not-yet-landed window - see *Wire format on React Native* below |
| `string` (base64) | Bytes already arrived base64-encoded (e.g. signed payload, JWT body) | Decoded once before reaching the cache |
| `{ path: string, move?: boolean }` | A downloader / `expo-file-system` / `react-native-fs` / Capacitor `Filesystem` / Background Downloads task wrote to a real on-disk file | **Zero-copy.** Native uses `rename(2)` (atomic when src + cache are on the same filesystem; falls back to `copyFile` + `unlink` across filesystems for `move = true`, plain `copyFile` for `move = false`). Bytes never enter user-space buffers. |

```ts
// 1. Binary
await cache.put("https://cdn/x.bin", uint8Array);

// 2. Base64 (never ambiguous with file paths - paths use the { path } shape)
await cache.put("https://cdn/x.bin", "aGVsbG8tYmFzZTY0");

// 3. File-path. `move: true` adopts the file (rename); `move: false` (default)
//    leaves the source in place. `file://...` URIs from expo-file-system /
//    Capacitor Filesystem.getUri() are accepted - the SDK strips the scheme.
const tmp = `${FileSystem.cacheDirectory}downloaded.bin`;
await downloadTo(tmp);
await cache.put("https://cdn/x.bin", { path: tmp, move: true });
```

`options.filename` overrides the on-disk filename. For file-path puts it defaults to `basename(path)`; for binary / base64 it defaults to the cache key.

**Web has no file-path equivalent.** `put({ path })` throws a clear "not available on this platform" error in the Capacitor web shim, the JS-core service-worker / browser environment, and the JS-core fallback path when no Node `fs` is reachable. Pass `ArrayBuffer` / `Uint8Array` / base64 there instead - the bytes go to the storage adapter (Cache API / OPFS / IndexedDB / memory) the normal way.

### URL is optional: pass `null` for key-only entries

When you don't have a refetch URL (e.g. the bytes came from a one-shot signed-URL endpoint, or there simply is no canonical URL), pass `null` and supply `cacheKey` instead. Key-only entries are **never refetched** - once they expire, eviction simply removes them.

```ts
await cache.put(null, arrayBuffer, { cacheKey: "intro-video" });
// later
const cached = await cache.get("intro-video", { strategy: "cache-only" });
```

Passing `null` without `cacheKey` throws synchronously on every binding (web, RN, Flutter, Capacitor, Swift, Kotlin) - the cache has nothing to address the entry by.

### Options persist on the entry: last-write-wins

Whatever `CacheRequestOptions` you pass to `put()` (or `get()`) are stored on the resulting `CacheEntry` as **request defaults**. The next time the cache fetches that URL - for SWR revalidation, TTL refetch, or on-demand `get()` - those defaults are replayed via a 3-tier resolver:

```
call-level options  >  entry.requestDefaults  >  cache-level config
```

So a `put()` with `headers: { Authorization: "Bearer xyz" }` keeps that auth header on every later refetch - without the calling code having to remember to re-supply it. A subsequent `get(url, { headers: { ... } })` overrides the persisted defaults for that one call, then writes the merged result back as the new defaults (last-write-wins).

`resolveSignedUrl` is the only request option that **isn't** persisted - it's a JS function, not serialisable. It stays a cache-level config (or per-call) only.

### Cross-platform shape

| Surface       | Bytes / base64 signature                                                                                  | File-path signature |
|---------------|-----------------------------------------------------------------------------------------------------------|---------------------|
| TypeScript    | `cache.put(url \| null, ArrayBuffer \| Uint8Array \| string, options?)`                                    | `cache.put(url, { path, move? }, options?)` (Node FS only - throws on web / SW) |
| React Native  | identical - bytes go straight to native via JSI on both arches (synchronous host fn `__mc_writeBytes`, zero-copy `ArrayBuffer`); base64-over-bridge fallback covers the install-not-yet-landed window | `backend.put(url, { path, move? }, options?)` - JS layer strips `file://` URIs from `expo-file-system` / `react-native-fs` automatically |
| Flutter       | `cache.put(url, Uint8List, options: PutOptions(...))`                                                     | `cache.putFromPath(url, srcPath, move: false, options: PutOptions(...))` |
| Capacitor     | `cache.put(url, data: Uint8Array \| ArrayBuffer \| string, options?)`                     | `cache.put(url, { path, move? }, options?)` - native engine; strips `file://` URIs from `Filesystem.getUri()` automatically. The JS engine throws (no file system to read from) |
| Swift         | `try cache.put(url, data: Data, options: PutOptions(...))`                                                | `try cache.put(url, filePath: srcPath, move: false, options: PutOptions(...))` |
| Kotlin        | `cache.put(url, byteArray, PutOptions(...))` (or `putBlocking(...)`)                                       | `cache.putFile(url, srcPath, move = false, options = PutOptions(...))` (or `putFileBlocking(...)`) |

All bindings enforce the same `cacheKey-required-when-url-is-null` rule and surface the persisted defaults via `entry.requestDefaults` (or `RequestDefaults` on Swift/Kotlin/Flutter). File-path puts that name a source inside the cache's storage tree are rejected to avoid corrupting the index.

The envelope carries `strategy`, `priority`, `ignoreServerHeaders`, `includeQueryString`, `credentials`, `naming`, `version`, `headers`, `retry`, and `refetchable` - the last derived from the entry holding a non-empty URL, so a key-only `put()` reads back as `refetchable: false`. Swift exposes `retry` as the raw `retryConfigJson` string; every other binding decodes it. `tags` sits on the entry itself rather than in this envelope, since an item carries tags whatever request shape created it. `make check-entry-parity` fails if a binding stops surfacing one of them.

<!-- docs:platforms react-native -->

### Wire format on React Native: JSI fast path + bridge fallback

`MediaCache.put(url, bytes, options)` on RN dispatches through a two-tier chain that mirrors the body-read fast path (`__mc_readBytes`):

1. **JSI fast path (`globalThis.__mc_writeBytes`).** A synchronous JSI host fn installed by the native module. Reads the JS-heap `ArrayBuffer` zero-copy via `jsi::ArrayBuffer::data(rt)`, walks the options object field-by-field via JSI, looks the cache instance up via a process-wide `mediacache::rn::InstanceRegistry`, and calls `mediacache::MediaCache::put(...)` directly - **no base64, no JSON marshalling, no async bridge round-trip**. Available on every architecture (old, new with the bridge, bridgeless) and on both Hermes and JavaScriptCore, iOS and Android. Installed from the platform module's synchronous `installJSI()`, and on iOS also from `getTurboModule:` via the JS-thread `CallInvoker` (covers iOS bridgeless, where `RCTBridge` is nil).
2. **Bridge fallback (`nm.put(instanceId, url, base64, options)`).** Standard async TurboModule / `RCT_EXPORT_METHOD` returning the resolved key. Bytes are base64-encoded in JS, shipped as a JSON string, decoded native-side. Always correct on every RN runtime; strictly slower than JSI (+33% transit, base64 encode in JS, JSON marshal). Used only when the JSI install hasn't landed yet (typically a microsecond window between TurboModule construction and the eager `CallInvoker` install on bridgeless), or in test environments that mock the native module without JSI.

Base64 string inputs (e.g. signed payloads) are decoded to an `ArrayBuffer` in JS once before entering the JSI host fn. `Uint8Array` views with non-zero `byteOffset` (from `subarray()` / `SharedArrayBuffer`) are repacked into a tightly-aligned `ArrayBuffer` so the C++ side reads `data(rt)` with no offset accounting.

You can verify the fast path is live in JS via `typeof globalThis.__mc_writeBytes === 'function'` (the SDK's Detox e2e suite does exactly this on every device run). The cache instance lifetime in the registry is bounded by `MediaCacheModule.create()` / `destroy()` - `unregisterInstance` runs *before* the C++ pointer is freed, so racing JSI puts on the JS thread can never resolve a freed pointer.

### Index & state sharing on React Native: JSI fast path + bridge fallback

The same JSI machinery powers the **reactive state layer** (`useCachedEntry`, `useCacheStats`, and the Redux / MobX / Zustand bindings). All of those read from a single `BackendCacheStore`, whose job is to keep an immutable JS snapshot of the cache index + aggregated counters in sync with the C++ source of truth. There are two transports for that sync:

1. **JSI fast path (`globalThis.__mc_index`).** A plain JS object carrying six synchronous host functions, installed by the native module alongside `__mc_readBytes` / `__mc_writeBytes`. Each takes the JS-visible `instanceId` and resolves the live `mediacache::MediaCache*` through the process-wide `InstanceRegistry`, reading the canonical C++ `CacheIndex` (an `unordered_map<cacheKey, CacheEntry>`) directly - **no JSON serialization, no async bridge hop**:

   | Host fn | Reads | C++ call |
   | ------- | ----- | -------- |
   | `__mc_index.get(id, cacheKey)` | one entry by key (O(1)) | `getMetadata(cacheKey)` |
   | `__mc_index.keys(id)` | top-level keys | `listAll()` → filter |
   | `__mc_index.size(id)` | top-level entry count | `listAll()` → filter |
   | `__mc_index.entries(id)` | all `[cacheKey, entry]` pairs | `listAll()` → filter |
   | `__mc_index.stats(id)` | 5-field `BackendCacheStats` | `stats()` |
   | `__mc_index.metrics(id)` | 16-field `BackendCacheMetrics` | `metrics()` |

   With this path the store hydrates (`entries()`), patches per-event (`get(cacheKey)`), and refreshes its `metrics`/`queue` snapshot slices (`stats()` / `metrics()`) **synchronously** - the per-event metrics refresh makes zero bridge calls.

2. **Bridge fallback (`backend.listAll()` / `getEntry()` / `stats()` / `metrics()`).** Standard async TurboModule calls returning JSON. Always correct on every RN runtime; used on web, before the lazy Android install lands, in mocked-native test environments, and on **any host object predating the `stats`/`metrics` fns** (each is probed independently and degrades on its own).

**Layering - what actually holds the data:**

```
C++ unordered_map<cacheKey, CacheEntry>       ← single source of truth
  └─ globalThis.__mc_index (sync host fns)    ← zero-bridge reads, callable from plain JS
       └─ BackendCacheStore (immutable snapshot)
            └─ Redux / MobX / Zustand / hooks  ← wrap the store's snapshots
```

The store still materializes an immutable `Record<cacheKey, StoreEntry>` snapshot - that copy is **required** by React's `useSyncExternalStore` contract (and the state-manager bindings built on it); you can't hand a consumer a live, mutating C++ map. But because reads are synchronous straight from C++, that JS snapshot is a cheap derived projection - not an independently-maintained mirror kept in step over an async bridge.

**Install timing.** Like the body fast path, install is **eager on iOS** (synchronous `installJSI()` + `CallInvoker` from `getTurboModule:`) but **lazy on Android** (it lands on the first body read / put). To stay correct regardless, the store **re-probes `globalThis.__mc_index` on every read** rather than binding once at construction - so a store created before the first trigger transparently adopts the fast path the moment JSI lands, instead of being pinned to the bridge fallback. `getBoundIndex(instanceId)` is the helper that wraps the raw host object into an `instanceId`-bound view; it returns `null` (→ bridge fallback) when the object is absent or the `instanceId` is unknown.

You can verify the fast path is live in JS via `typeof globalThis.__mc_index?.get === 'function'`. It's exercised end-to-end by the Detox case `tier3 jsi index: zero-copy index is installed and matches the bridge` in `examples/rn/e2e/cache-integration.test.ts`, which asserts that entries, `keys()`/`size()`, **and** `stats()` / `metrics()` read through `__mc_index` match the bridge byte-for-byte.

> `__mc_index` is an internal transport, not application API. App code should use `cache.get()` / the hooks / your state manager - those pick the fast path automatically.

### Bridge-free downloads on React Native (JS core): `downloadToStorage`

> **Applies only to the JS core on RN native** (e.g. Expo-managed apps that can't ship the C++ module). If you use the native C++ core, downloads are already bridge-free and stream-while-caching - this section doesn't apply.

On RN, the JS core's **download path** normally crosses the bridge twice: the network response is delivered into the JS heap (`fetch` → `ArrayBuffer`), then shipped *back* over the bridge to disk (`StorageAdapter.write`, base64 / ascii array). The read-for-render path is already bridge-free - the JS core returns `src` as a `file://` URI over the on-disk path, so `<Image source={{ uri: src }}>` reads natively; bytes only re-enter JS if you explicitly call `body.data()/text()/json()`.

The three bundled RN storage adapters each implement an **optional** `downloadToStorage(cacheKey, url, init)` that routes the download through their library's native fetch-to-disk API, so **payload bytes go network → disk natively and never enter the JS heap or cross the bridge**:

| Adapter | Native download API used |
| ------- | ------------------------ |
| `BlobUtilStorageAdapter` | `ReactNativeBlobUtil.config({ path }).fetch('GET', url, headers)` (native byte-progress) |
| `RNFSStorageAdapter` | `RNFS.downloadFile({ fromUrl, toFile, headers, begin, progress })` (native byte-progress) |
| `ExpoStorageAdapter` | `FileSystem.downloadAsync(url, fileUri, { headers })` (no progress callback) |

No app code changes - just construct the cache with one of these adapters. The engine picks the native path automatically when **all** of the following hold; otherwise it falls back to the standard `fetch → write` path, byte-for-byte identical to before:

1. the storage adapter implements `downloadToStorage`,
2. **no custom `Fetcher`** (`request`) is configured - a native download bypasses your transport seam entirely, so honoring it would silently ignore your fetcher (axios, instrumented/proxied transport),
3. **no `cacheWillWrite` plugin** is registered - those rewrite the bytes in JS (encryption, recompression), which requires them in the heap,
4. the request is **not a conditional revalidation** - a native downloader streams the response body to disk, so a `304` (empty body) would leave the staged file empty with nothing to commit. Revalidations (tiny) stay on the JS path; the expensive *initial* download takes the native path.

What still works unchanged on the native path: **TTL / `ETag` / `Last-Modified`** (parsed from the response status + headers the adapter returns - no body needed), **download progress** (native byte callbacks, where the lib exposes them), and **retry / strategy / signed-URL resolution** (all stay in JS - only the transport changed; signed URLs are resolved in JS, then handed to the native downloader as a plain URL).

**Staging & commit (crash- and 403-safe).** The native download streams to a `<cacheKey>.part` **staging file** and is only **committed** (atomically moved onto the final `cacheKey` via the adapter's optional `move()`, or read+write+delete fallback) **after** the response is verified `2xx` and length-checked. A `403` / `4xx` / `5xx` (or a transient/aborted download) discards the staging file and leaves any **pre-existing cached file at `cacheKey` completely untouched** - so a stale signed-URL `403` never corrupts or deletes good cached bytes; the engine just re-resolves and retries. (The C++ core achieves the same guarantee differently - it status-gates `writeRange` so an error body never enters the range index.)

#### Trade-offs

**What it buys** (for the common case - plain `fetch`, no byte transforms): no JS-heap transit of payload bytes on download, native I/O + native progress, and bounded JS memory regardless of file size.

**What it does *not* buy** (still C++-core-only): **stream-while-caching** (the JS path can't read a file while it's being written - the original reason the C++ core exists), zero-copy `mmap` reads, and a native download queue / priority manager.

**Costs:** it introduces a *second* transport the `Fetcher` never sees - the one part that genuinely cuts against the library's "single pluggable networking seam" design, which is why it's gated off whenever a custom fetcher is present. It's **additive and low-risk** (an optional adapter method with graceful fallback), but it optimizes a path most native users shouldn't be on: a nice-to-have for JS-core-on-native, not a replacement for the C++ core.

```ts
import { MediaCache } from 'media-cache/react-native';
import { BlobUtilStorageAdapter } from 'media-cache/react-native';
import ReactNativeBlobUtil from 'react-native-blob-util';

// Downloads now stream straight to disk - no bytes through the JS bridge.
const cache = MediaCache.create({
  storage: new BlobUtilStorageAdapter({ blobUtil: ReactNativeBlobUtil }),
});
await cache.get('https://cdn.example.com/large.mp4'); // network → disk, natively
```

<!-- docs:/platforms -->

---

## Zero-Copy Mapped Reads

MediaCache uses `mmap` internally for all disk reads (POSIX) via the `MappedFile` class. The `readBlockingInto` path already avoids a `read()` syscall by sourcing bytes directly from the kernel page cache, but it still `memcpy`s into the caller's buffer.

The `mapFile` / `mappedData` API goes one step further: it hands the caller a **long-lived memory mapping** of the cached file with **no copy at all**. The mapping stays valid until the caller releases it.

### API

<!-- docs:platforms cpp -->

**C++:**

```cpp
auto mapped = cache->mapFile(cacheKey);       // std::optional<MappedFile>
if (mapped) {
    const uint8_t* ptr = mapped->data(); // direct pointer into mmap'd pages
    size_t len = mapped->size();
    // ... decode, pass to GPU, etc.
}   // mapping released on destruction
```

<!-- docs:/platforms -->

<!-- docs:platforms ios -->

**iOS (Swift):**

```swift
if let data = cache.mappedData(forCacheKey: result.cacheKey) {
    // data.bytes points directly at mmap'd pages - zero heap allocation
    imageView.image = UIImage(data: data)
}
```

The returned `Data` is backed by `NSData(bytesNoCopy:length:deallocator:)`. The mmap is released when the `Data` is deallocated - no manual cleanup needed.

<!-- docs:/platforms -->

<!-- docs:platforms android -->

**Android (Kotlin):**

```kotlin
cache.mapFile(cacheKey)?.use { mapped ->
    // mapped.buffer is a DirectByteBuffer over mmap'd memory
    val channel = Channels.newChannel(ByteArrayInputStream(ByteArray(0)))
    // ... pass to decoder, write to texture, etc.
}
```

`MappedCacheData` implements `Closeable`. The `use { }` block ensures the mmap is released. The `buffer` property is a `java.nio.DirectByteBuffer` pointing at the mapped pages - the JVM never allocates a heap copy.

<!-- docs:/platforms -->

### When to use it

| Scenario | Recommended API |
|----------|----------------|
| Image library integration (Kingfisher, Glide) | `get()` + read from file path, or `mappedData` for zero-copy |
| Custom image/texture decoder | `mapFile` / `mappedData` - avoids heap allocation entirely |
| Passing data to GPU (Metal, Vulkan) | `mapFile` - pointer is suitable for GPU upload |
| ExoPlayer / AVPlayer streaming | `readBlockingInto` - designed for pull-based chunk reads |
| Web / JS | Not applicable - browser handles memory management |

### How it works internally

```
get(url) → CachedMedia.src (file path)
                 ↓
mapFile(cacheKey) → wholeFile(cacheKey, totalSize)   (none on a storage adapter that keeps no files)
                 ↓
           MappedFile(path)
                 ↓
         mmap(NULL, size, PROT_READ, MAP_PRIVATE, fd, 0)
                 ↓
     iOS: NSData(bytesNoCopy:deallocator:)  →  Swift Data
     Android: JNI NewDirectByteBuffer       →  Kotlin MappedCacheData
     C++: std::optional<MappedFile>         →  raw pointer
```

The mapping is read-only (`PROT_READ | MAP_PRIVATE`). Multiple callers can hold simultaneous mappings of the same file without interference.

---

## Cache maintenance & reconciliation

The in-memory index is the runtime source of truth - `load()` only hydrates it
(cheap, no O(n) disk probes at startup). Two mechanisms keep the index and the
bytes on disk honest over time.

<!-- docs:platforms cpp -->

### Lazy self-heal on access (native)

A cache **hit whose blob was deleted out from under the index** (an OS cache
purge, a manual file delete) doesn't serve a broken result or silently keep a
phantom entry. On access the strategy engine hydrates the key's coverage, and if a
**non-composite** entry that *claims* data has its blob **confirmed gone**, it
drops the entry and refetches - so `has()` / stats stay truthful and the next read
repairs itself. The check is deliberately conservative: it prunes only when the
data is *provably* absent (a whole-file filesystem backend whose file is missing),
never for composite videos or backends whose bytes it can't cheaply verify, so it
**never deletes recoverable data**.

<!-- docs:/platforms -->

### `sync()`: keeping the index and the disk in agreement

The index says what the cache believes it has; the disk is what it actually
has. They drift - the OS purges a cache directory, a process dies mid-write, a
previous version of your app wrote files this one doesn't recognise. Sync walks
both and reconciles them.

Every platform runs one pass shortly after init, and it **repairs without
deleting**: an entry whose recorded size no longer matches its bytes is
corrected, and nothing else is touched. That default is deliberate. A pass that
deletes on the way up would, on the one launch where something else is wrong -
a rolled-back app version, an extension writing to the same directory - throw
away files the app could still have used.

You get deletion by asking for it, in either of two ways:

- `sync: { removeOrphanedFiles: true }` lets the automatic passes delete as
  well as repair.
- `cache.sync()` called by hand is stricter than an automatic pass regardless:
  it drops rows whose bytes are gone, because you asked the index to reflect
  reality. Pass `{ removeOrphans: true }` to have it delete unclaimed files too;
  omit it and it inherits `sync.removeOrphanedFiles`.

The result reports `repairedEntries`, `orphanedEntries`, `orphanedFiles` and
`removedFiles`, and the pass emits `cacheSyncOrphaned` per orphan plus
`cacheSyncCompleted` when it finishes.

<!-- docs:tabs fences -->

```typescript
// Vanilla JS / TypeScript
const r = await cache.sync()                      // inherits sync.removeOrphanedFiles
await cache.sync({ removeOrphans: true })         // …or force deletion for this call
console.log(r.repairedEntries, r.orphanedEntries, r.orphanedFiles, r.removedFiles)
```

```typescript
// React Native
const r = await cache.sync()                      // inherits sync.removeOrphanedFiles
await cache.sync({ removeOrphans: true })
```

```typescript
// Ionic / Capacitor
const r = await cache.sync()                      // inherits sync.removeOrphanedFiles
await cache.sync({ removeOrphans: true })
```

```dart
// Flutter
final r = await cache.sync();                     // inherits sync.removeOrphanedFiles
await cache.sync(removeOrphans: true);
```

```swift
// iOS / Swift
let r = cache.sync()                              // inherits sync.removeOrphanedFiles
_ = cache.sync(removeOrphans: true)
```

```kotlin
// Android / Kotlin
val r = cache.sync()                              // inherits sync.removeOrphanedFiles
cache.sync(removeOrphans = true)
```

```cpp
// C++ / desktop
auto r = cache.sync();                            // std::nullopt - inherits config.sync.removeOrphanedFiles
cache.sync(true);

// C API - three-state: <0 inherit, 0 force off, 1 force on
mc_sync_result_t cr = mc_sync(cache, -1);
```

<!-- docs:/tabs -->

Three details keep it from being destructive by accident:

- **Composite/range-aware** - HLS/DASH/streamed videos are verified against their
  RangeStore coverage, not a single blob at `entry.cacheKey`, so a valid multi-file
  video is never mistaken for an orphan.
- **Restart-safe** - coverage is hydrated before judging, so a freshly-restarted
  process doesn't false-positive valid entries.
- **Blind to in-flight writes** - automatic passes skip keys with a download in
  flight, which between the row landing and the bytes landing are
  indistinguishable from dead ones.

Set `periodic: true` (or just an `intervalMs`) to reconcile on a timer as well.
On native the startup pass runs on its own thread, so a large cache doesn't
delay your first frame.

---

## Service Worker: Do You Need One?

<!-- docs:platforms web -->

MediaCache is fully usable on the web **with or without** a Service Worker -
the API is identical either way and nothing breaks if you skip it. What
changes is *how cached bytes reach your media elements*, and that has one
important consequence: **blob URLs, and the memory they pin**.

### The two serving modes

**Without a SW**, `cache.get()` reads the cached bytes from storage, wraps
them in a `Blob`, and hands you a `blob:` URL as `handle.src`. That URL is
registered in the browser's blob URL store and **pins the full payload in
memory until it is revoked** (or the page unloads). This costs a couple of
extra in-memory copies per asset and puts a cleanup obligation on whoever
consumed the URL - see [Blob URL lifecycle & `release()`](#blob-url-lifecycle--release-without-a-sw)
below.

**With a SW**, `handle.src` is simply the original URL. The SW intercepts the
browser's fetch and streams the cached `Response` straight into the image /
audio decoder - no blob URLs, no extra copies, nothing to clean up.

| | Without SW | With SW |
|---|---|---|
| `handle.src` | `blob:` URL | original URL |
| Extra in-memory copies | 2–3 per asset (read + Blob + decode) | 0 (native decode from `Response`) |
| Cleanup | `handle.release()` - automatic in framework hooks, manual in vanilla JS | none |
| Setup | none | SW script + registration; HTTPS (or `localhost`) |
| First-ever visit | works immediately | ~50–100 ms SW activation (or `waitForControl: true`) |
| Availability | everywhere | not in some embedded WebViews (e.g. Capacitor iOS WKWebView), sandboxed iframes, non-secure origins |

Video is orthogonal to this choice: MSE playback never uses blob-per-file
URLs (it feeds a `MediaSource`), and [`cache.stream()`](#web-cachestream-mse--service-worker-auto-selected)
auto-selects between the SW pull path and the MSE feed path.

### Rules of thumb

**You can comfortably skip the SW when:**

- You use the framework bindings (React / Vue / Svelte / Solid / Preact /
  Angular hooks and components) - they call `release()` automatically on
  unmount, so blob URLs never accumulate.
- Your cached assets are few or small (icons, thumbnails, a screenful of
  images) - the blob overhead is real but modest.
- You're in an environment where the SW isn't available anyway (embedded
  WebViews, iframes, non-HTTPS dev servers).

**Reach for the SW when:**

- The app is a **long-lived, media-heavy SPA** - galleries, feeds, dashboards
  cycling through hundreds of large assets. Zero-copy serving is exactly what
  the SW exists for.
- You drive `cache.get()` from **vanilla JS** and would rather not manage
  `release()` calls by hand.
- You're building an **offline PWA** - the SW doubles as the offline serving
  layer (see [Building an Offline PWA](#building-an-offline-pwa)).

Setup takes three small steps - see the [Service Worker](#service-worker)
section below.

### Blob URL lifecycle & `release()` (without a SW)

Without a Service Worker, `handle.src` is a `blob:` URL - the cached bytes are
materialised into a `Blob` and registered in the browser's blob URL store,
which **pins the full payload in memory until the URL is revoked** (or the
page unloads). The handle owns that URL and exposes `handle.release()` to
revoke it:

```typescript
const handle = cache.get(imageUrl);
await handle;
img.src = handle.src!;   // blob: URL (original URL if a SW is controlling)

// ... later, when nothing uses the src anymore:
handle.release();   // revokes the blob URL → browser can free the bytes
```

`release()` semantics:

- **Idempotent** - calling it twice is a no-op.
- **Blob-gated** - it only ever revokes `blob:` URLs. In SW mode (`src` is the
  original URL), on React Native (cache-key / `file://` src), and for
  cache-key fallbacks it is a safe no-op, so cross-platform code can call it
  unconditionally.
- **Race-safe** - if the handle is released while resolution or an SWR
  revalidation is still in flight, the late-created blob URL is revoked the
  moment it appears instead of leaking.
- **Covers all handle-owned blobs** - the whole-asset path, the ranged
  `get()` byte-window blob, and HLS/DASH manifest blobs are all registered
  with the handle and revoked together. On an SWR 200 swap the handle also
  revokes the *previous* blob automatically.
- `release()` does **not** cancel an in-flight download - pair it with
  `handle.cancel()` for full teardown.

**Framework hooks do this automatically.** The React / Preact / Vue / Solid /
Svelte / Angular bindings call `cancel()` + `release()` on unmount /
unsubscribe / handle replacement, so hook consumers never leak blob URLs and
need no manual calls. Manual `release()` is only needed when driving
`cache.get()` yourself (vanilla JS, custom bindings).

Two rules of thumb:

- Don't release while a `<video>` element is still attached to the blob `src`
  - revoking can break subsequent seeks. Release after detaching (the hooks
  release on unmount, when the element is going away too). An already-decoded
  `<img>` keeps displaying after revocation.
- Don't copy `handle.src` into long-lived state and use it past the handle's
  lifetime; the URL dies with `release()`. If you need the bytes longer, read
  them via `entry.data()`.

With a Service Worker none of this applies - `src` is the original URL and
there is nothing to revoke, which is precisely the blob-overhead argument for
SW mode above.

<!-- docs:/platforms -->

---

## Service Worker

<!-- docs:platforms web -->

For web apps, media-cache supports optional Service Worker integration that eliminates blob URL overhead for images, audio, and other static resources. When enabled, the SW intercepts fetch events and serves cached responses directly from the **same Cache API bucket** that `CacheApiStorageAdapter` writes to. Not sure whether you need it at all? See [Service Worker - Do You Need One?](#service-worker-do-you-need-one) above.

**How it works**: `CacheApiStorageAdapter` stores data as `Response` objects keyed by synthetic URLs. The SW fetch handler applies the same key transform (`cacheKeyToUrl`) to incoming requests. If a match is found, the `Response` is served directly to the browser's image/audio decoder - no blob URLs, no extra copies.

### Setup (3 steps)

**1. Create a SW entry file** (e.g. `media-cache-sw.ts`):

```typescript
import { createMediaCacheSWHandler } from "media-cache/sw";

const handler = createMediaCacheSWHandler({
  // cacheName defaults to "mediacache", CacheApiStorageAdapter's own default -
  // set it only if you gave the adapter a different one
  urlPatterns: [/^https:\/\/cdn\.example\.com/],  // optional filter
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => (self as any).skipWaiting());
self.addEventListener("activate", (e: any) =>
  e.waitUntil((self as any).clients.claim())
);
```

**2. Register in your app entry:**

```typescript
import { registerMediaCacheSW } from "media-cache/sw-register";

await registerMediaCacheSW("/media-cache-sw.js", {
  waitForControl: true,  // blocks until SW is active
});
```

**3. Use `CacheApiStorageAdapter` as your storage backend:**

```typescript
import { MediaCache } from "media-cache";
import { CacheApiStorageAdapter } from "media-cache/web";

const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter(),
});

// Now images can use the direct URL - no blob URLs needed
await cache.get(imageUrl);
img.src = imageUrl;  // SW intercepts and serves from cache
```

### First page load

On the very first visit, the SW doesn't exist yet. The registration + `clients.claim()` takes ~50-100ms. Resources requested before the SW is active go straight to the network. For SPAs, `waitForControl: true` avoids this by blocking until the SW is ready. On subsequent visits, the SW is already installed and resolves instantly.

For non-SPA or progressive enhancement, use the `isServiceWorkerControlling()` helper:

```typescript
import { isServiceWorkerControlling } from "media-cache/sw-register";

if (isServiceWorkerControlling()) {
  img.src = url;           // SW serves from cache
} else {
  img.src = blobUrl;       // blob URL fallback
}
```

### Limitations

- **HTTPS required**: Service Workers only work on secure origins (and `localhost` for development).
- **Scope**: The SW only intercepts requests within its scope (default: directory of the SW script). Place the SW at the root (`/`) to cover all requests.
- **Video/MSE**: Cache API SW serving does not help video played via MSE (which needs `appendBuffer`, not a `Response`). For MSE-based playback, continue using `OPFSStorageAdapter`. For progressive video (`<video src>`), see [SW Range Video Serving](#sw-range-video-serving-serve-and-fill) below.
- **Storage quota**: Cache API shares quota with other browser storage. Call `requestPersistentStorage()` to reduce the risk of silent eviction.

### Performance comparison

| Serving mode | Extra copies | Blob URL leak risk | Requires SW |
|---|---|---|---|
| **Blob URL** (`URL.createObjectURL`) | 2-3 (read + Blob + decode) | Yes (must revoke) | No |
| **Service Worker** (Cache API direct) | 0 (native decode from Response) | No | Yes |

### Quota resilience

`CacheApiStorageAdapter` accepts an `onQuotaExceeded` callback that fires when a write hits `QuotaExceededError`. Use it to trigger eviction and retry:

```typescript
const storage = new CacheApiStorageAdapter({
  onQuotaExceeded: async () => {
    await cache.sync();  // or custom eviction logic
  },
});
```

Additional helpers from `media-cache/sw-register` and `media-cache/web`:

- `requestPersistentStorage()` - calls `navigator.storage.persist()` to request durable storage
- `getStorageEstimate()` - wraps `navigator.storage.estimate()` for quota visibility

### Enriched Handle (SW-aware)

`cache.get()` returns a `Handle` - a thenable/awaitable object that also exposes **live synchronous state**. The handle is SW-aware: when a Service Worker is controlling the page, `handle.src` resolves immediately to the original URL (the SW serves it from cache). For [named multi-instance caches](#multiple-cache-instances-sw-routing), `handle.src` includes a `?__mc={name}` tag so the SW routes to the correct bucket. Without a SW, `handle.src` resolves to a blob URL after the cache operation completes.

Off the web the answer differs, because a blob URL there would copy the whole asset into the heap and pin it: with file-backed storage (`FilesystemStorageAdapter` on Node, the React Native adapters) `src` is a `file://` URI, and with memory storage it is an empty string, since bytes in a heap `Map` have no URL - use the body methods for those. A ranged `get({ range })` is a blob URL in the JS core, because no path can name "bytes X to Y". The native SDKs answer differently: with sparse storage `src` is the whole backing file's path (seek to the range yourself), and with segmented storage it is empty and you read the window with `readRange`.

If you do need a URL for memory-stored bytes - a server handing them to something that only speaks URLs - `objectUrl()` mints one on demand:

```ts
const media = await cache.get(url);
const href = await media.objectUrl();   // blob: URL over the cached bytes
// ...
media.release?.();                      // or URL.revokeObjectURL(href)
```

Nothing is allocated unless you call it, the result is memoised so repeated calls share one blob, and `Handle.release()` revokes it. It is a method rather than a lazily-computed `src` precisely so the allocation is visible at the call site: a getter would mint a pinned copy of the asset on any incidental read - a log, a spread, a deep-equal in a test.

```typescript
const handle = cache.get(imageUrl);

// Synchronous - available immediately
handle.src;      // string | null  (original URL if SW, null then blob URL otherwise)
handle.loading;  // boolean
handle.status;   // "idle" | "downloading" | "cached" | "revalidating" | "revalidated" | "error"

// Reactive - subscribe to state changes
const unsub = handle.onChange((state) => {
  console.log(state.src, state.loading, state.status);
});

// Per-handle events - scoped to *this* request's cache key, with throttling.
// Backed by an indexed `Map<type, Map<cacheKey, Set<fn>>>` on the emitter, so
// fan-out is O(1) by key and producers can skip building progress payloads
// when nobody listens. Listeners auto-dispose when the handle settles.
const offProgress = handle.on("downloadProgress", (e) => {
  setPercent(e.percent);
}, {
  everyMs: 100,      // ms - coalesce noisy progress to ~10 fps
  deltaPercent: 5,   // also fire on every 5%-point jump
});

// Promise-form - resolves when the matching event fires for this handle's key.
const completed = await handle.once("downloadCompleted", { timeoutMs: 5_000 });

// Bind directly to a DOM element (auto-updates on SWR revalidation)
const unbind = handle.bind(img);             // sets img.src, updates automatically
const unbind2 = handle.bind(anchor, "href"); // works with any attribute

// Still a full Promise - await or .then() for the CachedMedia
const result = await handle;
```

Framework hooks (`useCachedMedia`, Vue composables, Svelte stores, etc.) are thin wrappers around this handle - they read `handle.src` immediately and subscribe via `handle.onChange()`. See [Reactive Stale-While-Revalidate](#reactive-stale-while-revalidate) for how the handle automatically pushes fresh data after background revalidation.

Without a SW, `handle.src` is a `blob:` URL that the handle owns - revoke it
via `handle.release()` when the consuming element is done (framework hooks do
it automatically on unmount). Full semantics in
[Blob URL lifecycle & `release()`](#blob-url-lifecycle--release-without-a-sw).

### Generic storage adapter for SW

By default, the SW handler uses the native **Cache API** fast path (`caches.match()`) for zero-copy serving. You can also pass any `SWStorageAdapter` (IndexedDB, OPFS, etc.) to the handler via the `storage` option:

```typescript
const handler = createMediaCacheSWHandler({
  storage: myIndexedDBAdapter,  // any object with read(cacheKey): Promise<ArrayBuffer | null>
});
```

When `storage` is provided, the handler reads via `storage.read(cacheKey)` and wraps the result in a `Response`. When omitted, the handler uses the native Cache API path for best performance.

The SW is a **read-only serving layer** - on cache miss it falls through to the network. All caching decisions (strategy, TTL, eviction, metadata) are made by the main-thread `MediaCache` instance via `cache.get()` or `cache.prefetch()`. This keeps one source of truth for cache state and avoids orphan entries.

### SW Range Video Serving (serve-and-fill)

The Service Worker can serve `206 Partial Content` for streamed video straight from a `RangeStore` (over any persistent adapter - OPFS, IndexedDB, Cache API), filling any uncached byte ranges from the network as the player seeks (**serve-and-fill**). The page plays a plain `<video src>` - no MSE boilerplate, the browser buffers naturally.

**How it works**: the page registers a streaming manifest with [`cache.stream()`](#web-cachestream-mse--service-worker-auto-selected), which writes a single self-describing manifest into the `RangeStore` (cached-range map + `totalSize` + `contentType`, no `.meta` sidecar) and warms the head. The SW intercepts Range requests, reads the manifest, serves cached bytes, and fetches+persists any missing range from the network on demand. Warmed ranges survive reloads and replay offline.

Serving is **manifest-driven**: the SW only range-serves a key once the page has registered a manifest for it. A bare `<video src>` that was never streamed falls straight through to the network and is never implicitly cached.

**1. Configure `rangeStorage` in your SW entry file:**

```typescript
import { createMediaCacheSWHandler } from "media-cache/sw";
import { OPFSStorageAdapter } from "media-cache/web";

const handler = createMediaCacheSWHandler({
  rangeStorage: {
    // Worker-side adapter factory - any persistent adapter (OPFS, IndexedDB,
    // Cache API, custom). MUST point at the same store the page writes to.
    adapter: () => new OPFSStorageAdapter(),
    urlPatterns: [/\.mp4$/, /\.webm$/], // optional pre-filter; routing stays manifest-driven
    resolveKey: (url) => new URL(url).pathname,
  },
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => (self as any).skipWaiting());
self.addEventListener("activate", (e: any) =>
  e.waitUntil((self as any).clients.claim())
);
```

**2. Stream from the main thread, then bind the handle to a plain `<video>`:**

```typescript
const handle = cache.stream("/videos/example.mp4", {
  prefetchSeconds: 3,        // warm the first 3s before playback
  fetchAheadSeconds: 10,     // window ahead of the playhead - approximate here, the browser paces its Range requests
});
await handle.ready;          // manifest registered → the SW can serve this key
video.src = handle.src;      // a same-origin URL the SW intercepts (no MSE)
```

`cache.stream()` writes the manifest + warmed bytes into the same adapter the SW reads from, so the SW serves Range requests from cache and fills misses transparently. No hand-written video files or `.meta` sidecars are needed. (Without a controlling SW the *same* call auto-selects the MSE feed path instead - see [Web - `cache.stream()`](#web-cachestream-mse--service-worker-auto-selected).)

### SW pull vs MSE feed

`cache.stream()` auto-selects between two consumers of the same `RangeStore` substrate - the SW pull path described above and the SW-less MSE feed. The full mechanism explainer, comparison table, and decision guidance live in [Web Video Playback - Service Worker vs MSE](#web-video-playback-service-worker-vs-mse).

### Multiple Cache Instances (SW Routing)

When your app uses **multiple `MediaCache` instances** (e.g. one for images, one for video, one for API data), each with its own storage bucket, the single Service Worker needs to know which cache bucket to serve from. Without routing, every SW-intercepted request would hit the same `cacheName` - causing "crosstalk" where data written by one instance leaks into another.

media-cache solves this with an automatic `__mc` query string tag:

1. **Main thread**: when `config.name` is set and SW is controlling, `cache.get()` returns a `Handle` whose `src` is tagged with `?__mc={name}` (e.g. `https://cdn.com/photo.jpg?__mc=images`).
2. **Service Worker**: the handler parses `__mc`, strips it from the URL, and routes the request to the matching instance config. The origin server and CDN never see the `__mc` parameter.

**Zero overhead for single-instance setups**: if `config.name` is not set, no `__mc` tag is appended and routing is skipped entirely. Existing single-cache configurations work unchanged.

**Setup:**

```typescript
// main-thread - create two named cache instances
import { MediaCache } from "media-cache";
import { CacheApiStorageAdapter } from "media-cache/web";

const imageCache = MediaCache.create({
  name: "images",
  storage: new CacheApiStorageAdapter({ cacheName: "images" }),
  serviceWorkerControlled: true,
});

const videoCache = MediaCache.create({
  name: "video",
  storage: new CacheApiStorageAdapter({ cacheName: "video" }),
  serviceWorkerControlled: true,
});
```

```typescript
// media-cache-sw.ts - configure matching instance routing
import { createMediaCacheSWHandler } from "media-cache/sw";

const handler = createMediaCacheSWHandler({
  cacheName: "default",       // fallback for untagged requests
  instances: {
    images: {
      cacheName: "images",    // must match CacheApiStorageAdapter above
      resolveKey: (url) => new URL(url).pathname,
    },
    video: {
      cacheName: "video",
      resolveKey: (url) => new URL(url).pathname,
      rangeStorage: {         // range serving for this instance
        adapter: () => new OPFSStorageAdapter({ directoryName: "video-cache" }),
        urlPatterns: [/\.mp4$/, /\.webm$/],
      },
    },
  },
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => (self as any).skipWaiting());
self.addEventListener("activate", (e: any) =>
  e.waitUntil((self as any).clients.claim())
);
```

**How it works in practice:**

```typescript
// cache.get() fetches from origin, stores in the "images" Cache API bucket
const handle = imageCache.get("https://cdn.com/photo.jpg");

// handle.src = "https://cdn.com/photo.jpg?__mc=images"
// Use it directly - SW intercepts, strips __mc, serves from "images" bucket
img.src = handle.src;
```

| Scenario | `config.name` | `handle.src` | SW routing |
|---|---|---|---|
| Single cache, unnamed | not set | original URL | Top-level config, zero overhead |
| Single cache, named | `"mediacache"` | `url?__mc=mediacache` | Routes to `instances.mediacache` or falls back to top-level |
| Multiple caches | `"images"` / `"video"` | `url?__mc=images` / `url?__mc=video` | Each routes to its own `cacheName` and storage |

**Key points:**

- The `name` in `MediaCache.create({ name })` determines the `__mc` value. The `cacheName` on `CacheApiStorageAdapter` and `SWInstanceConfig` determines the actual Cache API bucket. They must match between main thread and SW.
- Each instance in the `instances` map can have its own `cacheName`, `storage` adapter, `resolveKey`, and `rangeStorage`. Unset fields inherit from the top-level config.
- `urlPatterns` (on the top-level config) still apply for untagged requests. Requests with `__mc` bypass `urlPatterns` since they are already routed by instance name.
- Works with `<img src>`, `<video src>`, `fetch()`, and any browser-initiated request.

### Building an Offline PWA

Everything goes through `cache.prefetch()` / `cache.get()` on the main thread - app shell assets, API data, media files. The SW just serves what media-cache has cached. No separate precache system, no manual cache versioning. You get full control over strategies, TTL, eviction, and storage adapters for every cached resource.

**How it works:**

1. First visit (online): browser loads from network normally, app calls `cache.prefetch()`, assets get cached
2. Subsequent visits: SW serves everything from cache, `prefetch()` is a no-op for already-cached items
3. Updates: `stale-while-revalidate` serves the old version instantly and refreshes in the background - no manual cache-busting needed

#### Complete Example

**Main thread** - two cache instances with different policies:

```typescript
// main.ts
import { registerMediaCacheSW, MediaCache } from "media-cache";
import { CacheApiStorageAdapter } from "media-cache/web";

await registerMediaCacheSW("/sw.js");

// App shell: stale-while-revalidate (instant load, auto-updates in background)
const shellCache = MediaCache.create({
  name: "shell",
  storage: new CacheApiStorageAdapter({ cacheName: "shell" }),
  strategy: "stale-while-revalidate",
  serviceWorkerControlled: true,
});

// Media: cache-first with 500MB eviction budget
const mediaCache = MediaCache.create({
  name: "mediacache",
  storage: new CacheApiStorageAdapter({ cacheName: "mediacache" }),
  strategy: "cache-first",
  maxSizeBytes: 500 * 1024 * 1024,
  serviceWorkerControlled: true,
});

// Prefetch app shell + API data (idempotent - no-op if already cached)
await shellCache.prefetch([
  "/index.html",
  "/assets/app.js",
  "/assets/style.css",
  "/assets/logo.svg",
  "/api/config",
  "/api/categories",
]);

// Prefetch hero media
await mediaCache.prefetch([
  "https://cdn.example.com/hero.jpg",
  "https://cdn.example.com/intro.mp4",
]);

// At runtime - same API, works offline transparently
const handle = mediaCache.get("https://cdn.example.com/photo.jpg");
img.src = handle.src;
```

**Service Worker** - navigation fallback + media-cache handler:

```typescript
// sw.ts
import {
  activateAndClaim,
  createFetchHandler,
  createMediaCacheSWHandler,
} from "media-cache/sw";
import { CacheApiStorageAdapter } from "media-cache/web";

self.addEventListener("activate", activateAndClaim());

self.addEventListener("fetch", createFetchHandler({
  // SPA: serve cached /index.html for navigation requests when offline
  navigationFallback: {
    url: "/index.html",
    cacheName: "shell",
  },

  // Serves everything cached by shellCache and mediaCache
  media: createMediaCacheSWHandler({
    cacheName: "shell",
    instances: {
      shell: { cacheName: "shell" },
      mediacache: {
        cacheName: "mediacache",
        rangeStorage: {
          adapter: () => new CacheApiStorageAdapter({ cacheName: "mediacache" }), // mediaCache's store
          urlPatterns: [/\.mp4$/, /\.webm$/],
        },
      },
    },
  }),
}));
```

That's it - **no `precacheOnInstall`**, no separate cache buckets, no manual versioning. The SW is just a thin serving layer; all caching logic lives in your app code.

#### Fetch Handler Chain

`createFetchHandler` processes requests in this order:

```
1. Not GET?           → ignore (browser handles normally)
2. Navigation request → network-first, fall back to cached /index.html
3. All other GETs     → media-cache handler (Cache API / OPFS Range)
4. No match           → pass through to network
```

Navigation uses **network-first** by default (fresh HTML when online, cached when offline). Switch to cache-first for instant offline-first loading:

```typescript
navigationFallback: {
  url: "/index.html",
  cacheName: "shell",
  strategy: "cache-first",
},
```

#### Why `cache.prefetch()` Instead of SW Install-Time Caching

| | `cache.prefetch()` (recommended) | `precacheOnInstall()` (escape hatch) |
|---|---|---|
| **Strategies** | Full control - cache-first, stale-while-revalidate, etc. | None - raw `cache.addAll()` |
| **TTL / Expiry** | Configurable per item | None |
| **Eviction** | media-cache policies (LRU, priority, decay) | Manual cleanup |
| **Updates** | Automatic via strategy (SWR refreshes in background) | Must manually version cache buckets |
| **Storage** | Any adapter (Cache API, IndexedDB, OPFS) | Cache API only |
| **When it runs** | Main thread, on app load | SW install event |
| **First visit** | Assets cached after app loads (first visit always loads from network anyway) | Assets cached before SW activates |

For the rare case where you need SW-install-time caching (before any main-thread code), `precacheOnInstall()` is still available as a low-level escape hatch.

#### Web App Manifest

For full PWA installability, add a `manifest.json` and cache it alongside other assets:

```html
<link rel="manifest" href="/manifest.json">
```

```typescript
await shellCache.prefetch(["/index.html", "/assets/app.js", "/manifest.json"]);
```

The manifest itself is app-specific - media-cache doesn't generate or manage it.

<!-- docs:/platforms -->

---

## In-Memory Read Cache (Web / JS)

<!-- docs:platforms js -->

`memoryReadCache` is an **opt-in RAM layer over the storage adapter** in the
JS core. When enabled, every whole-blob entry written to (or read from)
storage is also kept in a bounded in-memory LRU, so repeat reads of the same
asset skip the IndexedDB / OPFS / Cache API round-trip entirely and resolve
synchronously from RAM.

```ts
const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter({ cacheName: "mediacache" }),
  memoryReadCache: true,                      // defaults: 50 MB budget
  // or configure the budget:
  memoryReadCache: { maxBytes: 20 * 1024 * 1024 },
})
```

**The use case** is hot re-reads: the same thumbnails re-rendered as the user
scrolls back up a feed, HLS/DASH segments a player re-requests, any asset
read more than once per session. Storage adapters are fast, but each read is
still an async round-trip through IndexedDB/OPFS; the read cache turns the
second and later reads into a synchronous memory hit. It is a *read
accelerator*, not a storage tier - evicting an entry from the LRU loses
nothing, the bytes are still in persistent storage.

### Not the TeeBuffer

Despite both being in-memory layers, this is a different mechanism from the
streaming [TeeBuffer](#teebuffer-zero-copy-streaming), and neither controls
the other:

| | `memoryReadCache` | TeeBuffer |
|---|---|---|
| Caches | **whole-blob** entries | **byte ranges** near the playback position (sliding window) |
| Scope | every storage read/write on the cache | streaming sessions only (`cache.stream()` / MSE) |
| Enabled | opt-in, off by default | always on for streaming (per-session, ~2 MB, bitrate-sized) |
| Budget | one LRU per cache (default 50 MB) | per key/session window |
| Platforms | JS core only | JS core **and** C++ core |

They are complementary by design: the read-cache decorator deliberately
passes range keys (`:range:` / `:rangemap`) through to storage untouched,
because streamed byte-range data is the TeeBuffer's job.

### Only effective without a Service Worker

The read cache lives on the **main thread**, in front of the storage adapter
the JS core reads from. With a controlling Service Worker, media requests are
served *inside the SW* (directly from the Cache API bucket) and never touch
this layer - so in SW mode the option buys you nothing for media elements.
(It still accelerates main-thread body reads like `.data()`/`.json()`.)

An SW-side equivalent is deliberately not offered: `caches.match()` already
streams the `Response` to the decoder zero-copy, browsers layer their own
HTTP/memory caches in front of repeated same-URL loads, and Service Workers
are aggressively terminated when idle - an in-SW RAM cache would be flushed
every few dozen seconds while competing for the same memory. SW mode *is*
the "skip the round-trip" path.

### Mind the memory budget (non-SW mode)

Non-SW web mode is already the more memory-hungry path - every displayed
asset is materialised as a blob URL that pins its bytes until
[`handle.release()`](#blob-url-lifecycle--release-without-a-sw). The read
cache adds up to `maxBytes` on top of that, and its LRU copies are *separate*
from the blob-store copies. If you enable it in non-SW mode, size it
deliberately (e.g. 10–20 MB for a thumbnail-heavy feed) rather than defaulting
to 50 MB, or consider registering the Service Worker instead - it removes
both the blob URLs *and* the round-trips.

### Alternative: `MemoryStorageAdapter`

If what you actually want is **maximum read performance with RAM as the
primary store** - no browser storage APIs at all - skip the hybrid and use
the memory adapter as the storage itself:

```ts
const cache = MediaCache.create({
  storage: new MemoryStorageAdapter(),   // everything in RAM, nothing persisted
  maxSizeBytes: 100 * 1024 * 1024,
})
```

The trade-off is persistence: a `MemoryStorageAdapter` cache is empty on
every page load. `memoryReadCache` is the middle ground - persistent storage
underneath, a bounded hot set in RAM on top.

<!-- docs:/platforms -->

---

## Video & Streaming Overview

MediaCache's headline capability: **stream-while-caching**. The player starts
playing immediately while the cache fills behind the playhead - the same bytes
serve the current session *and* every future one. No "download first, play
later", no double-fetching, no player forks on web and native.

### The mental model

One streaming engine, three moving parts:

1. **The player reads through the cache.** AVPlayer, ExoPlayer, MSE, or a
   third-party player asks for byte ranges; the cache answers from memory,
   then disk, then network - whichever is closest.
2. **The TeeBuffer keeps the hot zone in RAM.** A small (~2 MB) per-stream
   buffer holds bytes near the playback position, so freshly downloaded data
   reaches the decoder without a disk round-trip. See
   [TeeBuffer - Zero-Copy Streaming](#teebuffer-zero-copy-streaming).
3. **Everything lands in the RangeStore.** Sparse byte ranges persist across
   sessions; seeking ahead creates a second range and the ranges merge as the
   gaps fill. See
   [Composite Entries & Byte-Range Caching](#composite-entries--byte-range-caching).

Because the engine caches **byte ranges**, a partially watched video is a
partially cached video - the second viewing starts instantly and only fetches
what is still missing.

### What you control

| Concern | Knob | Where |
|---|---|---|
| How much downloads beyond the playhead | `downloadMode: "progressive"` (sliding window) vs `"full"` (grab everything) | [Video Prefetch Strategies](#video-prefetch-strategies) |
| Head-warming before playback | `prefetchSeconds` / `prefetchBytes` / `prefetchStream()` | [Video Prefetch Strategies](#video-prefetch-strategies) |
| How far ahead of the playhead stays cached while playing | `fetchAheadSeconds` - the progressive sliding window (default 10s; a buffering hint on iOS AVPlayer) | [Controlling *when* a stream caches](#controlling-when-a-stream-caches-prefetch-fetch-ahead-and-autostart) |
| Adaptive streams | HLS / DASH manifest + segment caching, variant pinning | [HLS & DASH Streaming](#hls--dash-streaming) |
| Storage reclamation | Chunk-level eviction keeps heads, drops tails | [Chunk-Level Video Eviction](#chunk-level-video-eviction) |
| Expiring / signed CDN URLs | Custom cache keys + smart resolve | [Custom Cache Keys & Signed URLs for Streamed Video](#custom-cache-keys--signed-urls-for-streamed-video) |
| Third-party players | Shaka, hls.js, dash.js, Video.js adapters | [Web: Player Adapters](#web-player-adapters) |

### One engine, every platform

| Platform | Entry point | Player | Details |
|---|---|---|---|
| **Web** | `cache.stream()` | MSE `<video>` or SW-served `<video src>` - auto-selected | [Web quick start](#quick-start) |
| **React Native** | `<StreamingVideo>` component | ExoPlayer / AVPlayer native views | [React Native quick start](#react-native) |
| **Flutter** | `VideoPlayerController.cached` | Forked `video_player` (ExoPlayer / AVPlayer) | [Flutter quick start](#flutter) |
| **Ionic / Capacitor** | `<media-cache-player>` inline player | Native players on the C++ core, or a `<video>` on the JS core | [Ionic quick start](#ionic--capacitor) |
| **iOS** | `cache.playerItem(for:)` | AVPlayer | [iOS quick start](#ios) |
| **Android** | `cache.dataSourceFactory()` | ExoPlayer | [Android quick start](#android) |
| **C++ / Desktop** | `mc_create_session()` | Any player that reads ranges | [C++ quick start](#c--desktop) |

On native platforms the streaming path lives in the shared C++ core, so iOS,
Android, React Native, Flutter, and desktop all get the identical TeeBuffer /
RangeStore behaviour. On web the JS core implements the same architecture over
MSE and the Service Worker.

### Where to go next

- New to the engine? Start with [Video Streaming](#video-streaming) - the
  full chapter on how bytes flow.
- Building a feed or a gallery? Read
  [Video Prefetch Strategies](#video-prefetch-strategies) for the
  warm-the-head pattern.
- Serving HLS or DASH? Go straight to
  [HLS & DASH Streaming](#hls--dash-streaming).

---

## Video Streaming

MediaCache provides stream-while-caching on all platforms. The player reads from the cache; the cache fetches from the network. Seeking to an uncached position triggers a new range request - the blocking reader serves bytes from memory as soon as they arrive from the network, without waiting for a disk round-trip.

### How It Works

1. **Player requests bytes** - AVPlayer (iOS), ExoPlayer (Android), or MSE (Web) asks for a byte range.
2. **BlockingReader checks memory** - The TeeBuffer is checked first for an in-memory hit (microseconds, no I/O).
3. **Fall back to disk** - On a TeeBuffer miss, the RangeStore serves bytes via mmap (existing cached data).
4. **Download if missing** - If the range isn't cached at all, the download manager issues an HTTP range request.
5. **Tee to memory and disk** - Each arriving chunk is written to both the TeeBuffer (in-memory, near the playback position) and the RangeStore (persistent on disk) simultaneously.
6. **Wake the reader** - The blocking reader is notified via condition variable and returns bytes from the TeeBuffer - no disk read needed for fresh data.
7. **Player decodes** - The player receives data and continues playback.

Seeking ahead of the download creates a second cached range. The download manager handles sparse/non-contiguous ranges natively.

### TeeBuffer: Zero-Copy Streaming

The TeeBuffer is a per-key bounded in-memory buffer (~2 MB per active stream) that sits between the DownloadManager and BlockingReader. It holds only data near the **active playback position** (the "hot zone"), so background downloads that are far from the read cursor bypass the buffer entirely and write only to disk.

```
Network chunk arrives:
  ├─ Near playback position? → TeeBuffer (memory) + RangeStore (disk)
  └─ Background download?    → RangeStore (disk) only

Player reads:
  ├─ In TeeBuffer?  → Instant (memcpy, ~microseconds)
  └─ Not in buffer? → RangeStore (mmap from disk, existing path)
```

**Multiple concurrent downloads**: When a streaming session has multiple active downloads (e.g., full-mode with a seek creating two download fronts), only the download serving the current playback position uses the TeeBuffer. The other download writes only to disk, keeping memory usage constant regardless of how many downloads are active.

This optimization is implemented in the shared C++ core, so all platforms (iOS, Android, React Native, desktop) benefit automatically with zero platform-specific code. On JS/Web, an equivalent in-memory buffer is used in the MSE session to avoid IndexedDB round-trips for freshly fetched data.

> Not to be confused with the opt-in
> [`memoryReadCache`](#in-memory-read-cache-web--js) config option, which is a
> **whole-blob** LRU over the storage adapter for repeat reads. The TeeBuffer
> is always on for streaming and needs no configuration; `memoryReadCache` is
> off by default and covers the non-streaming read path.

### Platform Video Integration

| Platform | Component | Player | Data Path |
|----------|-----------|--------|-----------|
| **iOS** | `cache.playerItem(for:)` | AVPlayer | `AVAssetResourceLoaderDelegate` → BlockingReader → TeeBuffer / RangeStore |
| **Android** | `cache.dataSourceFactory()` | ExoPlayer | `MediaCacheDataSource` → BlockingReader → TeeBuffer / RangeStore |
| **React Native** | `<StreamingVideo>` | ExoPlayer / AVPlayer | Native views wrapping the above platform integrations |
| **Flutter** | `VideoPlayer` widget | ExoPlayer / AVPlayer (forked video_player) | `MediaCacheDataSource` (Android) / `CacheResourceLoaderDelegate` (iOS) → BlockingReader → TeeBuffer / RangeStore |
| **Web** | `cache.stream()` | MSE `<video>` or SW-served `<video src>` (auto-selected) | JS streaming cache → in-memory tee buffer / RangeStore → SourceBuffer (MSE) or SW `206` Range serving (serve-and-fill) |

<!-- docs:platforms web -->

### Web: `cache.stream()` (MSE + Service Worker, auto-selected)

`cache.stream()` is the single web entry point for stream-while-caching. One
call returns a `StreamHandle` and **auto-selects the playback path**: when a
Service Worker is controlling the page it uses the **SW serve-and-fill** path (a
plain `<video src>` whose Range requests the SW serves `206` from a
`RangeStore`, filling misses from the network); otherwise it uses the **MSE
feed** path (the page feeds byte ranges into `MediaSource`). Both paths share one
storage substrate - a `RangeStore` over any `StorageAdapter` (OPFS, IndexedDB,
Cache API; MSE also supports in-memory) - and one set of transport controls and
events, so the calling code is identical regardless of which path runs.

The handle comes back synchronously - `video.src = cache.stream(url).src` binds
in the same tick - and is *also* a promise for itself, settling with
`handle.ready`. So `const handle = await cache.stream(url)` is equally valid,
and means "once the head probe has landed". Same shape `cache.get()` returns,
and it is what lets React Native name one `stream()` across an engine that
opens its session over a bridge and one that does not.

```ts
const handle = cache.stream("/api/media/manta.mp4", {
  downloadMode: "progressive",   // or "full"
  prefetchSeconds: 3,            // before playback: warm the first 3s, once
  fetchAheadSeconds: 10,         // during playback: keep ~10s cached ahead of the playhead (default 10)
});

await handle.ready;             // probed + manifest registered → serveable
video.src = handle.src;         // MSE object URL, or SW synthetic/real src

handle.on("cacheProgress", (e) => updateBar(e));
handle.play();                  // play / pause / seek work on BOTH paths
await handle.prefetched;        // initial head-warm finished (runs in background)
```

- **`handle.ready`** resolves once the stream is probed and its manifest is
  registered (serveable); **`handle.prefetched`** resolves when the initial
  head-warm completes - you do **not** wait for it before setting `video.src`.
- **Prefetch vs fetch-ahead** - two separate downloads. `prefetchSeconds` (or
  `prefetchBytes`, which wins) is a one-shot warm of the head before playback,
  so the first frames are ready when the user presses play. `fetchAheadSeconds`
  is a sliding window that applies *while the stream plays*: the session keeps
  roughly that many seconds cached ahead of the playhead, so a slow network
  doesn't stall playback, without downloading the whole file up front. It
  defaults to 10s, or `videoPrefetch.fetchAheadSeconds` on the cache. The MSE
  feed holds the window exactly; under a Service Worker the browser paces its
  own Range requests, so it is approximate. With `downloadMode: "full"` the
  whole file downloads anyway. See [Controlling *when* a stream
  caches](#controlling-when-a-stream-caches-prefetch-fetch-ahead-and-autostart).
- **Transport + robustness** - `play()` / `pause()` / `seek()` plus stall
  detection and seek recovery are available on the handle for both MSE and SW
  paths (robustness logic only engages where MSE needs it).
- **Video shape** - `videoStorageMode` / `videoEvictionMode` (`"whole"` or
  `"chunk"`) plus `chunkSizeBytes`. `"whole"` needs a random-access adapter such
  as OPFS; elsewhere it is stored in pieces regardless. See
  [Chunk-Level Video Eviction](#chunk-level-video-eviction).
- **Custom cache keys + signed URLs** - stream by a stable key that is decoupled
  from a volatile/signed URL on **both** paths (`cache.stream({ cacheKey,
  resolveSignedUrl })`), including SW-side resolver tiers and an opt-in
  `postMessage` client round-trip. See
  [Custom Cache Keys & Signed URLs for Streamed Video](#custom-cache-keys--signed-urls-for-streamed-video).

<!-- docs:/platforms -->

<!-- docs:platforms web -->

### Framework video bindings (simple vs streaming)

Every web framework wraps the two verbs above in reactive bindings. Pick by
intent:

| Tier | Hook | Component | Underlying verb | When |
|------|------|-----------|-----------------|------|
| **Simple** | `useCachedVideo()` | `<CachedVideo>` | `cache.get()` | Short clips / when you want the whole file cached as a first-class entry, then plain playback. |
| **Streaming** | `useVideoStream()` | `<StreamingVideo>` | `cache.stream()` | Large / long videos - stream-while-cache with seek + stall robustness. `cache.stream()` auto-selects the **MSE feed** or, when a Service Worker controls the page, **SW serve-and-fill**. |

Both hooks return a **reactive snapshot** *and* expose the underlying imperative
`handle` as an escape hatch:

```tsx
import { useCachedVideo, useVideoStream } from "media-cache/react"

// Simple: downloads the file, returns a local blob `src`.
function Clip({ url }) {
  const { src, loading, error, handle } = useCachedVideo(url)
  if (loading) return <Spinner />
  return <video src={src ?? undefined} controls />
}

// Streaming: cache.stream() drives it (MSE feed, or SW serve-and-fill if a
// Service Worker controls the page). Bind the <video> via videoRef / attachTo.
function Stream({ url }) {
  const stream = useVideoStream(url, { mimeType: 'video/webm; codecs="vp9"' })
  return <video ref={stream.videoRef} controls />
}
```

**Progress is opt-in.** High-frequency progress is *never* computed or returned
as reactive state unless you ask for it - so a hook only re-renders on
low-frequency lifecycle changes (`loading`, `phase`, `error`, …). To observe
progress, pass `onProgress` (a callback, not reactive state) or subscribe via
the `handle`:

```tsx
const stream = useVideoStream(url, {
  mimeType: 'video/webm; codecs="vp9"',
  retry: { transport: { maxRetries: 5 } },            // full CacheRequestOptions passthrough (http lane is OFF by default)
  onProgress: (e) =>
    setPct(e.totalSize > 0 ? e.cachedBytes / e.totalSize : 0),
})

// …or imperatively, off the handle:
stream.handle?.on("cacheProgress", (e) => { /* … */ })
```

The component forms (`<CachedVideo>` / `<StreamingVideo>`) wrap the hooks and
exist for React, Solid, Preact, and Vue. Svelte ships the equivalent stores
(`createCachedVideoStore` / `createVideoStreamStore`) and Angular the service
methods (`MediaCacheService.get()` / `videoStream()`).

**When to drop down to `cache.stream()` directly:** the hooks and components
*are* `cache.stream()` - plus lifecycle management. They create the handle,
attach it to the `<video>` element, re-create it when the URL changes, and
destroy it on unmount, exposing reactive state along the way. Call
`cache.stream()` yourself only when there is no binding to do that for you:
vanilla JS, a custom player integration, or prefetch-style warming without a
mounted component (`cache.stream()` without `attach()`).

#### `<CacheBufferBar>`: rendering the cached-range bar

`<CacheBufferBar>` is **purely presentational**: it takes a `timeline`
(`TimelineRange[]`), a `durationSeconds` and an optional `currentTimeSeconds`,
and renders a YouTube-style bar. It **subscribes to nothing** - you build the
`timeline` yourself from the stream's cached byte ranges.

Buffered ranges are **not** reactive hook state. You get them either by polling
`handle.getBufferedRanges()` or - more commonly - via the opt-in
`onCacheProgress` callback (alias: `onProgress`), which carries the raw byte
`ranges` and `totalSize`. Map those to timeline positions with
`mapBytesToTimeline()` from `media-cache/video` (keyframe-accurate when the MP4
`moov` is parsed, linear fallback otherwise - the duration comes straight off
the `<video>` element, which already reports seconds):

> **Naming:** on web, `onCacheProgress`/`onProgress` both mean **cache**
> progress (byte ranges). On React Native the component `onProgress` prop means
> **playback** position - use `onCacheProgress` there for cache progress.
> `onCacheProgress` always means cache, everywhere. Capacitor's
> `<media-cache-player>` is a web component, so it has events rather than
> props: `player-update` for playback and `player-cache-progress` for cache.

```tsx
import { useVideoStream, CacheBufferBar, type TimelineRange } from "media-cache/react";
import { mapBytesToTimeline } from "media-cache/video";

function Player({ url }: { url: string }) {
  const videoEl = useRef<HTMLVideoElement | null>(null);
  const [timeline, setTimeline] = useState<TimelineRange[]>([]);
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [currentSeconds, setCurrentSeconds] = useState(0);

  const stream = useVideoStream(url, {
    mimeType: 'video/mp4; codecs="avc1.42E01E"',
    // Opt-in: this is the ONLY way to receive cached byte ranges. Without
    // onCacheProgress (or its onProgress alias), nothing is computed or emitted.
    onCacheProgress: (e) => {
      const dur = videoEl.current?.duration ?? 0;
      if (dur > 0 && e.totalSize > 0) {
        setTimeline(mapBytesToTimeline(e.ranges, e.totalSize, dur));
      }
    },
  });

  return (
    <>
      <video
        ref={(el) => { videoEl.current = el; stream.videoRef(el); }}
        controls
        onLoadedMetadata={(ev) => setDurationSeconds(ev.currentTarget.duration)}
        onTimeUpdate={(ev) => setCurrentSeconds(ev.currentTarget.currentTime)}
      />
      <CacheBufferBar
        timeline={timeline}
        durationSeconds={durationSeconds}
        currentTimeSeconds={currentSeconds}
      />
    </>
  );
}
```

`e.ranges` are byte ranges; `cacheProgress` fires per range written during the
warm phase and, after attach, at the cache-loop cadence (≈120 ms) **only while
actively downloading** - it idles when the buffer window is full. (The
lower-level streaming-adapter API, `createStreamingAdapter`, also emits a
`bufferProgress` event carrying a precomputed `bufferedTimeline` for advanced
integrations, but the hook path above is what most apps use.)

> **`includeRanges`.** On the web `StreamHandle`, the `ranges` array is a
> per-subscription opt-in via `handle.on("cacheProgress", cb, { includeRanges })`.
> It defaults to **`true`** on web (building it is an in-memory walk) - a
> buffer bar works out of the box; pass `false` for stats-only consumers that
> read `cachedBytes` / `percent`, and the handle skips materialising the array
> entirely when no subscriber wants it. The native SDKs have the same gate
> with the **opposite default** (`wantsRanges`, off - ranges cross a bridge);
> their `onCacheProgress` buffer-bar helpers opt in for you - see
> [Native SDKs without a bundled player](#native-sdks-without-a-bundled-player-pure-android--ios--flutter--capacitor).

> **Adaptive streams report bytes, not a percentage.** For HLS and DASH,
> `cacheProgress` carries `cachedBytes` and `ranges` with `totalSize` and
> `percent` fixed at `0` - on every platform, because a manifest states segment
> counts and durations and never byte lengths, and under ABR the set of
> variants is not fixed either. The C++ core has always answered the same way
> for a composite parent. The bytes and the coverage are real: hls.js and
> dash.js own the MSE buffer, but every segment still lands in the cache as a
> member, so `ranges` is the cache's coverage of the video rather than the
> player's buffer. For a completion figure on an adaptive stream, use the
> buffered ranges against `duration`, which is in time - where the manifest
> does have the answer. `everyMs` and `includeRanges` behave exactly as above.

##### Other web frameworks (Vue / Solid / Preact / Svelte / Angular)

Same shape - get byte ranges from the stream primitive's `onCacheProgress`
callback (alias: `onProgress`), `mapBytesToTimeline()` them, and pass to
`<CacheBufferBar>`. **Preact** is identical to React. **Vue**:

```vue
<script setup lang="ts">
import * as vue from "vue";
import { ref } from "vue";
import { useMediaCache, useVideoStream, CacheBufferBar, type TimelineRange } from "media-cache/vue";
import { mapBytesToTimeline } from "media-cache/video";

const props = defineProps<{ url: string }>();
const videoEl = ref<HTMLVideoElement>();
const timeline = ref<TimelineRange[]>([]);
const durationSeconds = ref(0);

// The bare composables stay vue-free, so pass the runtime as the 4th arg.
const stream = useVideoStream(useMediaCache(), props.url, {
  mimeType: 'video/mp4; codecs="avc1.42E01E"',
  onCacheProgress: (e) => {
    const dur = videoEl.value?.duration ?? 0;
    if (dur > 0 && e.totalSize > 0) timeline.value = mapBytesToTimeline(e.ranges, e.totalSize, dur);
  },
}, vue);
</script>

<template>
  <video ref="videoEl" controls @loadedmetadata="durationSeconds = ($event.target as HTMLVideoElement).duration" />
  <CacheBufferBar :timeline="timeline" :duration-seconds="durationSeconds" />
</template>
```

**Solid** is the same with `createVideoStream(() => url, { onCacheProgress })`
and signals (see the `createVideoStream` / `CacheBufferBar` JSDoc). **Svelte**
and **Angular** don't ship a `<CacheBufferBar>` component - subscribe to the
stream store / `service.videoStream(...)` handle's `cacheProgress`,
`mapBytesToTimeline`, and render your own bar markup.

##### React Native (native players)

React Native ships its **own** `<CacheBufferBar>` - a `<View>`-based bar (the
web one renders `<div>`s and can't be used in RN) - plus `mapBytesToTimeline()`,
both pure JS and exported by *both* RN packages, so the import below works
whichever engine you're on. And `<StreamingVideo>`
exposes an **`onCacheProgress`** push event carrying `{ cachedBytes, totalSize,
percent, ranges }` (the native parallel of web's `cacheProgress`), so you no
longer have to poll:

```tsx
import { useState } from "react";
import { View } from "react-native";
import {
  StreamingVideo,
  CacheBufferBar,
  mapBytesToTimeline,
  type TimelineRange,
} from "media-cache-react-native";

function Player({ url }: { url: string }) {
  const [timeline, setTimeline] = useState<TimelineRange[]>([]);
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [currentSeconds, setCurrentSeconds] = useState(0);

  return (
    <View>
      <StreamingVideo
        source={{ cacheKey: "clip", url }}
        style={{ width: "100%", aspectRatio: 16 / 9 }}
        controls
        onLoad={(d) => setDurationSeconds(d.duration)}
        // Playback position (playhead).
        onProgress={(p) => setCurrentSeconds(p.currentTime)}
        // Cache progress (byte ranges) - only emitted when this prop is set.
        onCacheProgress={(e) => {
          if (e.totalSize > 0 && durationSeconds > 0) {
            setTimeline(mapBytesToTimeline(e.ranges, e.totalSize, durationSeconds));
          }
        }}
      />
      <CacheBufferBar
        timeline={timeline}
        durationSeconds={durationSeconds}
        currentTimeSeconds={currentSeconds}
      />
    </View>
  );
}
```

> Note the two distinct callbacks: **`onProgress`** = playback position
> (`{ currentTime, playableDuration }`, matching the `react-native-video`
> convention); **`onCacheProgress`** = cache byte ranges. `<CachedVideo>`
> (download-then-play tier) also fires `onCacheProgress`, but its `ranges` is a
> single contiguous `[{ fromBytes: 0, toBytes: cachedBytes }]` that grows to `totalSize`.
> You can still poll `ref.getBufferedRanges()` / `ref.totalSize` if you prefer a
> pull model.

##### Native SDKs without a bundled player (pure Android / iOS / Flutter / Capacitor)

These SDKs ship **no** buffer-bar component - Android, iOS and Flutter are
"bring-your-own player", and Capacitor's `<media-cache-player>` draws no bar of
its own - but each exposes the cached byte `ranges` as both a **pull** API and
a **push** event with the same `{ cachedBytes, totalSize, percent, ranges }`
shape, so you can drive your own bar:

| SDK | Pull | Push (cache progress + ranges) |
|-----|------|--------------------------------|
| **Android (Kotlin)** | `cache.bufferedRanges(cacheKey)` | `cache.onCacheProgress(cacheKey) { p -> … }` → returns an unsubscribe lambda |
| **iOS (Swift)** | `cache.bufferedRanges(for: cacheKey)` | `cache.onCacheProgress(for: cacheKey) { p in … }` → returns a `Cancellable` |
| **Flutter (Dart)** | `await cache.bufferedRanges(cacheKey)` | `cache.cacheProgressStream(cacheKey).listen((p) { … })` |
| **Capacitor/Ionic** | `cache.getBufferedRanges(cacheKey)` | the element's `player-cache-progress` event (both engines); a `cache.stream()` session polls `session.getBufferedRanges()` |

All push helpers are built on the per-key `cacheProgress` event and subscribe
with the **`wantsRanges` opt-in** set, so the merged range list rides each
payload - no `getBufferedRanges` round-trip per event. Plain `cacheProgress`
subscriptions default to **ranges off** on the native SDKs (the array crosses a
bridge; the gate lives in the C++ `EventEmitter`, so ranges are only
materialised when an opted-in listener for that key exists) - pass
`wantsRanges: true` (Swift `onForCacheKey`, Kotlin `onForCacheKeyRanges`) if you
subscribe manually and need the array. Stats-only consumers
(`cachedBytes` / `percent`) just subscribe normally. One exception: Flutter's
**desktop** FFI push path doesn't carry ranges on the payload yet -
`cacheProgressStream` pulls them lazily there. Capacitor also keeps its
separate `videoPlaybackEvent` (playback position) - same `onProgress` vs
`onCacheProgress` split as React Native.

<!-- docs:/platforms -->

<!-- docs:platforms web -->

### Component vs hook: do I need both?

**No - they're complementary layers, and you pick *one* per video.** The
component is built **on top of** the hook (`<StreamingVideo>` calls
`useVideoStream` internally), so:

- **Component only** - the 95% case. Drop it in, pass options as props, done.
  You never have to touch the hook.
- **Hook only** - reach for it when you want to render your *own* player UI:
  custom controls, a `<CacheBufferBar>`, a progress overlay, a non-standard
  layout, or to call imperative methods on the returned `handle`.
- **Both at once on the same element** - don't. The component already owns the
  `<video>` and runs the hook for you; running the hook beside it would fight
  over the same element.

Same streaming video, two equivalent ways on web:

```tsx
import { StreamingVideo, useVideoStream } from "media-cache/react";

// (a) Component - batteries included. All streaming knobs are props.
function Player({ url }) {
  return (
    <StreamingVideo
      source={{ uri: url }}
      options={{
        mimeType: 'video/webm; codecs="vp9"',
        prefetchSeconds: 3,      // warm the head
        fetchAheadSeconds: 12,   // sliding window ahead of the playhead
        autoStart: false,        // don't run fetch-ahead until the user plays
      }}
      controls
    />
  );
}

// (b) Hook - same engine, but you own the markup (custom UI, controls, …).
function CustomPlayer({ url }) {
  const stream = useVideoStream(url, {
    mimeType: 'video/webm; codecs="vp9"',
    prefetchSeconds: 3,
    fetchAheadSeconds: 12,
    autoStart: false,
  });
  return (
    <div>
      <video ref={stream.videoRef} />
      {stream.loading && <Spinner />}
      <button onClick={() => stream.handle?.play()}>Play</button>
      <span>phase: {stream.phase}</span>
    </div>
  );
}
```

> **Per-item vs cache-wide.** `prefetchSeconds` / `prefetchBytes` /
> `fetchAheadSeconds` / `downloadMode` can all be set per-stream (shown above)
> *or* defaulted once on the cache via
> [`videoPrefetch`](#video-prefetch-strategies) - the per-item value wins, and
> when omitted the stream inherits the cache-level default.

> **React Native has no video hook - use the component.** The RN package
> (`media-cache-react-native`) exports `<CachedVideo>` / `<StreamingVideo>` but
> *no* `useVideoStream` / `useCachedVideo`. That's because the RN component owns
> the player itself (an ExoPlayer / AVPlayer native view, or a `<video>` on
> react-native-web) - there's no neutral element a hook could hand back. The
> RN `<StreamingVideo>` accepts the **full** streaming bundle, so you rarely
> need to go lower:
>
> ```tsx
> import { StreamingVideo } from "media-cache-react-native";
>
> <StreamingVideo
>   source={{
>     cacheKey: "clip-1",
>     url,
>     options: { prefetchSeconds: 3, fetchAheadSeconds: 12 },
>   }}
>   autoStart={false}   // web only; native players pre-buffer per their load control
>   controls
> />
> ```
>
> If you're driving your **own** player on RN (your own ExoPlayer / AVPlayer
> integration) and just want the cache layer, drop to the raw verbs -
> `cache.stream(url, opts)` / `cache.get(url, opts)` and the `MediaCache` /
> `Handle` API - instead of the component.

**Bottom line:** the component alone is always sufficient; the hook is never
*required* - it exists (web only) for custom-UI cases, and on RN it doesn't
exist at all.

<!-- docs:/platforms -->

<!-- docs:platforms react-native -->

### React Native video components

React Native mirrors the web naming - two components, two tiers:

| Component | Tier | iOS / Android | Web |
|-----------|------|---------------|-----|
| **`<CachedVideo>`** | **Download-then-play** | JS `backend.get()` fully caches the file → local `file://` URI → plain ExoPlayer / AVPlayer (`playbackMode="file"`, no cache data source in the playback path) | `cache.get()` → blob URL in a plain `<video>` |
| **`<StreamingVideo>`** | **Stream-while-cache** | AVPlayer (`AVAssetResourceLoaderDelegate`) / ExoPlayer (`MediaCacheDataSource`) range-streaming via the C++ session | `cache.stream()` (MSE feed, or SW serve-and-fill) |

```tsx
import { useRef } from "react";
import { CachedVideo, StreamingVideo } from "media-cache-react-native";
import type { StreamingVideoHandle } from "media-cache-react-native";

// Simple - download the whole file, then play it locally.
// Both components resolve the cache from the nearest <CacheProvider>, so no
// `cacheInstanceId` is needed (see the provider note below).
function Clip() {
  return (
    <CachedVideo
      source={{ cacheKey: "my-clip", url: "https://cdn.example.com/clip.mp4" }}
      // Full get() passthrough: retry / strategy / ttl / tags / priority /
      // pinned / headers / resolveSignedUrl / …
      options={{ strategy: "cache-first", retry: { transport: { maxRetries: 5 } } }}
      controls
    />
  );
}

// Streaming - MSE / native range-streaming with seek + stall robustness.
function VideoPlayer() {
  const videoRef = useRef<StreamingVideoHandle>(null);
  return (
    <StreamingVideo
      ref={videoRef}
      source={{
        cacheKey: "my-video",
        url: "https://cdn.example.com/video.mp4",
        downloadMode: "progressive", // or "full"
        mimeType: 'video/mp4; codecs="avc1.42E01E"', // required for web MSE
        // Streaming tier now takes the same get()-style options as <CachedVideo>:
        // ttl / tags / headers / priority / retry / pinned / strategy make the
        // streamed video a first-class cache entry (signed-URL resolution runs in
        // JS - pass the resolved url). videoEvictionMode: "whole" | "chunk".
        options: { ttl: 3600, tags: ["feed"], headers: { Authorization: "Bearer …" } },
        videoEvictionMode: "chunk",
      }}
      controls
      resizeMode="contain"
      onProgress={({ currentTime, playableDuration }) =>
        console.log(`${currentTime}s / buffered to ${playableDuration}s`)
      }
      onLoad={({ duration }) => console.log(`Duration: ${duration}s`)}
    />
  );
}
```

Both components connect the native video view to the same `libmediacache` C++ instance created by the JS `MediaCache` (enabling cache stats and buffered ranges to be queried from JS). That instance is resolved automatically from the nearest `<CacheProvider value={cache}>` - wrap your tree once and the components pick it up, so neither `cache` nor `cacheInstanceId` needs to be threaded through props. Pass `cacheInstanceId` explicitly only to override the provider (e.g. multiple cache instances). The `ref` exposes a `seekTo(seconds)` method for programmatic seeking.

Only the native components live in `media-cache-react-native`, under their plain names; the web ones live in `media-cache` and this package's web entry forwards to them, so the single import above gives you the native player on a device and the core's `<video>` in a browser. Plain names on the native side are deliberate - a consumer's `tsc` has no notion of platform extensions, and left to resolve a `.web` sibling it would follow it into `media-cache`, which an app shipping only native does not install.

Underneath, both components render the *same* native view, and `playbackMode` is how it knows which one it is serving: `<StreamingVideo>` renders it with `playbackMode="stream"`, keeping the cache data source (ExoPlayer) / resource loader (AVPlayer) in the playback path, and `<CachedVideo>` with `playbackMode="file"`, pointing the player at the already-downloaded local file with no cache in the path. It is not an app-facing prop - you choose it by choosing the component.

How much runs ahead of the playhead is a different knob, `source.downloadMode`, and it belongs to `<StreamingVideo>`: `"progressive"` (the default) keeps a window ahead of the playhead, `"full"` carries on to the end of the file. `<CachedVideo>` accepts the field for source-shape symmetry and ignores it - the download-then-play tier always fetches the whole file before playback starts.

<!-- docs:/platforms -->

<!-- docs:platforms react-native -->

### React Native streaming session API

For advanced control, the streaming session API provides direct access to download coordination:

```typescript
import { MediaCache } from "media-cache-react-native";

const cache = await MediaCache.create({ name: "mediacache", maxSizeBytes: 500 * 1024 * 1024 });
const session = await cache.createStreamingSession("video-key", videoUrl);

// …or with the full StreamingSessionOptions bundle. It extends GetOptions, so the
// streamed entry honours ttl/tags/headers/priority/retry/pinned, plus the
// streaming-only knobs (downloadMode/prefetchBytes/prefetchSeconds/
// fetchAheadSeconds/videoStorageMode/videoEvictionMode/chunkSizeBytes):
const authed = await cache.createStreamingSession("video-key", videoUrl, {
  downloadMode: "progressive",
  ttl: 3600,
  tags: ["feed"],
  headers: { Authorization: "Bearer …" },
  priority: "high",
  fetchAheadSeconds: 10,   // sliding window kept buffered AHEAD of the playhead
  videoEvictionMode: "chunk",
});

// Query buffer state (all async - never blocks the JS thread)
const ranges = await cache.getBufferedRanges("video-key"); // [{fromBytes, toBytes}, ...]
const total = await cache.getTotalSize("video-key");        // bytes or -1

// Control downloads
cache.requestRange(session.sessionId, 0, 5_000_000);
cache.sessionPlayerIdle(session.sessionId);

// Cleanup
cache.destroyStreamingSession(session.sessionId);
cache.destroy(); // releases the native C++ instance
```

#### `stream()`: web-symmetric handle

`cache.stream()` is the native counterpart of web `cache.stream()`: it creates a
streaming session (registering the key as a first-class entry and auto-warming
the head from `prefetchBytes`/`prefetchSeconds`) and returns a `StreamHandle`
with the same query/control surface as the web handle. Use it when you want a
single handle object rather than the raw `{ sessionId, cacheKey }`:

```typescript
const handle = await cache.stream("video-key", videoUrl, {
  prefetchBytes: 1_000_000,        // warm ~1 MB head, then stop
  strategy: "stale-while-revalidate",
});

await handle.getBufferedRanges();  // [{fromBytes, toBytes}, ...]
await handle.getTotalSize();       // bytes or -1
handle.requestRange(0, 5_000_000); // extend the warm
handle.cancel();                   // player has enough → cancel active downloads
await handle.destroy();
```

(Unlike web there is no `attach(video)` - the native `<StreamingVideo>` /
`<CachedVideo>` components own playback and resume from this session's cached
bytes.)

#### `prefetchStream()`: feed warm (no session kept open)

For social-feed warming - "warm the head of many near-viewport items, never pull
the whole file" - use `cache.prefetchStream()`. It is the native analogue of
web `cache.stream()` *without* `attach()`: it **registers the cache entry**
(first-class: TTL/tags/eviction/manifest - never orphaned bytes) and warms just
the head, then **forgets the session**. A later `createStreamingSession`/player
for the same key resumes from the cached head instantly.

```typescript
// As feed items scroll near-viewport - warm heads cheaply, fire-and-forget:
for (const item of visibleItems) {
  await cache.prefetchStream(item.url, {
    cacheKey: item.cacheKey,            // optional - defaults to the URL
    prefetchBytes: 1_000_000,      // ~1 MB head (preferred for feeds)
    strategy: "stale-while-revalidate",
    tags: ["feed"],
  });
}
// or by seconds (resolved natively via probe + moov):
await cache.prefetchStream(url, { prefetchSeconds: 3 });
```

`prefetchStream(url, options?)` takes the **same options bundle** as
`stream()`/`createStreamingSession` (strategy/ttl/tags/headers/priority/retry/
pinned/`videoStorageMode`/`videoEvictionMode`/`chunkSizeBytes`); the head size
is the `prefetchBytes`/`prefetchSeconds` part of it (`fetchAheadSeconds` has
no effect here - nothing is playing, so there is no playhead to stay ahead of).
The only difference from
`createStreamingSession` is lifecycle: no handle is returned and the session is
auto-released once the warm is in flight. Precedence: `prefetchBytes` wins over
`prefetchSeconds`; with neither set the entry is registered and only a cheap
head probe runs.

<!-- docs:/platforms -->

<!-- docs:platforms flutter -->

### Flutter cache-backed video player

Add `media_cache_video_player` for cache-backed video playback. It is a fork of the official [`video_player`](https://pub.dev/packages/video_player) (Android and iOS only), so the whole `video_player` API is there - `VideoPlayerController`, `VideoPlayer`, `VideoProgressIndicator`, closed captions, audio tracks - plus two cache-backed constructors. Like React Native and Capacitor, it has **two tiers**:

```dart
import 'package:media_cache_video_player/media_cache_video_player.dart';

// ── Streaming tier (stream-while-cache) ──
// The native player reads through the cache, downloading ranges while playing.
final controller = VideoPlayerController.cached(
  cache,
  Uri.parse('https://cdn.example.com/video.mp4'),
  downloadMode: VideoDownloadMode.progressive,
);

// ── Simple tier (download-then-play) ──
// cache.get() the whole file first, then play the finished local file with the
// stock player - no cache data source in the playback path (instant/exact seek).
final controller = VideoPlayerController.cachedDownload(
  cache,
  Uri.parse('https://cdn.example.com/video.mp4'),
  getOptions: const GetOptions(strategy: CacheStrategy.cacheFirst),
);

// ── Or play an already-resolved local file directly ──
final controller = VideoPlayerController.file(File(cachedMedia.src));

await controller.initialize(); // throws if the video can't be loaded
controller.play();

// In your widget tree:
AspectRatio(
  aspectRatio: controller.value.aspectRatio,
  child: VideoPlayer(controller),
)

// Cleanup
await controller.dispose();
```

Coming from `video_player`, swap the dependency and the import; `networkUrl`, `file`, `asset` and `contentUri` controllers behave exactly as upstream and don't touch the cache.

The Flutter video player is built on forked versions of the official `video_player`, `video_player_android` and `video_player_avfoundation` plugins (`media_cache_video_player` / `media_cache_video_player_android` / `media_cache_video_player_avfoundation`). On Android, ExoPlayer reads through a `MediaCacheDataSource` from `media-cache-android` that reads its streaming session (`readSessionBlockingInto`) via JNI. On iOS, AVPlayer reads through a `CacheResourceLoaderDelegate` (Obj-C++) from `MediaCacheKit` via the `mediacache://` custom URL scheme.

<!-- docs:/platforms -->

<!-- docs:platforms flutter -->

### Flutter low-level streaming session API

For advanced use cases, the streaming session API provides direct control over download coordination:

```dart
// All streaming verbs take a single StreamingSessionOptions bundle (extends
// GetOptions + the streaming-only fields downloadMode/prefetchBytes/
// prefetchSeconds/fetchAheadSeconds/videoStorageMode/videoEvictionMode/
// chunkSizeBytes):
final session = cache.createStreamingSession(
  videoUrl, videoUrl,
  options: StreamingSessionOptions(
    downloadMode: VideoDownloadMode.progressive,
    fetchAheadSeconds: 10,   // sliding window kept buffered AHEAD of the playhead
  ),
);

session.requestRange(0, 2 * 1024 * 1024);
final ranges = session.bufferedRanges();
final data = session.read(0, 65536);   // the session's bytes, in memory under network-only
final size = session.totalSize();      // -1 while unknown
session.playerIdle();

session.destroy();
cache.dispose();
```

`cache.stream(cacheKey, url, options: ...)` is a web-symmetric alias for
`createStreamingSession` that returns the same `StreamingSession` handle.

For feed warming - register the entry + warm just the head, then forget the
session - use `cache.prefetchStream` (the native analogue of web `cache.stream()`
without attaching a player). It always creates a first-class cache entry (so the
warmed bytes obey TTL/tags/eviction); a later `createStreamingSession`/player for
the same key resumes from the cached head:

```dart
// Same StreamingSessionOptions bundle as a session; head size comes from
// prefetchBytes (preferred) / prefetchSeconds. The cache key comes from
// options.cacheKey (falling back to the URL):
await cache.prefetchStream(url,
    options: StreamingSessionOptions(cacheKey: cacheKey, prefetchBytes: 1000000, tags: ['feed']));
await cache.prefetchStream(url,
    options: StreamingSessionOptions(prefetchSeconds: 3));
// prefetchBytes wins over prefetchSeconds.
```

The Flutter plugin delegates to the native Android (`media-cache-android`) and iOS (`MediaCacheKit`) SDKs via platform channels. On Android, `FlutterMediaCachePlugin` wraps `dev.mediacache.NativeBridge`. On iOS, `FlutterMediaCachePlugin` wraps `MediaCacheKit` via its C API. This approach avoids duplicating native SDK logic and ensures the same battle-tested code paths are used across Flutter, React Native, and the native demo apps.

<!-- docs:/platforms -->

---

## Web Video Playback: Service Worker vs MSE

<!-- docs:platforms web -->

On the web, `cache.stream()` can deliver video to a `<video>` element through
**two different serving mechanisms** built on the same `RangeStore` substrate.
You rarely choose explicitly - the handle auto-selects - but understanding the
two paths explains every capability difference you'll run into.

### How each path works

**SW pull (serve-and-fill).** The page binds a plain `<video src>`; a
controlling [Service Worker](#service-worker) intercepts the browser's own
HTTP Range requests and answers them with `206 Partial Content` straight from
the `RangeStore`, fetching and persisting any uncached ranges from the network
on demand. The **browser owns buffering** - it decides what to request and
when, exactly as it would against a CDN; the SW just happens to be the origin.
Serving is manifest-driven: the page's `cache.stream()` call registers a
self-describing manifest (cached-range map + `totalSize` + `contentType`) that
tells the SW the key is streamable - a bare `<video src>` that was never
streamed falls through to the network untouched. Setup and wiring:
[SW Range Video Serving (serve-and-fill)](#sw-range-video-serving-serve-and-fill).

**MSE feed (SW-less).** Without a controlling SW, the handle drives the
[Media Source Extensions](https://developer.mozilla.org/en-US/docs/Web/API/Media_Source_Extensions_API)
pipeline instead: `attach(video)` creates a `MediaSource` object URL, and the
session pulls bytes from the cache/network and pushes them into a
`SourceBuffer` via `appendBuffer` - **the cache owns buffering**, byte for
byte. Back-buffer is trimmed behind the playhead, and seeks are translated
into range requests against the `RangeStore`.

### Which to pick

Register a Service Worker and let `stream()` auto-select - that's the
recommended default (no blob URLs, no MSE boilerplate, plays anything the
browser plays). Force a path only when you need its specific behavior:

- **No `mimeType`, no SW** → the handle binds `video.src` directly and the
  browser streams from the network (still warmed/cached for next time, but no
  cache-served playback). Supply `mimeType` to enable the MSE feed.
- **Need HLS / DASH segment caching** → that's the adaptive path (hls.js /
  dash.js on MSE) - see [HLS & DASH Streaming](#hls--dash-streaming); the SW
  path serves progressive files only.
- **Need in-memory or custom non-persistent storage** → MSE feed; the SW can
  only serve from a persistent adapter it can also open (OPFS, IndexedDB,
  Cache API).

### The asymmetries that matter

**Fetch-ahead precision.** The MSE feed honors `fetchAheadSeconds` /
`prefetchSeconds` sliding windows *exactly* - the session issues every range
request itself, so "keep 10 s buffered ahead of the playhead" means exactly
that. The SW path can't make that promise: the **browser** decides how far
ahead to pull (typically a few seconds), and the SW only answers what's
asked. If precise bandwidth control over the playback window matters, use the
MSE feed; if you want the head warmed regardless of path, `prefetchBytes` /
`prefetchSeconds` warming happens on the main thread before playback either
way.

**Codec & container burden.** MSE needs a full codec string
(`mimeType: 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"'`) and
MSE-compatible packaging. Supported today: **MP4** - already-fragmented fMP4
is fed verbatim, and plain (non-fragmented) MP4, including non-faststart
files, is **transmuxed to fMP4 on the fly** from the parsed sample tables -
and **WebM / Matroska**, which Chrome's byte-stream parser accepts as-is
(no transmuxing). Other containers are roadmap. The SW path has no such
burden: the browser parses the file itself, so **anything the browser can
play works** - no codec string, no packaging constraints.

**Storage.** The SW runs in a worker realm and re-opens the adapter by
factory - it needs a persistent backend (OPFS / IndexedDB / Cache API). The
MSE feed reads through the page's cache instance and works with any adapter,
including `MemoryStorageAdapter`.

### Side-by-side

| Aspect | SW pull (serve-and-fill) | MSE feed |
|---|---|---|
| Player wiring | plain `<video src>` | `MediaSource` object URL |
| Needs a controlling Service Worker | Yes | No |
| Who owns buffering | the browser (SW answers Range requests) | the cache (`appendBuffer` feed) |
| Fetch-ahead windows (`fetchAheadSeconds`) | approximate - browser decides how far ahead to pull | exact - session issues every range itself |
| Codec string (`mimeType`) required | No | Yes |
| Container support | any format the browser plays | fMP4 / MP4 (auto-transmuxed) / WebM today |
| Storage adapters | persistent only (OPFS / IndexedDB / Cache API) | any, incl. in-memory |
| Seeking during download | SW fills the gap from the network | MSE handles it |
| HLS / DASH | progressive only | yes (via hls.js / dash.js segment caching) |
| Chunk-level eviction | yes (`videoEvictionMode: "chunk"`) | yes |
| Offline replay | yes | yes |

Both paths share one cache, so warmed bytes are reused across paths and
reloads; you can mix them in one app (e.g. SW pull for plain MP4/WebM, MSE
for HLS/DASH).

<!-- docs:/platforms -->

---

## Native Video Playback: DataSource & Resource Loader

<!-- docs:platforms ios android hybrid flutter -->

The native counterpart to the web explainer above: how stream-while-cache
reaches **ExoPlayer** on Android and **AVPlayer** on iOS. The two platforms
expose opposite interception points, and that asymmetry explains every
behavioral difference between them.

### Android: `MediaCacheDataSource` *is* the byte path

ExoPlayer (media3) loads media through a pluggable `DataSource`; MediaCache's
`MediaCacheDataSource` implements it, so **every byte the player consumes flows
through the cache**:

- `open(dataSpec)` → translates the player's request into a `requestRange`
  against the C++ core, which starts (or resumes) the download.
- `read(buffer)` → the C++ `BlockingReader`: freshly downloaded bytes are
  served from the in-memory TeeBuffer (no disk round-trip); previously cached
  bytes come from the mmap-backed RangeStore; missing bytes block until the
  network delivers them.

Because the cache issues the network reads itself, fetch-ahead is **exact**:
in progressive mode a `ProgressiveBufferController` watches the playback
position and pauses/resumes downloads around a byte window computed from
`fetchAheadSeconds` - `duration + size` when known, else `bitrate × seconds`,
else a clamped default (see
[Progressive Window Sizing](#progressive-window-sizing)).

```kotlin
val factory = cache.dataSourceFactory(VideoDownloadMode.PROGRESSIVE)
val player = ExoPlayer.Builder(context)
    .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
    .build()
```

### iOS: `AVAssetResourceLoaderDelegate` intercepts, AVPlayer owns loading

AVPlayer offers no `DataSource` equivalent - it keeps ownership of loading and
buffering. MediaCacheKit intercepts instead: `cache.playerItem(for:)` rewrites
the asset URL to a custom `mediacache://` scheme, which routes AVPlayer's
byte-range requests to a `CacheResourceLoaderDelegate`:

- A content-length probe (HEAD) answers the player's information request.
- Range requests are served in **256 KB chunks** from the same C++
  `BlockingReader` (TeeBuffer for fresh bytes, mmap for cached).
- In `.full` mode the whole file also downloads in the background from byte 0
  while AVPlayer reads whatever it needs.

```swift
let item = cache.playerItem(for: url, downloadMode: .progressive)
let player = AVPlayer(playerItem: item)
```

Because AVPlayer decides how far ahead to buffer, `fetchAheadSeconds` maps to
`AVPlayerItem.preferredForwardBufferDuration` - explicitly a **hint**, not an
enforced window. That's the platform's only public knob; Android's exact
window has no iOS equivalent.

One hard delegate limitation: AVFoundation refuses to route **HLS segment**
loading through a resource-loader delegate (error `-12881`). MediaCacheKit
ships a lightweight `NWListener` local HTTP proxy on `127.0.0.1` for HLS -
see [iOS HLS Caching (Local Proxy)](#ios-hls-caching-local-proxy).

### Both paths are pull-driven

Unlike the web MSE feed (where the cache pushes bytes into a `SourceBuffer`),
native caching is **pull-driven by the platform player**: `prepare()` makes
ExoPlayer / AVPlayer pre-buffer per their own load control - even while
paused - so there is no native mode that guarantees "zero caching until
play". `downloadMode` / `fetchAheadSeconds` bound how much the cache pulls,
and the player signals `playerIdle()` to cancel downloads once its buffer is
full. For exact head-warming *before* a player attaches, use
`prefetchStream()` /
[head warming](#head-warming-prefetchstream-the-everyday-video-prefetch-verb),
which is precise on every platform. The full per-platform exactness table
lives in
[Prefetch / fetch-ahead support by platform](#prefetch--fetch-ahead-support-by-platform).

### Who sits on top of these two classes

Every framework binding reuses this same engine - there is exactly one native
playback pipeline per platform:

- **React Native** - `<StreamingVideo>` wraps `CachedVideoView`, which uses
  `MediaCacheDataSource` (Android) / `CacheResourceLoaderDelegate` (iOS).
- **Flutter** - `VideoPlayerController.cached`'s forked `video_player` plugins
  read through the same two classes.
- **Ionic / Capacitor** - the [`<media-cache-player>`](#inline-video-player-capacitor--ionic)
  inline player drives the same native players over the C++ core.

### Bring your own player

Both entry points are public, so a custom ExoPlayer/AVPlayer setup gets
cache-backed streaming with two lines: `cache.dataSourceFactory(mode)` on
Android, `cache.playerItem(for:downloadMode:)` on iOS. Third-party web players
(Shaka, hls.js, dash.js, Video.js) are covered by
[Web: Player Adapters](#web-player-adapters).

<!-- docs:/platforms -->

---

## Composite Entries & Byte-Range Caching

A **composite entry** is "one cache entry, many parts": a single parent key whose
content is many sub-resources (segments, byte ranges, shards) sharing one TTL,
one tag set, one footprint, and one eviction unit. It's the primitive that powers
HLS/DASH caching (one entry per video) and byte-range `get()`, but it's
**general-purpose** - use it for any grouped multi-part asset (model-weight
shards, tiled images, sprite atlases, document page images).

It's built on the existing `RangeStore`, so every storage adapter works
unchanged: a composite's parts are separate objects on any adapter, with no
random-access `writeAt` required.

### `cache.composite(cacheKey)`: two layers

```typescript
// Layer 1 - offset-addressed (the general primitive):
const c = cache.composite(parentCacheKey, { ttl, tags, pinned, strategy });
await c.writeChunk(offset, data);            // write bytes at an offset
const buf = await c.readChunk(offset, len);  // null if not fully present
const ranges = await c.ranges();             // ByteRange[] coverage
await c.evictChunk(offset, len);             // drop one chunk

// Layer 2 - id-addressed members (named sub-resources, built on Layer 1):
const m = cache.composite(parentCacheKey).members();
await m.write(memberId, data, { ttl });      // append + record id→{offset,len}
const seg = await m.read(memberId);          // null if absent/evicted
await m.has(memberId);                        // present (derived from coverage)
await m.list();                               // { id, size, present }[]
```

`cache.composite()` takes the **flat** option set
(`CompositeOptions = CacheRequestOptions & CompositeRequestOptions`) - base
request options (`strategy`, `tags`, `pinned`, `version`, `headers`,
`credentials`, `retry`, `resolveSignedUrl`, …) **plus** composite knobs
(`manifestTtl`/`segmentTtl`/`keyTtl`, `videoEvictionMode`, `chunkSizeBytes`,
`format`, `bitrate`). Options follow the same **3-tier inheritance** as
`get()`/`stream()`: per-call value → cache-level config default → built-in
default.

Member presence is **derived from `RangeStore` coverage** (no second source of
truth), so evicting a chunk simply makes its member `present: false` and the
player/consumer refetches.

**Availability.** `cache.composite()` is a first-class API in the **JS core**
(web, and the hybrid frameworks' web side) and the **C++ core** (`mc_composite_*`
/ `mc_video_member_*` C-API, consumed by the iOS/Android SDKs). On native, it
already powers HLS/DASH playback under the hood (the players stream through a
`VideoMemberStore`). For adaptive video you don't need to touch it directly - the
native players use the store automatically.

**Parent-entry option parity.** The per-video `VideoMemberStoreConfig`
(`createVideoMemberStore` / `videoMemberDataSourceFactory`) accepts the **same**
base request-option bucket as the web `cache.composite()` / `CompositeOptions`,
on **every** platform - JS core, C++/C-API, Swift, Kotlin, and all three hybrid
frameworks (React Native, Flutter, Ionic/Capacitor): `ttl`, `tags`, `pinned`,
`priority`, `credentials`, `version`, `ignoreServerHeaders`, `retry` (plus the
composite knobs `manifestTtl`/`segmentTtl`/`keyTtl`, `headers`,
`includeQueryString`, `videoEvictionMode`, `chunkSizeBytes`, `format`, and
`strategy`).
Natively these land on
the **single parent cache entry** the first time a member is written (so an
offline download survives eviction via `pinned`, expires via `ttl`, is grouped
via `tags`, etc.), and they follow the same **3-tier inheritance** as `get()`:
per-call value → cache-level config default → built-in default.

**`videoEvictionMode` works on both cores.** A native composite parent keeps
a **packed chunk table**, so `videoEvictionMode: 'chunk'` is honoured: under
cache-size pressure the sweep drops individual segments (LRU/policy-ranked) and
only reclaims the whole video when its last chunk is gone.
There is no companion storage knob here - a composite's parts are already
separate objects at their own sizes, so it is always chunk-stored and `'chunk'`
eviction is always available. The default is `'whole'`, as everywhere else.

**`version` is persisted on the native parent entry** (and on every native
`get()`/`put()` entry) - the C++ core, C-API, and Swift `MediaCacheKit` store it
and surface it back via `getMetadata`/`list`. The composite `version` is also
wired end-to-end through the **React Native, Flutter, and Ionic/Capacitor**
composite configs (`VideoMemberStoreConfig.version`) on both their native and web
backends, and is read back on the entry's `requestDefaults.version`.

A **direct** `cache.composite(parentCacheKey)` and `cache.createVideoMemberStore()`
binding is also exposed on the hybrid frameworks' *native* side
(**React Native, Flutter, Ionic/Capacitor**) for using composite entries as a
general multi-part primitive from framework code. These bindings are
**control-plane first**: by default you drive the native store (note / fetch /
evict / list - the native layer owns the bytes and the network), so payloads do
**not** cross the bridge. Reading/writing member **bytes** is opt-in (RN uses the
JSI fast path on both architectures, with a base64 bridge fallback; Flutter
uses FFI + a base64 MethodChannel fallback; Capacitor uses a base64 bridge).
**Member granularity** is `Layer-2` (id-addressed members: manifest / segment /
key) plus the full `VideoMemberStore` on every framework, and the lower-level
`Layer-1` offset-addressed chunk API (`writeChunk`/`readChunk`/`ranges`/
`evictChunk`) is exposed on **every** binding - the **JS core**, the
**C-API**, the **Swift** and **Kotlin** SDKs, and all three hybrid frameworks
(**React Native, Flutter, Ionic/Capacitor**). Offsets are caller-chosen (unlike
id-addressed members), which makes it a general "one entry, many offset-addressed
chunks" primitive - useful well beyond HLS/DASH (tiled assets, model shards,
sprite atlases). On the frameworks the chunk bytes cross the bridge on the
explicit read/write verbs (RN/Capacitor base64; Flutter FFI); for adaptive video
prefer the members / `VideoMemberStore` control-plane so bytes stay native-side.

### `range` option: partial fetch for any asset

`range` is a top-level, fetch-time-only option on `get`/`prefetch`/`stream`
(ignored by `put`, never persisted). It accepts **bytes or seconds**:

```typescript
// Arbitrary file - byte range (any server that supports 206/Content-Range):
await cache.get(pdfUrl,  { range: { fromBytes: 0, toBytes: 65_536 } });   // PDF header
await cache.get(zipUrl,  { range: { fromBytes: size - 22, toBytes: size } }); // ZIP EOCD

// Progressive (single-file) MP4 - byte range, or a seconds window:
await cache.get(mp4Url,  { range: { fromBytes: 0, toBytes: 5_000_000 } });
await cache.get(mp4Url,  { range: { fromSeconds: 30, toSeconds: 90 } });

// HLS/DASH manifest - seconds window warms only the covering segments:
await cache.get(masterUrl, { range: { fromSeconds: 30, toSeconds: 90 }, composite: { variant: "highest" } });
```

Ranges fill the **same** entry under one key (no per-range keys); a present range
is a hit, an absent range follows `strategy`.

**Seconds → bytes for progressive MP4 resolves everywhere** - the JS core (web)
and the native engine (C++, behind the iOS/Android SDKs and every framework's
`get({ range: { fromSeconds, toSeconds } })`) probe the head, locate + parse the `moov`,
and convert the window to bytes proportionally to track duration before running
the byte path. A non-MP4 / non-time-addressable asset with no reachable `moov`
is a **soft miss** (warn + `null` result, no network). HLS/DASH seconds are not a
single byte range - pass `composite`/`bitrate` so the **manifest-aware warm**
(below) windows the covering segments instead; native code can also call
`warmVideoSection(store, url, fromSeconds, toSeconds, bitrate)` directly.

**One `bitrate` knob, symmetric across web and native.** Both the web `composite`
warm path and the native `warmVideoSection` pick which rendition to materialise
from a single `bitrate` **string** - the same value that caps player ABR during
playback (see [`bitrate` - one knob for warm + playback](#bitrate-one-knob-for-warm--playback)).
Accepted forms: `"highest"` (default / `"auto"`), `"lowest"`, or a **bits/sec
cap** - plain digits or a `k`/`M`/`G` suffix (`"2500000"` / `"2500k"` / `"2.5M"`)
= the highest rendition at or below the cap, falling back to the lowest if nothing
fits. Parsing is lenient (unparseable → highest). The JS core additionally accepts
a `(variant) => boolean` **predicate** when you call `selectVariantIndex` directly
- that closure form stays web-only (it can't cross the C / FFI / bridge boundary);
the `bitrate` string is exposed everywhere:

| Binding | `bitrate` form |
| --- | --- |
| JS core / web (RN, Ionic web) | `composite: { bitrate: "highest" \| "lowest" \| "auto" \| "2500k" }` |
| C-API | `mc_warm_video_section(..., variant_preference, max_bitrate, ...)` (each binding parses `bitrate` into this wire pair) |
| Swift SDK | `warmVideoSection(store, url:…, bitrate: "highest" \| "lowest" \| "2500k")` |
| Kotlin SDK | `warmVideoSection(store, url, …, bitrate = "highest" \| "lowest" \| "2500k")` |
| React Native | `store.warmSection(url, fromSeconds, toSeconds, bitrate)` where `bitrate: "highest" \| "lowest" \| "auto" \| "2500k"` |
| Flutter | `store.warmSection(url, bitrate: "highest" \| "lowest" \| "2500k")` |
| Ionic/Capacitor | `warmVideoSection(url, { …, bitrate: "highest" \| "lowest" \| "auto" \| "2500k" })` |

### Manifest-aware warm (no new verb)

`get`/`prefetch` recognise an HLS/DASH manifest (content-type + extension +
`composite.format`) and warm segments into the **member store** of the parent
entry - storage warm-ahead, **not** a playback engine (the player still plays):

```typescript
await cache.get(masterUrl);                                  // manifest TEXT only - never the video
await cache.get(masterUrl, { composite: { bitrate: "highest" } });  // full rendition
await cache.prefetch(masterUrl, { composite: { bitrate: "lowest" }, range: { fromSeconds: 0, toSeconds: 30 } });
```

A bare `get(manifestUrl)` caches only the manifest text - segments are fetched
**only** when `bitrate` and/or `range` is given (no surprise multi-GB pulls).
`range` without `bitrate` defaults to the **highest-bitrate** rendition.

---

## HLS & DASH Streaming

MediaCache supports adaptive streaming formats (HLS, DASH) on every platform. On **web** it ships dedicated player adapters (hls.js / dash.js / Shaka) that intercept the player's network requests and route them through the cache; on **native** (iOS/Android, and the hybrid frameworks' native side) the platform player (AVPlayer / ExoPlayer) streams through a `VideoMemberStore`-backed data source. Either way: no double-caching, no forking player repos.

**One entry per video.** Both the web adapters and the native players store a
whole video as a **single
[composite entry](#composite-entries--byte-range-caching)** keyed by its
master-manifest URL: the manifest, media playlists, encryption keys, and every
segment of every variant are **members** under that one parent key. So you can
`invalidate()` / `invalidateByTag()` / measure / pin / evict a video as one unit,
and a section warmed via `get({ range })` is the same data the player reads back
(warm ↔ play interop, offline-after-watch). All three adapters share one internal
helper, `VideoMemberStore`, which captures the parent key from the first request,
applies the member-id scheme (`"manifest"` for the master, the raw URL - plus
`#start-end` for byte-range segments - otherwise), and enforces strategy + per-class
TTLs.

<!-- docs:platforms web -->

### Web: Player Adapters

| Player | Adapter | Import | Mechanism |
|--------|---------|--------|-----------|
| **hls.js** | `createHlsCacheLoader` | `media-cache/hls` | Custom Loader class - replaces the entire transport layer |
| **dash.js** (v5) | `attachDashCacheInterceptor` | `media-cache/dash` | Request + response interceptors via `addRequestInterceptor` / `addResponseInterceptor` |
| **Shaka Player** | `attachShakaCacheFilter` | `media-cache/shaka` | Request + response filters via `NetworkingEngine` |

```typescript
// hls.js - custom loader
import Hls from "hls.js";
import { createHlsCacheLoader } from "media-cache/hls";

const hls = new Hls({
  loader: createHlsCacheLoader({ cache, manifestTtl: 10, segmentTtl: 3600 }),
});
hls.loadSource(manifestUrl);
hls.attachMedia(videoElement);

// dash.js - interceptors
import dashjs from "dashjs";
import { attachDashCacheInterceptor } from "media-cache/dash";

const player = dashjs.MediaPlayer().create();
const detach = attachDashCacheInterceptor(player, cache);
player.initialize(videoElement, mpdUrl, false);

// Shaka Player - filters (supports both HLS and DASH)
import shaka from "shaka-player";
import { attachShakaCacheFilter } from "media-cache/shaka";

const player = new shaka.Player(videoElement);
const detach = attachShakaCacheFilter(player, cache);
await player.load(manifestUrl);
```

<!-- docs:/platforms -->

### Three tiers: pick your level of control

Adaptive playback is layered so you can trade convenience for control. All three
tiers cache into the **same** composite entry and honour the same `bitrate`
knob - they differ only in who constructs the player:

| Tier | API | You bring | Best for |
| --- | --- | --- | --- |
| **1 - Convenience façade** | `cache.stream(url, opts)`, `<StreamingVideo>`, `useCachedMedia` | nothing | "Just play this, warm N seconds, cap the bitrate" |
| **2 - Wrapper** | `createAdaptiveStream(config)` (`media-cache/video`) | a `<video>` element | auto-format-detection + a unified handle, still no library wiring |
| **3 - Adapters** | `createHlsCacheLoader` / `attachDashCacheInterceptor` / `attachShakaCacheFilter` | your own hls.js / dash.js / Shaka instance | full per-player configuration, Shaka, custom ABR |

**Tier 1 - the unified `stream()` verb.** `cache.stream(url, opts)` is
**format-aware**: a `.m3u8` / `.mpd` URL (or an explicit `format: "hls" | "dash"`)
routes to the adaptive player wrapped as the same `StreamHandle` a progressive
MP4 returns, so warm + play share one call. `prefetchSeconds` warms a segment
window of the **selected** rendition (warmed bytes == played bytes), and
`bitrate` both caps playback ABR and picks the warmed rendition:

```typescript
import { MediaCache } from "media-cache";
import Hls from "hls.js";

const cache = MediaCache.create({ storage: /* … */ });
const video = document.querySelector("video")!;

const handle = cache.stream("https://cdn.example.com/movie/master.m3u8", {
  format: "hls",          // optional - sniffed from .m3u8/.mpd otherwise
  prefetchSeconds: 10,    // warm the first 10s of the chosen rendition
  bitrate: "2500k",       // cap ABR + warm the ≤2.5 Mbps rendition
  hlsLib: Hls,            // pass the peer lib (or dashLib for DASH)
});
// No fetchAheadSeconds here: during playback hls.js / dash.js decide how far
// ahead to buffer (their own buffer settings), and the cache stores what they fetch.
await handle.attach(video);
await handle.play();
handle.cancel();
```

**Tier 2 - `createAdaptiveStream`.** `media-cache/video` exports
`createAdaptiveStream(config)` and `detectAdaptiveFormat(url)` - a thin wrapper
that picks hls.js or dash.js for you, attaches it to a `<video>` element, and
routes through the cache. This is what `cache.stream()`, the React-Native-web
`<StreamingVideo>`, and the Capacitor web player use internally.

```typescript
import { createAdaptiveStream } from "media-cache/video";

const handle = createAdaptiveStream({
  cache,
  url: manifestUrl,
  // format: "hls" | "dash",   // optional override for extensionless / signed URLs
  bitrate: "lowest",           // hls.js autoLevelCapping / dash.js ABR settings
  onReady: (player) => { /* raw hls.js / dash.js instance - advanced config */ },
});
await handle.attach(videoElement);
await handle.play();
// handle.seek(ms) · handle.getBufferedRanges() · handle.cancel()
// handle.player  → the raw hls.js / dash.js instance (escape hatch)
```

**Escape hatch.** Tiers 1–2 never trap you: the adaptive handle exposes the raw
library instance via `handle.player` (and the `onReady(instance)` callback), so
any hls.js / dash.js capability the wrapper doesn't surface stays one property
away. Need Shaka, or ABR logic the wrapper doesn't model? Drop to **Tier 3** and
bring your own player - the adapters below give the cache-interception layer with
zero opinions about the player.

### `bitrate`: one knob for warm + playback

`bitrate` is a single **string** that controls both which rendition the cache
warms/prefetches **and** how high the player is allowed to climb during ABR - so
warmed bytes match played bytes. It's accepted on `cache.stream()` /
`<StreamingVideo>` / `<media-cache-player>` `stream-options` / `createAdaptiveStream` options, on the
`composite` warm path, and on `warmSection` / `warmVideoSection`. Forms:
`"highest"` (default / `"auto"`), `"lowest"`, or a bits/sec cap - plain digits or
a `k`/`M`/`G` suffix (`"2500000"` / `"2500k"` / `"2.5M"`).

How the **playback cap** maps per platform - the honest picture (this is a
"we did everything the platform allows", not an omission):

| Platform / player | Mechanism | Exact cap? |
| --- | --- | --- |
| Web - hls.js | `autoLevelCapping` (highest level ≤ cap, else lowest) | **Exact** (level-indexed) |
| Web - dash.js | numeric cap → `abr.maxBitrate.video` (kbps); `"lowest"` → `abr.initialBitrate.video: 1` + `autoSwitchBitrate.video: false` | **Exact** |
| Web - Shaka (Tier 3) | your own `player.configure({ abr: { restrictions: { maxBandwidth } } })` | **Exact** (you own it) |
| Android - ExoPlayer | `DefaultTrackSelector.setMaxVideoBitrate(cap)` (`"lowest"` → `1`) | **Exact** |
| iOS - AVPlayer | `AVPlayerItem.preferredPeakBitRate` (bits/sec) | **Hint only** - AVPlayer treats it as a preferred ceiling, not a hard cap |

The **warm/prefetch** side is exact everywhere (the manifest is parsed and the
matching rendition's segments are the ones fetched). Only iOS *playback* is a
hint, because AVPlayer exposes no hard per-title ABR cap - `preferredPeakBitRate`
is the strongest lever it offers.

**Adapter options.** All three accept per-class TTLs (`manifestTtl`,
`segmentTtl`, `keyTtl`), a per-video `strategy`, and a `cacheOptions` bag that is
forwarded **in full** to the underlying composite entry (`tags`, `headers`,
`credentials`, `version`, `priority`, `pinned`, `retry`, `includeQueryString`,
`resolveSignedUrl`, …) - so a video can carry tags, auth headers, or a signed-URL
resolver. Use `includeQueryString: false` (hls.js `stripQuery: true`) when
segment URLs carry volatile signing params, so member ids stay stable.

```typescript
const hls = new Hls({
  loader: createHlsCacheLoader({
    cache,
    manifestTtl: 10,            // short - the lib refreshes live playlists
    segmentTtl: 7 * 24 * 3600,
    strategy: "cache-first",
    stripQuery: true,           // signed segment URLs → stable member ids
    cacheOptions: {
      tags: ["hls", `video:${videoId}`],
      resolveSignedUrl: (url) => signFromBackend(url),  // per-video resolver
    },
  }),
});
```

**Signed URLs (private S3/CDN).** A `resolveSignedUrl` resolver (per-video via
`cacheOptions`, or cache-level via `MediaCacheConfig.resolveSignedUrl`) signs each
fetch while members stay keyed by the stable URL. Resolved URLs are reused until
they near expiry (auto-parsed from S3/GCS/Azure/CF params or the resolver's
`expiresAt`), and a `401`/`403` triggers a re-resolve + retry (hls.js) or a
re-sign on the player's retry (dash.js/Shaka). Signatures persist via the **index
storage** under `${parentCacheKey}:signed-urls`, so non-expired ones survive an app
restart - same lifecycle as the standard `get()` download path.

<!-- docs:platforms ios android -->

### Mobile: Native Support

Native HLS/DASH uses the **same "one entry per video" model as the web adapters**:
a `VideoMemberStore` captures the master-manifest URL as the parent key and
stores the manifest, media playlists, keys, and every segment as **members**
under it - so a streamed video is one cache unit on native too (one
`invalidate()`/`pin()`/measure, warm-↔-play interop, offline-after-watch), and
shares the cross-platform `SignedUrlSession` (resolve-once / reuse-until-expiry /
one free re-resolve on a *reused* 401/403).

| Platform | HLS | DASH | How |
|----------|-----|------|-----|
| **Android** | Native | Native | ExoPlayer + `VideoMemberDataSource` (a media3 `DataSource`) - `DefaultMediaSourceFactory` auto-detects HLS vs DASH from the URI; every manifest/segment/key fetch routes through the per-video `VideoMemberStore` |
| **iOS** | Native | Not supported by AVPlayer | Local HTTP proxy (`HlsProxyServer`) rewrites m3u8 URIs and routes every segment through the per-video `VideoMemberStore` |

On Android, build the factory from the cache - `cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "hls" | "dash"))` - and hand it to `DefaultMediaSourceFactory`; for progressive streams `cache.dataSourceFactory()` is still the path. On iOS, `cache.playerItem(for: hlsURL)` (or `isHLS: true`) returns the proxy-backed `AVPlayerItem`.

<!-- docs:/platforms -->

<!-- docs:platforms hybrid flutter -->

### Frameworks (React Native / Flutter / Ionic): native vs web

The framework video components act as the **control-plane**: on **native**
(Android/iOS) they drive the platform player, which does the adaptive work
through `VideoMemberStore`; on **web** they auto-detect HLS/DASH and route it
through the cache via hls.js / dash.js, falling back to progressive otherwise.

| | React Native | Flutter | Ionic / Capacitor |
|---|---|---|---|
| **Native HLS** | ✅ `<StreamingVideo>` (ExoPlayer / AVPlayer) | ✅ `VideoPlayerController.cached` | ✅ `<media-cache-player>` |
| **Native DASH** | ✅ Android only | ✅ Android only | ✅ Android only |
| **Web HLS/DASH** | ✅ RN-web `<StreamingVideo>` - supply hls.js / dash.js (below) | N/A (no Flutter Web) | ✅ `<media-cache-player>` on the JS engine (browser, Android) - supply hls.js / dash.js (below). Not on iOS: no `MediaSource` |

- **Format auto-detection.** The components sniff the URL extension
  (`.m3u8`/`.m3u` → HLS, `.mpd` → DASH) and route the stream tier through
  `VideoMemberStore` (native) or hls.js / dash.js (web). All platforms also honour
  an explicit `format: "hls" | "dash"` hint for signed manifest URLs that carry no
  extension - the RN `<StreamingVideo>` `source.format` (native **and** web), the
  Capacitor player's `options.format` (`stream-options` on the element), and
  Flutter's controller. (On iOS `"dash"`
  falls back to progressive - AVPlayer has no DASH.) React Native works on **both**
  the old and new architectures.
- **Web adaptive is wired into the framework components, but you supply the
  player library.** On web the RN `<StreamingVideo>` routes every
  manifest/segment fetch through the cache (shared `createAdaptiveStream` helper
  in `media-cache/video`), using the same one-entry-per-video model as the direct
  adapters below. Progressive video still uses `stream()` (MSE / Service Worker).
  hls.js / dash.js are **not** bundled and cannot be loaded on your behalf - the
  two together roughly double a web bundle, and the lazy fallback is a runtime
  `import()` of a bare specifier, which no browser resolves. Hand them in once at
  the root instead (below). For finer control you can still wire the JS adapters
  (`media-cache/hls` · `/dash` · `/shaka`) directly against your `cache` instance.

#### React Native web: supplying hls.js / dash.js

Install them in your app (`npm i hls.js dashjs`), then keep them out of the
native bundle with a platform-split module. Metro resolves `.web.ts` ahead of
its `.ts` sibling when targeting web, so the device build never references
either package:

```ts
// src/adaptive-libs.ts         - iOS / Android
import type { AdaptiveLibs } from 'media-cache-react-native';
export const adaptiveLibs: AdaptiveLibs = {};
```

```ts
// src/adaptive-libs.web.ts     - web
import Hls from 'hls.js';
import * as dashjs from 'dashjs';
import type { AdaptiveLibs } from 'media-cache-react-native';
export const adaptiveLibs: AdaptiveLibs = { hls: Hls, dash: dashjs };
```

Mount the provider at the root. It is exported from both entry points - the real
one on web, an inert one on device, where AVPlayer and ExoPlayer parse these
formats themselves - so there is no `Platform.OS` check to write:

```tsx
import { AdaptiveLibsProvider } from 'media-cache-react-native';
import { adaptiveLibs } from './src/adaptive-libs';

<AdaptiveLibsProvider value={adaptiveLibs}>
  <CacheProvider value={cache}>
    <App />
  </CacheProvider>
</AdaptiveLibsProvider>
```

Every `<StreamingVideo>` below it can then play HLS and DASH. A `hlsLib` /
`dashLib` prop on an individual video overrides the provider; without either,
adaptive playback throws with a message saying so.

`<CachedVideo>` is download-then-play and refuses a manifest URL by design -
adaptive sources belong to `<StreamingVideo>`.

#### Capacitor / Ionic JS engine: supplying hls.js / dash.js

Same reasoning, one function instead of a provider. Install the libraries in
your app (`npm i hls.js dashjs`) and register them once at startup, wherever
the JS engine streams - the browser, and Android if you give it a
`JsMediaCache`:

```ts
import { Capacitor } from '@capacitor/core';
import { setAdaptiveLibs } from 'media-cache-capacitor';

const platform = Capacitor.getPlatform();
if (platform === 'web' || (platform === 'android' && usesJsEngine)) {
  void Promise.all([import('hls.js'), import('dashjs')]).then(
    ([hls, dashjs]) => setAdaptiveLibs({ hls: hls.default, dash: dashjs }),
  );
}
```

The check matters more here than it does in React Native: the same JS bundle
runs inside the native WebView, so without it a native-engine build ships both
libraries and never calls them - AVPlayer and ExoPlayer handle these formats
natively. iOS never needs them: its WebView has no `MediaSource`, so the JS
engine cannot stream adaptive video there at all. A dynamic `import()` behind
the check keeps them out of the initial chunk either way.

Once registered, `<media-cache-player>` and `cache.stream()` play HLS and DASH
sources on the JS engine through the same path as progressive media; the
format is detected from the URL. Without them, an adaptive source fails with a
message saying which library is missing.

<!-- docs:/platforms -->

<!-- docs:platforms ios -->

### iOS HLS Caching (Local Proxy)

AVFoundation's `AVAssetResourceLoaderDelegate` cannot serve HLS segment data directly (error -12881). MediaCacheKit solves this with a lightweight `NWListener`-based local HTTP proxy on `127.0.0.1` - zero external dependencies, ~300 lines of Swift.

**How it works:**

1. When `playerItem(for:)` receives a `.m3u8` URL, it starts the proxy (if not already running) and returns an `AVPlayerItem` pointing to `http://127.0.0.1:PORT/playlist?url=<original>`
2. AVPlayer requests the master playlist through the proxy, which fetches it from the origin and rewrites all URIs (variant streams, segments, keys, init segments) to point back to `localhost`
3. Each segment request goes through the video's **`VideoMemberStore`** - cache-first, stored as a member under the master-manifest parent key, so repeated playback or scrubbing serves from disk instantly and the whole video is one cache unit
4. When the player is destroyed, the proxy reference count decrements; it shuts down when the last HLS player is released

**What gets rewritten:** variant stream URIs (`#EXT-X-STREAM-INF`), segment URIs after `#EXTINF`, `#EXT-X-KEY` encryption keys, `#EXT-X-MAP` init segments, `#EXT-X-I-FRAME-STREAM-INF`, and `#EXT-X-SESSION-KEY`.

**Deep cache integration:** Manifest, keys, and every segment are members of one composite entry keyed by the master-manifest URL. Eviction policies, strategies, metrics, events, signed URLs, pinning - all apply to the video as a unit, just like progressive files. React Native and Flutter iOS share this exact path: both now go through **MediaCacheKit** (via the `@objc` `MCKitCache` facade), so there is one tested HLS-proxy + resource-loader implementation across the native SDK and both hybrid frameworks (old and new RN architectures included).

```swift
// Automatic - .m3u8 extension triggers the proxy path
let item = cache.playerItem(for: hlsURL)
let player = AVPlayer(playerItem: item)
player.play()

// Or force HLS mode explicitly
let item = cache.playerItem(for: url, isHLS: true)
```

**Live streams** are supported - playlists are fetched fresh from the origin on every request so growing segment lists are always up to date.

<!-- docs:/platforms -->

### Manifest Parsers & Sessions

Built-in parsers for both formats, useful for prefetching and inspection:

```typescript
import { createHlsSession } from "media-cache/hls";
import { createDashSession } from "media-cache/dash";

// HLS: parse manifest, prefetch segments
const hlsSession = await createHlsSession(m3u8Url, fetch);
await hlsSession.prefetchSegments(cache, 0, 10);

// DASH: parse MPD, inspect representations
const dashSession = await createDashSession(mpdUrl, fetch);
const videoReps = dashSession.getVideoRepresentations();
await dashSession.prefetchSegments(cache, videoReps[0].id, 0, 10);
```

For detailed integration examples, see [Third-Party Video Players](#third-party-video-players).

---

## Third-Party Video Players

MediaCache integrates with third-party players through adapters that plug
into each player's extension API - no forks. Two integration patterns exist,
depending on who owns the streaming pipeline:

| Pattern | Who fetches data | When to use |
|---------|-----------------|-------------|
| **Built-in MSE / SW** | MediaCache (`cache.stream()`) | Progressive MP4/WebM on a plain `<video>`, no player library |
| **Player adapter** | The player library, routed through MediaCache | hls.js, dash.js, Shaka, Video.js, Plyr, … |

For **hls.js / dash.js / Shaka Player**, use the dedicated adapters
(`createHlsCacheLoader`, `attachDashCacheInterceptor`,
`attachShakaCacheFilter`) documented with examples in
[Web: Player Adapters](#web-player-adapters) - each one replaces only the
player's transport layer, so ABR, buffer management, and DRM are untouched,
and every manifest/segment/key flows through the cache (offline replay
included).

<!-- docs:platforms web -->

### Video.js

Video.js manages its own MSE pipeline (VHS). Pair it with the generic
`StreamingPlayerAdapter` to prefetch and cache bytes alongside Video.js's
playback:

```javascript
import videojs from "video.js";
import { createStreamingAdapter } from "media-cache/video";

const adapter = createStreamingAdapter(cacheKey, url, storage, fetcher, emitter);

const player = videojs("my-player", {
  sources: [{ src: url, type: "video/mp4" }],
});

player.on("play", () => adapter.onPlay(player.currentTime() * 1000));
player.on("pause", () => adapter.onPause());
player.on("seeking", () => adapter.onSeek(player.currentTime() * 1000));
player.on("ended", () => adapter.onPlaybackEnd());

adapter.on("bufferProgress", (e) => {
  // e.bufferedRanges, e.bufferedPercent, e.bufferedTimeline
});

player.on("dispose", () => adapter.destroy());
```

### Plyr (and other `<video>` wrappers)

Plyr wraps a plain `<video>` element, so the built-in streaming handle works
directly on the underlying element:

```javascript
import Plyr from "plyr";

const video = document.getElementById("player");
const plyr = new Plyr(video);

const handle = cache.stream(url, { mimeType: 'video/mp4; codecs="avc1.640029,mp4a.40.2"' });
await handle.attach(video);   // MSE feed (or SW-served src when a SW controls)
```

The same pattern covers any library that decorates a `<video>` element rather
than owning the byte pipeline.

### The generic adapter API

For players not covered above, `createStreamingAdapter` (from
`media-cache/video`) is a bidirectional low-level interface - you forward the
player's lifecycle, it drives cache-backed range fetching and reports buffer
state:

```typescript
const adapter = createStreamingAdapter(cacheKey, url, storage, fetcher, emitter, {
  prefetchWindowMs: 10_000,
  pauseDownloadOnPause: true,
});
```

Player → adapter (call these from your player's events):

| Method | When to call |
|--------|-------------|
| `adapter.onPlay(currentTimeMs)` | Player starts or resumes |
| `adapter.onPause()` | Player pauses |
| `adapter.onSeek(targetTimeMs)` | Player seeks |
| `adapter.onBufferRequest({ fromBytes, toBytes })` | Player requests a byte range |
| `adapter.onPlaybackEnd()` | Playback reached the end |
| `adapter.onError(error)` | Player error |

Adapter → player (subscribe via `adapter.on(...)`):

| Event | Payload |
|-------|---------|
| `bufferProgress` | `bufferedRanges`, `bufferedPercent`, `bufferedTimeline`, `totalSize` |
| `seekReady` | `timeMs` - data around the seek target is available |
| `streamReady` | `uri`, `initialBufferedPercent` - initial data available |
| `downloadComplete` | `totalSize` - entire file cached |
| `stalled` | `timeMs`, `missingRange` - buffer underrun |
| `error` | `error`, `recoverable` |

<!-- docs:/platforms -->

<!-- docs:platforms hybrid native -->

### Mobile players

On mobile the players are first-party and the cache sits underneath them -
see [Native Video Playback](#native-video-playback-datasource--resource-loader):

- **Android** - `cache.dataSourceFactory()` plugs into any ExoPlayer setup;
  ExoPlayer's `HlsMediaSource` / `DashMediaSource` route all segment I/O
  through it, so **HLS and DASH caching work out of the box**. (Progressive
  buffer control is for single-file playback; ExoPlayer manages adaptive
  buffering itself.)
- **iOS** - `cache.playerItem(for:)` covers progressive MP4 via the resource
  loader; **HLS** goes through the
  [local HTTP proxy](#ios-hls-caching-local-proxy). DASH is not natively
  supported by AVPlayer.

<!-- docs:/platforms -->

### Platform support matrix

| Format | Web (Chrome/Firefox) | Web (Safari) | Android | iOS |
|--------|---------------------|-------------|---------|-----|
| **Progressive MP4 / WebM** | MSE / SW | MSE / SW | ExoPlayer + `MediaCacheDataSource` | AVPlayer + resource loader |
| **HLS** | hls.js + `CacheLoader` | Native, or hls.js + `CacheLoader` | ExoPlayer + `MediaCacheDataSource` | AVPlayer + [local proxy](#ios-hls-caching-local-proxy) |
| **DASH** | dash.js interceptor or Shaka filter | dash.js interceptor or Shaka filter | ExoPlayer + `MediaCacheDataSource` | Not supported by AVPlayer |

---

## Video Prefetch Strategies

> **File prefetch vs. video prefetch.** To warm *whole files* in a batch (images,
> app shell, API payloads) use [`cache.prefetch(...)`](#prefetching). This section
> is about *streaming video*: controlling how much of a video is downloaded and
> **when** - the sliding download window during playback (`downloadMode`),
> one-shot **head-warming** so playback starts instantly
> (`cache.prefetchStream(url, options?)`),
> and **explicit-window adaptive warming** of an HLS/DASH rendition
> (`cache.warmVideoSection(url, options?)`).
>
> **Two verbs, one shape everywhere.** `prefetchStream(url, options?)` (everyday,
> progressive *and* adaptive) and `warmVideoSection(url, options?)` (explicit
> `[fromSeconds, toSeconds)` window of an adaptive rendition) take the **same url-first
> shape and an options bundle** on every binding: web/JS core, React Native,
> Flutter, Ionic/Capacitor, iOS/Swift and Android/Kotlin.
>
> > **Gotcha - a manifest URL is "just a file" to `cache.prefetch(...)`.** Passing
> > an `.m3u8`/`.mpd` URL to the *file* `prefetch` verb caches only the **manifest
> > text**, not the media (it's a plain `get()` with no `composite`). To warm
> > HLS/DASH *media* you must use the **video** verbs (`prefetchStream` /
> > `warmVideoSection`).

All platforms support configurable prefetch behaviour:

| Strategy | Behaviour | Use Case |
|----------|-----------|----------|
| **Full** | Downloads the entire file from byte 0 in the background while the player streams from the cache. | Offline caching, ensuring the full video is available for future playback. |
| **Progressive** | Downloads a sliding window (~30 seconds) ahead of the playback position. Pauses download when the player is idle; resumes on play/seek. | Bandwidth-sensitive scenarios where the user may not watch the entire video. |

<!-- docs:tabs fences -->

```swift
// iOS - full (downloads entire file)
cache.playerItem(for: url, downloadMode: .full)

// iOS - progressive (on-demand ranges only)
cache.playerItem(for: url, downloadMode: .progressive)
```

```kotlin
// Android - full (downloads entire file)
cache.dataSourceFactory(VideoDownloadMode.FULL)

// Android - progressive (sliding window ahead of playback)
cache.dataSourceFactory(VideoDownloadMode.PROGRESSIVE)
```

```typescript
// React Native - via the streaming component (downloadMode is a streaming concept)
<StreamingVideo source={{ cacheKey: "k", url, downloadMode: "progressive" }} />
```

```typescript
// Web - per-stream option on cache.stream()
cache.stream(url, { downloadMode: "full" })         // whole file in the background
cache.stream(url, { downloadMode: "progressive" })  // sliding window ahead of playhead
```

<!-- docs:/tabs -->

### Progressive Window Sizing

On Android, the progressive window size is duration-based rather than a fixed byte count. The `MediaCacheDataSource` calculates the window using a 3-tier fallback:

1. **Duration + total size known** - `windowBytes = (totalSize / durationMs) * 30_000`
2. **Bitrate estimate only** - `windowBytes = bitrate * 30`
3. **Fallback** - Default 10 MB, clamped between 2 MB and 50 MB

On iOS, AVPlayer manages its own buffer window natively. The cache responds to AVPlayer's range requests and cancel events - progressive mode simply stops downloading when the player signals it has enough data.

### Head warming: `prefetchStream`, the everyday video-prefetch verb

Beyond the download mode, every streaming entry can be **head-warmed** so the
first frames are already on disk before playback starts. `cache.prefetchStream`
is the video counterpart of [`cache.prefetch`](#prefetching) - the same
**url-first, fire-and-forget** shape on every platform (web/JS core included):

```
cache.prefetchStream(url, options?)   // options carries cacheKey, prefetchBytes/Seconds, bitrate, tags, …
```

It **registers a first-class cache entry** (TTL / tags / eviction / manifest -
never orphaned bytes), warms just the head - `options.prefetchBytes` (preferred)
or `options.prefetchSeconds`, resolved to bytes natively via a cheap probe +
`moov` parse - then **releases the session**. A later `stream()` /
`createStreamingSession` / player for the same key resumes from the cached head
instantly. On web this is `cache.stream()` *without* `attach()`. It routes an
adaptive (`.m3u8`/`.mpd`) URL through the adaptive warm (`bitrate` picks the
rendition, `prefetchSeconds` the window); a progressive URL warms bytes.

You can also **auto-warm on session create** - pass `prefetchBytes`/
`prefetchSeconds` to `createStreamingSession` / `stream()` and the head is
fetched when the session is created.

<!-- docs:tabs fences -->

```typescript
// Web / JS - url-first, fire-and-forget (resolves once the head is warmed).
await cache.prefetchStream("https://cdn/feed/clip.mp4", { prefetchBytes: 1_000_000, tags: ["feed"] });
```

```typescript
// React Native - identical url-first shape (cacheKey lives in options).
await cache.prefetchStream("https://cdn/feed/clip.mp4", { prefetchBytes: 1_000_000, tags: ["feed"] });
```

```dart
// Flutter - url-first; the head size + cacheKey ride in options.
await cache.prefetchStream("https://cdn/feed/clip.mp4", options: StreamingSessionOptions(prefetchBytes: 1000000, request: GetOptions(tags: ['feed'])));
```

```swift
// iOS / Swift - url-first; the key comes from options.request.cacheKey (else the URL).
cache.prefetchStream("https://cdn/feed/clip.mp4", options: StreamingSessionOptions(prefetchBytes: 1_000_000))
```

```kotlin
// Android / Kotlin - already url-first.
cache.prefetchStream("https://cdn/feed/clip.mp4", StreamingSessionOptions(prefetchBytes = 1_000_000))
```

```typescript
// Ionic / Capacitor
await cache.prefetchStream("https://cdn/feed/clip.mp4", { prefetchBytes: 1_000_000 });
```

<!-- docs:/tabs -->

Precedence is uniform across platforms: `prefetchBytes` wins over
`prefetchSeconds`; with neither set the entry is still registered and only a
cheap head probe runs.

### Adaptive (HLS/DASH) warming: `warmVideoSection`

For an **adaptive** source you rarely want the whole file - you want a specific
**rendition** and a **window**. `cache.warmVideoSection(url, options?)` is the
explicit-window sibling of `prefetchStream`: it parses the manifest, selects the
`bitrate` rendition, and warms init/map + the covering segments (+ HLS AES keys)
into **one composite cache entry**. The member store is **implicit** - created,
used, and released internally (pass an explicit store on the native SDKs, or use
`store.warmSection(...)`, to reuse one across sections/renditions).

```
cache.warmVideoSection(url, { fromSeconds?, toSeconds?, bitrate?, ...request })
```

- **`bitrate` - the primary adaptive knob.** `"highest"` (default) / `"lowest"` /
  a cap (`"2500000"` / `"2.5M"`). Selects the rendition to warm; no-op on a
  progressive source.
- **`fromSeconds` / `toSeconds` - the window.** Omit both to warm the **whole** video;
  boundaries snap **outward** to whole segments.
- **`prefetchBytes` and `downloadMode` are N/A for adaptive** (segment/time-based,
  not byte-based) - the seconds window applies instead.
- **`ttl` / `tags` / `headers` / `priority` / `pinned` / `cacheKey` apply to the
  composite parent** and propagate to its members. A per-call `cacheKey` matters
  for **signed manifest URLs** (a stable key across expiring links).
- It's **tolerant** - a single unreachable segment is counted in
  `membersFailed`, not thrown - and returns per-class member tallies.

On the JS core it's sugar over `get(url, { composite: { bitrate }, range: {
fromSeconds, toSeconds } })`, which stays valid as the low-level primitive.

<!-- docs:tabs fences -->

```typescript
// Web / JS - warm the first 30s of the lowest rendition into one entry.
const res = await cache.warmVideoSection("https://cdn/vod/master.m3u8", {
  fromSeconds: 0, toSeconds: 30, bitrate: "lowest", tags: ["vod"],
});
// { parentCacheKey, format: "hls", membersWarmed, membersFailed }
```

```typescript
// React Native - cache-level (member store implicit).
await cache.warmVideoSection("https://cdn/vod/master.m3u8", { fromSeconds: 0, toSeconds: 30, bitrate: "lowest" });
```

```dart
// Flutter - cache-level; reuse a store via store.warmSection(...) for advanced cases.
await cache.warmVideoSection('https://cdn/vod/master.m3u8',
    options: WarmVideoSectionOptions(fromSeconds: 0, toSeconds: 30, bitrate: 'lowest'));
```

```swift
// iOS / Swift - url-first; pass options.store to reuse a member store.
cache.warmVideoSection("https://cdn/vod/master.m3u8",
    options: WarmVideoSectionOptions(fromSeconds: 0, toSeconds: 30, bitrate: "lowest"))
```

```kotlin
// Android / Kotlin - url-first; store implicit unless you pass options.store.
cache.warmVideoSection("https://cdn/vod/master.m3u8",
    WarmVideoSectionOptions(fromSeconds = 0.0, toSeconds = 30.0, bitrate = "lowest"))
```

```typescript
// Ionic / Capacitor
await cache.warmVideoSection("https://cdn/vod/master.m3u8", { fromSeconds: 0, toSeconds: 30, bitrate: "lowest" });
```

<!-- docs:/tabs -->

### Controlling *when* a stream caches: prefetch, fetch-ahead, and `autoStart`

A streaming session has **two distinct download phases**, and they are
independent of whether the video is *playing*:

1. **Prefetch (one-shot head warm)** - `prefetchBytes` / `prefetchSeconds`.
   Downloads `[0 … N]` once, up front, so the first frames are ready. Fires
   `prefetchReady`. `prefetchBytes` wins over `prefetchSeconds`; with neither
   set, nothing is warmed up front.
2. **Fetch-ahead (sliding window)** - `fetchAheadSeconds`. While the session is
   "streaming", a background loop keeps roughly this many seconds cached *ahead
   of the playhead* (progressive mode). Defaults to 10s.

> **`autoStart` is not `autoplay`.** `autoStart` (a `useVideoStream` hook
> option, default `true`) controls whether the **fetch-ahead loop** runs
> proactively after attach, or waits until the user plays. Whether the video
> *plays on load* is a separate, pure-playback concern - the `paused` prop on
> the components, or the `muted`/`autoPlay` attributes on your own `<video>`
> with the hook. They compose freely.

Three common modes (web, via the `useVideoStream` hook - full control):

```tsx
// 1. Lazy - no prefetch, no proactive caching. Network only starts when the
//    user presses play (the element's 'play' event resumes the cache loop).
const s = useVideoStream({ mimeType, autoStart: false });

// 2. Warm head, then idle - prefetch N seconds up front and stop; the
//    fetch-ahead loop begins on play. (The prefetch still completes.)
const s = useVideoStream({ mimeType, autoStart: false, prefetchSeconds: 5 });

// 3. Ready to go - prefetch N seconds AND keep the fetch-ahead window full so
//    playback can start instantly, immediately or on a button press (default).
const s = useVideoStream({ mimeType, prefetchSeconds: 5, fetchAheadSeconds: 15 });

// Imperatively flip the fetch-ahead loop at any time:
s.startCaching();
s.stopCaching();
```

`pauseOnPause: true` is the complementary knob - stop downloading while the
user has the video paused (default `false` keeps filling the window in the
background).

**Native (ExoPlayer / AVPlayer) caveat.** Native caching is *pull-driven by the
platform player*, so it works a little differently:

- Set prefetch + window on the component's `source.options`
  (`prefetchSeconds` / `prefetchBytes` / `fetchAheadSeconds` / `downloadMode`).
  On iOS `fetchAheadSeconds` maps to `AVPlayerItem.preferredForwardBufferDuration`.
- **Mode 3 is the native default** - the player warms the head and buffers ahead.
- **Modes 1 & 2 are only approximated** on native: `prepare()` makes
  ExoPlayer / AVPlayer pre-buffer per their own load-control *even while
  paused*, so there is no native `autoStart` that guarantees "zero caching
  until play". `downloadMode`/`fetchAheadSeconds` bound how much the cache
  pulls, and the player signals `playerIdle()` to cancel downloads once its
  buffer is full - but strict deferral would need player-buffer config / lazy
  `prepare()`, which isn't exposed today.

#### Prefetch / fetch-ahead support by platform

The **one-shot head warm** (`prefetchBytes` / `prefetchSeconds`) is an *exact*
operation everywhere - the core simply fetches `[0 … N]` up front, so it behaves
identically across every runtime. The **sliding fetch-ahead window**
(`fetchAheadSeconds`) is different: whether we can hold an *exact* window depends
on who owns the byte path on that platform. The table below is the honest
account of what each platform can do and why.

Legend: **✅ exact** = enforced byte/seconds window we control · **🟡 hint** =
forwarded to the platform player, which decides the real buffering · **⚠️ n/a** =
architecturally not applicable on that path (use the alternative noted).

| Platform / runtime | `prefetchBytes` | `prefetchSeconds` | `fetchAheadSeconds` | Fetch-ahead mechanism |
|---|:--:|:--:|:--:|---|
| **Web - MSE** (`cache.stream()` + `attach`) | ✅ | ✅ | ✅ | Page-side cache loop bounds fetches to `currentTime + window`. |
| **Web - Service Worker** (serve-and-fill) | ✅ | ✅ | ⚠️ n/a | The *browser* issues the media element's `Range:` requests; the SW only serves-from-cache + fills misses. There is no page loop to bound a window. Use the MSE path for an exact window. |
| **Android - ExoPlayer** (RN / Flutter / Capacitor / native) | ✅ | ✅ | ✅ | `MediaCacheDataSource` sits in the byte path, so we compute an exact byte window (`bitrate × seconds`, clamped) and request precisely that far ahead. Cache-level default is honored when no per-session value is set. |
| **iOS - AVPlayer** (RN / Flutter / Capacitor / native) | ✅ | ✅ | 🟡 hint | AVPlayer owns buffering; the only knob it exposes is `AVPlayerItem.preferredForwardBufferDuration`, a *hint*. There is no API for an exact byte/seconds window, so `fetchAheadSeconds` is passed as that hint (cache-level default honored when no per-session value is set). |
| **Flutter desktop** (FFI, no bundled player) | ✅ | ✅ | ✅¹ | No built-in player, but the C++ session honors `fetchAheadSeconds` (`bufferAheadMs`) on `requestForTime`, so a caller-driven session gets an exact window. |
| **Node** (`createStreamingSession`) | ✅ | ✅ | ✅¹ | Same session-level window as desktop; you drive `requestRange` / `requestForTime` yourself. |

¹ Applies to the streaming **session** (`requestForTime`), since there is no
platform player attached.

**Why iOS is a hint and Android is exact - it's not an omission.** On Android
our `MediaCacheDataSource` is the thing that actually issues the network reads, so we
can (and do) enforce an exact `bitrate × fetchAheadSeconds` byte window. On iOS,
`AVPlayer` reads through an `AVAssetResourceLoaderDelegate` but keeps ownership
of *how far ahead* it buffers; the platform's only public control is
`preferredForwardBufferDuration`, which is explicitly a hint. We map
`fetchAheadSeconds` onto it and let AVPlayer honor it as best it can - that is
the most the platform allows. Likewise, on the Service Worker path the browser
drives the requests, so a page-controlled window doesn't exist there; the MSE
path (which we also ship) gives you the exact window when you need it.

> Precedence on every platform: a per-session `StreamingSessionOptions` value
> wins over the cache-level `videoPrefetch` default, and `prefetchBytes` wins
> over `prefetchSeconds`.

---

## Inline Video Player (Capacitor / Ionic)

<!-- docs:platforms ionic -->

**Capacitor / Ionic only.** The `<media-cache-player>` web component ships
with `media-cache-capacitor` and provides an **inline** video player inside
your Capacitor/Ionic app, backed by the media cache. What it plays through
follows the engine behind its `cache`:

| Engine | Player | Streams |
|--------|--------|---------|
| `NativeMediaCache` (iOS, Android) | A native **AVPlayer** / **ExoPlayer** view the element positions over or behind itself - the same native pipeline as React Native's `<StreamingVideo>` and Flutter's `VideoPlayerController.cached` | Always |
| `JsMediaCache` in the browser or on Android | A `<video>` inside the element, fed by the core's `cache.stream()` (MSE or Service Worker; hls.js/dash.js for adaptive) | Yes |
| `JsMediaCache` on iOS | A `<video>` inside the element | No - WKWebView has no `MediaSource`, so a progressive video downloads, then plays. HLS / DASH are refused with a `player-error` pointing at the native engine. |

Everything below about the fundamental challenge, position modes and
clipping is about the **native engine's** view. A JS engine's `<video>` is
ordinary page content: CSS lays it out and clips it, and it scrolls with the
page, with no lag and no presentation to manage.

### The fundamental challenge

In a hybrid (Capacitor/Ionic) app, all HTML content renders inside a single native
**WebView**. Native views (AVPlayer on iOS, ExoPlayer on Android) exist as
**siblings** of that WebView in the native view hierarchy - they have absolutely
no knowledge of the DOM, CSS layout, scroll position, headers, tab bars, or any
other HTML structure. There is no API to embed a native view *inside* the WebView's
DOM tree.

This means any solution that synchronises a native player with HTML content is
inherently an approximation. The component does its best: a `ResizeObserver`,
scroll listeners (including Ionic's `ionScroll`), and `requestAnimationFrame`
keep the native view aligned with the web component's bounding rect. But because
the native view and the WebView are separate surfaces, **slight visual lag during
fast scrolling is unavoidable** - the native frame update always trails the
WebView's compositor by at least one frame.

> **Recommendation:** For the best user experience, prefer a **fullscreen overlay
> player** (tap a thumbnail, go fullscreen, dismiss when done). This avoids all
> stacking and synchronisation complexity entirely. The inline modes below are
> provided for cases where an embedded player is a hard requirement.

### Player position modes

The `player-position` attribute controls where the native view sits relative
to the WebView (native engine only):

| Mode | Default | View position | Best for |
|------|---------|---------------|----------|
| `'overlay'` | Yes | Above WebView | Simple layouts, or when the player occupies the full width and doesn't scroll under toolbars |
| `'behind'` | No | Below WebView | Layouts with headers, tab bars, or any UI that should visually sit on top of the video |

```
Overlay mode (default)              Behind mode
┌─────────────────────┐            ┌─────────────────────┐
│  rootView           │            │  rootView           │
│  ┌ WebView ────────┐│            │  ┌ NativePlayer ───┐│  ← behind
│  │ web content     ││            │  │ (AVPlayer/Exo)  ││
│  └─────────────────┘│            │  └─────────────────┘│
│  ┌ NativePlayer ───┐│  ← above   │  ┌ WebView ────────┐│  ← above (transparent)
│  │ (AVPlayer/Exo)  ││            │  │ web content     ││
│  └─────────────────┘│            │  │ (transparent bg)││
└─────────────────────┘            └─────────────────────┘
```

**Overlay** is simpler - the native view floats above the WebView with no CSS
changes required. The downside is that it will paint over *everything*, including
headers, tab bars, and the system status bar, since the native view has no
awareness of HTML layout.

**Behind** is the best available approach for a stacked layout that respects your app's headers, tab bars, and other fixed UI. The native player sits behind a transparent WebView and is visible through a transparent "window" in the CSS. Headers, tab bars, and other opaque UI naturally occlude the player because they are rendered by the WebView which sits in front. To prevent the player from bleeding past the edges of those opaque regions, the component applies **native-side clip masking** (see below).

### Behind mode: how clipping works

Because the native view is a rectangle that knows nothing about HTML, the
component computes a **clip rect** on the JS side and sends it with every
`updatePlayerBounds` call. The algorithm walks up the DOM from the player
element and finds every ancestor with clipping overflow (`overflow: hidden`,
`scroll`, or `auto` - including framework containers like `ion-content` and
`ion-tabs`). It intersects all of their bounding rects to produce the visible
content area, then sends `clipTop`, `clipBottom`, `clipLeft`, `clipRight`
(in physical pixels) to the native side.

On the native side:
- **iOS**: a `CAShapeLayer` mask is applied to the player container.
- **Android**: `View.clipBounds` is set on the player container.

The player is physically prevented from rendering outside the visible area.
If the player is inside a carousel with `overflow: hidden`, it clips to the
carousel bounds. If it's in a page with a header and tab bar, it clips between
them.

### Trade-offs and known limitations

All of these are inherent to the native/WebView stacking approach and apply to
any hybrid framework (Capacitor, Cordova, etc.):

| Limitation | Why it happens | Mitigation |
|------------|---------------|------------|
| **Slight scroll lag** | Native view position is updated via JS → bridge → main thread; always at least one frame behind the WebView compositor | Bounds updates are coalesced with `requestAnimationFrame` to minimise overhead |
| **Transparent backgrounds** | In "behind" mode the WebView must be transparent so the player is visible; this is set automatically but may conflict with custom background styles | The component injects CSS for common Ionic structures; if your layout uses unusual opaque backgrounds you may need to add `background: transparent` yourself |
| **Clip rect approximation** | The generic clipping algorithm works for standard layouts (headers, tab bars, scroll containers, carousels) but cannot account for every possible CSS scenario (e.g. `clip-path`, `border-radius` masks, CSS transforms) | Wrap the player in a plain `overflow: hidden` container whose rect matches the visible area, or use overlay / fullscreen for those screens |
| **Touch handling** | In "behind" mode, touches over the video area are received by the WebView (which is in front); native player controls may not respond | Use the web-based play/pause/seek UI, or toggle to overlay/fullscreen for direct native controls |

> **In short:** a fullscreen overlay player is the most reliable option. The
> "behind" mode is the best possible compromise for an inline stacked layout and
> works well for the vast majority of standard app structures, but the inherent
> separation between native views and the WebView means edge cases are possible.

**The developer doesn't need to do anything special** - setting
`player-position="behind"` on the web component activates all of the above
automatically. The component injects CSS to make the content area transparent
so the player is visible through the WebView, and removes it when the player
goes away or switches back to `overlay`. On the JS engine the attribute has no
effect.

### Usage

```html
<!-- Size with CSS - a native player matches automatically. Which cache it
     reads from is the `cache` property, set in JS: el.cache = cache; -->
<media-cache-player
  url="https://cdn.example.com/video.mp4"
  prefetch-strategy="progressive"
  player-position="overlay"
  style="width: 100%; aspect-ratio: 16/9;"
></media-cache-player>
```

### Programmatic control

The element's own methods work on both engines:

```typescript
import type { MediaCachePlayerElement } from 'media-cache-capacitor';

const el = document.querySelector('media-cache-player') as MediaCachePlayerElement;
el.cache = cache;                 // required before the first play()

await el.play();                  // creates the player on first use
await el.pause();
await el.seek(30000);             // ms
await el.setFullscreen(true);
await el.destroy();
```

### Playback events

The element's events carry only its own player's playback, so there is
nothing to filter:

```typescript
el.addEventListener('player-update', (e) => {
  const { currentTime, duration } = e.detail;
  console.log(`${currentTime}s / ${duration}s`);
});
el.addEventListener('player-error', (e) => console.error(e.detail.error));
el.addEventListener('player-cache-progress', (e) => {
  const { cachedBytes, totalSize, ranges } = e.detail;  // stream tier: a buffer bar feed
});
```

### Cache key

The player caches under the **video URL** unless you name a key in the
`stream-options` bundle - on either tier. `el.cacheKey` is whichever of the
two was used, for polling `getTotalSize` or `getBufferedRanges`:

```html
<media-cache-player url="https://cdn.example.com/video.mp4" stream-options='{"cacheKey":"hero-v2"}'></media-cache-player>
```

```typescript
const size = await cache.getTotalSize(el.cacheKey!);
const ranges = await cache.getBufferedRanges(el.cacheKey!);
```

### Fullscreen

Call `el.setFullscreen(true)` to take the player full screen - on the native
engine that moves the native view in front of the WebView. Call it again with
`false` to return to inline.

### A native player you manage yourself

`NativeMediaCache` also exposes the plugin's player calls. The native view
still gets its frame from a `<media-cache-player>` bound with `player-id`;
without one it has no frame and nothing is visible:

```typescript
if (cache instanceof NativeMediaCache) {
  const { playerId, cacheKey } = await cache.createPlayer({
    url: 'https://cdn.example.com/video.mp4',
    playerPosition: 'overlay',       // or 'behind' for a stacked layout (see trade-offs above)
    options: { downloadMode: 'progressive' },
  });
  playerElement.setAttribute('player-position', 'overlay'); // set before player-id
  playerElement.setAttribute('player-id', playerId);
  playerElement.cache = cache;

  await cache.playerPlay({ playerId });
  await cache.playerSeek({ playerId, positionMs: 30000 });
  await cache.destroyPlayer({ playerId });
}
```

### Streaming sessions (advanced)

For a player of your own, `cache.stream()` opens a streaming session. It is
optional on the interface - present on the native engine, and on the JS
engine where the WebView has `MediaSource`:

```typescript
if (cache.stream) {
  const session = await cache.stream('https://cdn.example.com/video.mp4', {
    cacheKey: 'hero-video',
    downloadMode: 'progressive',
    strategy: 'cache-first',
    fetchAheadSeconds: 10,   // sliding window kept buffered AHEAD of the playhead
  });
  const ranges = await session.getBufferedRanges();
  await session.destroy();
}
```

On the native engine the session is a `NativeStreamHandle`, which adds
`requestRange(fromBytes, toBytes)` and `playerIdle()` for driving the fetch
window yourself.

For social-feed warming - register the entry + warm just the head, then forget
the session - use `prefetchStream`. It always creates a first-class cache
entry (so the warmed bytes obey TTL/tags/eviction); a later session or player
for the same key resumes from the cached head:

```typescript
await cache.prefetchStream('https://cdn.example.com/video.mp4', {
  cacheKey: 'feed-item-1',        // optional - defaults to the URL
  prefetchBytes: 1_000_000,       // ~1 MB head (or `prefetchSeconds: 3`)
  strategy: 'stale-while-revalidate',
  tags: ['feed'],
});
```

`prefetchBytes` wins over `prefetchSeconds`.

<!-- docs:/platforms -->

## Chunk-Level Video Eviction

A video can be cached as one thing or as many. Three knobs decide which, and they mean the same thing at cache level and per item:

- **`videoStorageMode`** - how a video's bytes are laid out: `"whole"` (one file) or `"chunk"` (a grid of `chunkSizeBytes` pieces).
- **`videoEvictionMode`** - what unit eviction reclaims from a video: `"whole"` (the video is a single eviction candidate) or `"chunk"` (every piece is its own candidate, so low-value pieces are reclaimed while popular ones - intros, favourite chapters - stay cached).
- **`chunkSizeBytes`** - how big a piece is. Cache-level default **4 MiB**; per item, `0`/unset inherits the cache-level value.

Both modes are **unset by default**, and unset resolves to `whole`: the video is one file and one eviction candidate. That costs nothing - the per-chunk bookkeeping exists only for videos that asked for chunk eviction.

### Resolving the two modes

The modes are not independent: a single whole file has nothing to reclaim piecewise. So a chunk-eviction request settles the storage shape too.

| `videoStorageMode` | `videoEvictionMode` | Resolves to |
|--------------------|---------------------|-------------|
| unset | unset | `whole` storage, `whole` eviction - the default |
| unset | `"chunk"` | storage **promoted** to `"chunk"` - asking for chunk eviction is asking for chunked storage |
| `"whole"` (explicit) | `"chunk"` | **refused**: eviction falls back to `"whole"` and a warning is logged |
| `"chunk"` | unset | chunked storage, whole-video eviction |
| `"chunk"` | `"chunk"` | chunked storage, per-chunk eviction |

Row 2 is the common case, and it is why opting in takes one line: set `videoEvictionMode` and the storage shape follows. Row 3 is the only genuine contradiction in the matrix, so it is the only case that warns instead of quietly adapting - a value you chose is honoured or refused out loud, a value you left unset is adapted in silence.

**Per item wins over cache**, per knob - the same override path as every other option here. Set the defaults on the cache and override them on the individual `stream()` / session / composite call.

**The storage shape is settled at the first write.** Bytes already on disk are never migrated, so `videoStorageMode` and `chunkSizeBytes` are fixed once a video has any bytes; `videoEvictionMode` is the only one of the three that can be changed afterwards.

### How it works

A chunk-evicting video is a **parent entry** (the video itself) plus one **chunk entry** per piece. The configured eviction policy ranks chunks the way it ranks entries, so a sweep drops individual chunks and only reclaims the parent once its last chunk is gone.

- **Progressive video** (MP4, WebM): the pieces are a fixed grid of `chunkSizeBytes` over the file, and evicting one reclaims that piece's disk.
- **HLS / DASH**: segments **are** the pieces, at their natural sizes. Adaptive parents are always chunk-stored - the manifest has already split them into separate objects - so `videoStorageMode` does not apply to them and `chunkSizeBytes` comes from the manifest. `videoEvictionMode` is still yours to choose: `"whole"` drops the whole stream, `"chunk"` reclaims individual segments. Chunk eviction is therefore always available for adaptive video, with no promotion or refusal to reason about.
- **Storage adapters without random-access writes** (IndexedDB, Cache API, in-memory): a chunk-shaped request is served with one blob per written range, so `chunkSizeBytes` is a target rather than an exact grid. Exact on OPFS and on every native filesystem.

Only streamed video participates. Chunk entries are created on the streaming and composite paths, so an entry written by a plain `get()` is never chunk-evictable whatever the configuration says.

### Configuration

<!-- docs:tabs fences -->

```typescript
// Web / JS
const cache = MediaCache.create({
  storage,
  videoEvictionMode: 'chunk',        // storage is promoted to 'chunk' to match
  chunkSizeBytes: 4 * 1024 * 1024,   // the chunk unit (progressive video only)
});
```

```kotlin
// Android - Kotlin
val cache = MediaCache.create(context, CacheConfig(
    videoEvictionMode = VideoShape.CHUNK,   // storage is promoted to CHUNK to match
    chunkSizeBytes = 4L * 1024 * 1024,
))
```

```swift
// iOS - Swift
let cache = MediaCache.create(CacheConfig(
    videoEvictionMode: .chunk,          // storage is promoted to .chunk to match
    chunkSizeBytes: 4 * 1024 * 1024
))
```

```cpp
// C++
MediaCacheConfig cfg;
cfg.videoEvictionMode = VideoShape::Chunk;   // storage is promoted to Chunk to match
cfg.chunkSizeBytes = 4 * 1024 * 1024;
```

```dart
// Flutter
final cache = await MediaCache.create(CacheConfig(
    videoEvictionMode: VideoShape.chunk,   // storage is promoted to chunk to match
    chunkSizeBytes: 4 * 1024 * 1024,
));
```

```typescript
// React Native
const cache = await MediaCache.create({
  name: 'my-cache',
  videoEvictionMode: 'chunk',        // storage is promoted to 'chunk' to match
  chunkSizeBytes: 4 * 1024 * 1024,
});
```

```typescript
// Ionic / Capacitor
const cache = await NativeMediaCache.create({
  name: 'my-cache',
  videoEvictionMode: 'chunk',        // storage is promoted to 'chunk' to match
  chunkSizeBytes: 4 * 1024 * 1024,
});
```

<!-- docs:/tabs -->

### Per-video override

The same three names, with the same values, ride along on the streaming options bundle. A video that wants a shape different from the cache default names it at stream time, when the shape is still undecided:

<!-- docs:tabs fences -->

```typescript
// Web / JS
const handle = cache.stream('https://cdn.example.com/podcast-ep42.mp4', {
  cacheKey: 'podcast-ep42.mp4',
  videoEvictionMode: 'chunk',
  chunkSizeBytes: 8 * 1024 * 1024,   // coarser pieces for one long file
});
```

```kotlin
// Android - Kotlin
cache.prefetchStream(
    "https://cdn.example.com/podcast-ep42.mp4",
    StreamingSessionOptions(
        request = GetOptions(cacheKey = "podcast-ep42.mp4"),
        videoEvictionMode = VideoShape.CHUNK,
        chunkSizeBytes = 8L * 1024 * 1024,
    ),
)
```

```swift
// iOS - Swift
let session = cache.stream(
    cacheKey: "podcast-ep42.mp4",
    url: "https://cdn.example.com/podcast-ep42.mp4",
    options: StreamingSessionOptions(
        videoEvictionMode: .chunk,
        chunkSizeBytes: 8 * 1024 * 1024
    )
)
```

```dart
// Flutter
final session = await cache.createStreamingSession(
  'podcast-ep42.mp4',
  'https://cdn.example.com/podcast-ep42.mp4',
  options: const StreamingSessionOptions(
    videoEvictionMode: VideoShape.chunk,
    chunkSizeBytes: 8 * 1024 * 1024,
  ),
);
```

```typescript
// React Native
const session = await cache.createStreamingSession(
  'podcast-ep42.mp4',
  'https://cdn.example.com/podcast-ep42.mp4',
  { videoEvictionMode: 'chunk', chunkSizeBytes: 8 * 1024 * 1024 },
);
```

```typescript
// Ionic / Capacitor - the same options on stream() or prefetchStream(),
// or in stream-options on <media-cache-player>
const session = await cache.stream?.('https://cdn.example.com/podcast-ep42.mp4', {
  cacheKey: 'podcast-ep42.mp4',
  videoEvictionMode: 'chunk',
  chunkSizeBytes: 8 * 1024 * 1024,
});
```

<!-- docs:/tabs -->

### Changing the eviction mode of an existing video

`setVideoEvictionMode(cacheKey, mode)` retargets a video already in the cache. It **returns a boolean**: `false` when the entry cannot honour the change - the cache does not hold the key, or the video is stored whole and so has no pieces to reclaim. If you need chunk eviction, decide the shape at stream time; there is no way to re-lay-out bytes that are already on disk.

```typescript
// JS
const ok = await cache.setVideoEvictionMode('podcast-ep42.mp4', 'chunk');
```

```kotlin
// Android
val ok = cache.setVideoEvictionMode("podcast-ep42.mp4", VideoShape.CHUNK)
```

```swift
// iOS
let ok = cache.setVideoEvictionMode("podcast-ep42.mp4", mode: .chunk)
```

### Hierarchical listing

The public listing APIs present a clean video-level view by default. Chunk entries are hidden from `listAll()` / `stats()` and can be inspected via `listChunks()`.

```
listAll()  ->  3 videos, 2 images (chunks hidden)
├── podcast-ep42.mp4    [320 MB / 500 MB, 8/10 chunks cached]
│   listChunks("podcast-ep42.mp4")  ->
│   ├── chunk:0   4MB  accessCount: 47  lastAccessed: 2m ago
│   ├── chunk:1   4MB  accessCount: 31  lastAccessed: 5m ago
│   ├── chunk:2   4MB  accessCount: 2   lastAccessed: 3d ago
│   ├── chunk:7   --   (evicted)
│   └── chunk:9   4MB  accessCount: 5   lastAccessed: 1d ago
├── tutorial.mp4        [100 MB, complete, 10/10 chunks]
└── avatar.jpg          [45 KB, non-chunked]
```

```typescript
// JS - list top-level entries
const entries = await cache.listAll();      // videos + images, no chunks

// Drill into a video's chunks
const chunks = await cache.listChunks('podcast-ep42.mp4');
for (const chunk of chunks) {
  console.log(`  chunk:${chunk.chunkIndex}  ${chunk.size} bytes  accessed ${chunk.accessCount} times`);
}
```

```kotlin
// Android
val entries = cache.listAll()              // top-level only
val chunks = cache.listChunks("podcast-ep42.mp4")
```

```swift
// iOS
let entries = cache.entries                // top-level only
let chunks = cache.listChunks("podcast-ep42.mp4")
```

### Real filenames

Cached files use their actual filename and extension instead of a generic `data.bin`. This makes the cache directory human-inspectable and allows video players to serve files directly by path.

```
cache/data/a1b2c3d4e5f6/episode42.mp4      # progressive video
cache/data/f6e5d4c3b2a1/segment_003.ts      # HLS segment
cache/data/1a2b3c4d5e6f/chunk_004.m4s       # DASH segment
```

### Pinned parent protects chunks

If a parent video entry is pinned, all its chunks are automatically protected from eviction. Individual chunks cannot be pinned independently.

### Behaviour summary

| Behaviour | `videoEvictionMode: "whole"` | `videoEvictionMode: "chunk"` |
|-----------|-----------|------------|
| Eviction unit | Whole video + all chunks | Individual chunks |
| `listAll()` shows | Parent entry (aggregated stats) | Parent entry (aggregated stats) |
| `listChunks()` | Chunk details | Chunk details |
| `stats().entryCount` | Counts parent as 1 entry | Counts parent as 1 entry |
| Pinned parent | Protects whole video | Protects all chunks |
| TTL on parent | Expires parent + all chunks | Expires parent + all chunks |
| No chunks remaining | Parent auto-removed | Parent auto-removed |

---

## Custom Cache Keys & Signed URLs for Streamed Video

`cache.stream()` lets a streamed video's **cache key** be fully decoupled from its
**URL** - essential when the URL is volatile, e.g. a signed S3/CloudFront URL whose
signature (and possibly the whole URL) changes every request. You stream by a stable
key; the library resolves the real fetch URL via a `resolveSignedUrl` callback,
**resolves it once per key, caches it, and re-resolves only on expiry or `403`** -
never once per byte range.

This works on both playback paths, but the mechanics differ, so they're covered
separately below.

### Custom cache keys

```typescript
// Regular video with a custom key (URL known, but you want your own key):
const h1 = cache.stream("https://cdn.example.com/v.mp4", { cacheKey: "video:abc" });

// URL-less signed video - just a key + resolver (mirrors cache.get() overload 2):
const h2 = cache.stream({
  cacheKey: "video:abc",
  resolveSignedUrl: async (cacheKey) => {
    const { url, expiresAt } = await api.getSignedUrl(cacheKey); // your backend
    return { url, expiresAt };
  },
});

video.src = h2.src; // library-synthesized - the signed URL never appears in the DOM
```

`handle.src` is always generated by the library and stays **constant** as the
signature rotates:

- **MSE path** → a `MediaSource` object URL (no network URL in the DOM at all).
- **SW path** → a stable, same-origin URL carrying the key in a `__mck` tag - a real
  base when a `url` was given (`…/v.mp4?__mck=video%3Aabc`), or a synthetic
  `/__mc-stream?__mck=video%3Aabc` when URL-less. The SW routes by `__mck`, so the
  cache key works regardless of what the URL looks like.

Resolver precedence mirrors `cache.get()`: a per-call `resolveSignedUrl` overrides a
cache-level one set on `MediaCache.create({ resolveSignedUrl })`. Define it once on the
cache for the common case; override per item only when needed.

<!-- docs:platforms web -->

### Without a Service Worker (MSE path)

Everything runs on the main thread. `cache.stream()`'s probe, head-warm, and the MSE
feed all call the resolver, reuse the cached signed URL, and re-resolve on
expiry/`403`. No SW-side configuration exists or is needed.

```typescript
const cache = MediaCache.create({
  name: "mc",
  storage,
  // One resolver for every signed item (get() and stream() alike):
  resolveSignedUrl: async (cacheKey) => {
    const { url, expiresAt } = await api.getSignedUrl(cacheKey);
    return { url, expiresAt };
  },
});

const handle = cache.stream({ cacheKey: "video:abc", mimeType: "video/mp4" });
video.src = handle.src; // MediaSource object URL
```

### With a Service Worker (serve-and-fill)

The SW fetches missing ranges in its **own context**, where the page's resolver
function isn't reachable (functions can't cross the page↔SW boundary) and the
synthetic `/__mc-stream` src isn't fetchable. So:

- The page resolves first (probe/warm) and **persists** the resolved `url` +
  `expiresAt` + resolver *scope* into the shared `RangeStore` manifest.
- On a serve-and-fill miss the SW **reuses that persisted URL** for every range while
  it's valid - zero resolver calls.
- Only when the persisted URL is missing/expired or returns `401`/`403` does the SW
  **refresh**, walking a tiered resolver chain (most-specific → generic):

  1. **SW per-key static map** - `resolveSignedUrlByCacheKey[cacheKey]`. Explicit, SW-side,
     works with no live client. For statically-known keys whose refresh *logic*
     differs.
  2. **Per-item page resolver, via client round-trip** - for an `item`-scoped key
     (one that used a per-call `resolveSignedUrl`), the SW `postMessage`s the owning
     page to re-run *that item's* resolver. Out-ranks cache-level so an item key never
     gets the wrong URL.
  3. **Cache-level**, two ways:
     - **3a. SW-side `resolveSignedUrl(cacheKey)`** (preferred) - redefined in the SW
       script; receives the key so it covers **dynamic keys** and refreshes with **no
       client**.
     - **3b. Page cache-level, via client round-trip** - if no SW-side resolver is
       configured, the SW `postMessage`s the page to run its
       `MediaCacheConfig.resolveSignedUrl`. Lets you define the resolver **once on the
       page** at the cost of needing a live client.

  If none can refresh, the SW falls through to the network.

**SW entry file** - declare the resolvers you want to handle SW-side:

```typescript
import { createMediaCacheSWHandler } from "media-cache/sw";
import { OPFSStorageAdapter } from "media-cache/web";

createMediaCacheSWHandler({
  cacheName: "mc",
  rangeStorage: {
    adapter: () => new OPFSStorageAdapter({ directoryName: "mc-video" }),
    urlPatterns: [/\/__mc-stream/, /\.mp4$/], // match synthetic + real srcs

    // Tier 3a - cache-level, dynamic keys. Same SignedUrlResolver shape as the page;
    // point it at the same backend. Covers the common case with no live client.
    resolveSignedUrl: async (cacheKey) => {
      const { url, expiresAt } = await api.getSignedUrl(cacheKey);
      return { url, expiresAt };
    },

    // Tier 1 - per-key static overrides (OPTIONAL, static keys only).
    resolveSignedUrlByCacheKey: {
      "video:special": async (cacheKey) => signFromOtherBackend(cacheKey),
    },

    // Tiers 2 / 3b - OPT-IN: let the SW ask the page to resolve via postMessage
    // instead of redefining resolvers here. Needs a live controlling client.
    clientResolveFallback: true,
  },
});
```

**Page** - only needed if you use `clientResolveFallback` (tiers 2 / 3b):

```typescript
import { registerMediaCacheSW, connectSignedUrlBridge } from "media-cache/sw-register";

await registerMediaCacheSW("/media-cache-sw.js");
connectSignedUrlBridge(cache); // answers the SW's postMessage refresh requests
```

<!-- docs:/platforms -->

### Resolver tiers & trade-offs

The full tier comparison table and trade-off analysis (SW-side vs client
round-trip resolvers, dynamic-key behavior, and why this machinery only
applies to `cache.stream()` assets) lives with the base concept:
[Signed URLs in the Service Worker](#signed-urls-in-the-service-worker-web).

---

## Third-Party Image Library Integration

MediaCache can sit underneath popular image-loading libraries as the shared disk + network layer, while those libraries continue to handle memory caching, image processing, and UI integration. This gives you a single, unified disk cache for images *and* video - with TTL, eviction policies, offline support, and pinning - without losing the UX features of dedicated image libraries.

```
┌─────────────────────────────────────────┐
│  UI Layer                               │
│  Kingfisher / Glide / Coil / SDWebImage │
│  memory cache, decoding, transitions    │
├─────────────────────────────────────────┤
│  Disk + Network Layer                   │
│  MediaCache                             │
│  TTL, eviction, offline, streaming      │
└─────────────────────────────────────────┘
```

For that split to hold you **must disable the image library's own disk cache** -
otherwise each image is stored twice, once by MediaCache and again re-encoded by
the library. Every example below does this (`DiskCacheStrategy.NONE`,
`diskCachePolicy(CachePolicy.DISABLED)`, `.cacheMemoryOnly`); the per-library
one-liners are collected in [Avoid double-caching: disable other
caches](#avoid-double-caching-disable-other-caches).

<!-- docs:platforms ios -->

### Kingfisher (iOS): zero-copy mmap + SWR

[Kingfisher](https://github.com/onevcat/Kingfisher) exposes an `ImageDataProvider` protocol for custom data sources. Implement it once to route all image fetches through MediaCache with zero-copy mmap reads:

```swift
import Kingfisher
import MediaCacheKit

struct MediaCacheImageProvider: ImageDataProvider {

    let url: String
    let cache: MediaCache
    let strategy: CacheStrategy

    var cacheKey: String { url }

    init(url: String, cache: MediaCache, strategy: CacheStrategy = .cacheFirst) {
        self.url = url
        self.cache = cache
        self.strategy = strategy
    }

    func data(handler: @escaping @Sendable (Result<Data, Error>) -> Void) {
        DispatchQueue.global(qos: .userInitiated).async {
            guard let result = cache.get(url, strategy: strategy),
                  let data = cache.mappedData(forCacheKey: result.cacheKey) else {
                handler(.failure(MediaCacheError.notFound))
                return
            }
            handler(.success(data))
        }
    }
}
```

`mappedData(forCacheKey:)` returns `NSData` backed by mmap - Core Graphics decodes directly from the kernel page cache, no heap allocation for the raw bytes.

Disable Kingfisher's disk cache at startup so MediaCache is the sole disk layer:

```swift
ImageCache.default.diskStorage.config.sizeLimit = 0
```

**One-shot usage** - Kingfisher handles memory cache, processors, placeholders, and transitions. MediaCache handles disk, network, TTL, and eviction:

```swift
// UIKit
let provider = MediaCacheImageProvider(url: imageURL, cache: cache)
imageView.kf.setImage(with: provider, options: [.cacheMemoryOnly])

// SwiftUI
KFImage(source: .provider(MediaCacheImageProvider(url: imageURL, cache: cache)))
    .cacheMemoryOnly()
    .fade(duration: 0.2)
```

**Reactive SWR** - the stale image appears immediately via Kingfisher, then `getStream()` emits a fresh result when background revalidation completes. Each emission reads via mmap and feeds the data back to Kingfisher for its transitions and memory cache:

```swift
Task {
    for try await result in cache.getStream(url, strategy: .staleWhileRevalidate) {
        guard let data = cache.mappedData(forCacheKey: result.cacheKey) else { continue }
        let provider = MediaCacheImageProvider(url: url, cache: cache)
        imageView.kf.setImage(with: provider, options: [
            .cacheMemoryOnly,
            .transition(.fade(0.2)),
        ])
    }
}
```

The stream emits once immediately (stale) and once more if revalidation produces new data. Each time, Kingfisher's `setImage` replaces the displayed image with a crossfade. If you don't need Kingfisher's transitions, you can skip it entirely:

```swift
Task {
    for try await result in cache.getStream(url, strategy: .staleWhileRevalidate) {
        let image = cache.decodeImage(from: result)  // mmap → UIImage
        await MainActor.run { imageView.image = image }
    }
}
```

<!-- docs:/platforms -->

<!-- docs:platforms android -->

### Glide (Android): file-based + SWR

[Glide](https://github.com/bumptech/glide) supports custom `ModelLoader` + `DataFetcher` components. This fetcher resolves URLs through MediaCache and returns a file-backed `InputStream`:

```kotlin
class MediaCacheFetcher(
    private val cache: MediaCache,
    private val url: String,
) : DataFetcher<InputStream> {

    private var stream: InputStream? = null

    override fun loadData(priority: Priority, callback: DataFetcher.DataCallback<in InputStream>) {
        try {
            val result = cache.get(url, strategy = CacheStrategy.StaleWhileRevalidate)
            stream = File(result.src).inputStream()
            callback.onDataReady(stream)
        } catch (e: Exception) {
            callback.onLoadFailed(e)
        }
    }

    override fun getDataClass() = InputStream::class.java
    override fun getDataSource() = DataSource.LOCAL
    override fun cleanup() { stream?.close() }
    override fun cancel() {}
}

class MediaCacheModelLoader(
    private val cache: MediaCache,
) : ModelLoader<GlideUrl, InputStream> {

    override fun buildLoadData(
        model: GlideUrl, width: Int, height: Int, options: Options
    ): ModelLoader.LoadData<InputStream> {
        return ModelLoader.LoadData(
            ObjectKey(model.toStringUrl()),
            MediaCacheFetcher(cache, model.toStringUrl())
        )
    }

    override fun handles(model: GlideUrl) = true

    class Factory(private val cache: MediaCache) : ModelLoaderFactory<GlideUrl, InputStream> {
        override fun build(multiFactory: MultiModelLoaderFactory) =
            MediaCacheModelLoader(cache)
        override fun teardown() {}
    }
}
```

Register it and disable Glide's disk cache:

```kotlin
@GlideModule
class MyGlideModule : AppGlideModule() {
    override fun registerComponents(context: Context, glide: Glide, registry: Registry) {
        registry.prepend(GlideUrl::class.java, InputStream::class.java,
            MediaCacheModelLoader.Factory(myMediaCache))
    }
}

Glide.with(context)
    .load(url)
    .diskCacheStrategy(DiskCacheStrategy.NONE)
    .into(imageView)
```

**Reactive SWR** - stale image appears instantly, fresh version replaces it after revalidation:

```kotlin
lifecycleScope.launch {
    cache.getFlow(url, strategy = CacheStrategy.StaleWhileRevalidate).collect { result ->
        Glide.with(this@Activity)
            .load(File(result.src))
            .diskCacheStrategy(DiskCacheStrategy.NONE)
            .transition(DrawableTransitionOptions.withCrossFade())
            .into(imageView)
    }
}
```

### Coil (Android): file-based + SWR

[Coil](https://github.com/coil-kt/coil) uses a `Fetcher` interface with Okio sources. The fetcher returns a file-backed Okio source:

```kotlin
class MediaCacheCoilFetcher(
    private val cache: MediaCache,
    private val url: String,
) : Fetcher {

    override suspend fun fetch(): FetchResult {
        val result = cache.get(url, strategy = CacheStrategy.StaleWhileRevalidate)
        return SourceFetchResult(
            source = ImageSource(File(result.src).source().buffer(), context.cacheDir.toOkioPath()),
            mimeType = null,
            dataSource = coil.decode.DataSource.DISK,
        )
    }

    class Factory(private val cache: MediaCache) : Fetcher.Factory<Uri> {
        override fun create(data: Uri, options: Options, imageLoader: ImageLoader): Fetcher? {
            if (data.scheme == "https" || data.scheme == "http") {
                return MediaCacheCoilFetcher(cache, data.toString())
            }
            return null
        }
    }
}
```

```kotlin
val imageLoader = ImageLoader.Builder(context)
    .components { add(MediaCacheCoilFetcher.Factory(myMediaCache)) }
    .diskCachePolicy(CachePolicy.DISABLED)
    .build()
```

**Reactive SWR** with Compose:

```kotlin
@Composable
fun SWRImage(url: String, cache: MediaCache, imageLoader: ImageLoader) {
    val result by cache.getFlow(url, strategy = CacheStrategy.StaleWhileRevalidate)
        .collectAsState(initial = null)
    result?.let {
        AsyncImage(
            model = File(it.src),
            contentDescription = null,
            imageLoader = imageLoader,
        )
    }
}
```

<!-- docs:/platforms -->

<!-- docs:platforms ios -->

### SDWebImage (iOS)

[SDWebImage](https://github.com/SDWebImage/SDWebImage) supports a custom `SDImageLoader` protocol - the same pattern applies. Implement `requestImage(with:options:context:progress:completed:)` to fetch through MediaCache using `mappedData(forCacheKey:)` for zero-copy reads, then disable `SDImageCache` disk storage.

<!-- docs:/platforms -->

### What you get

| Responsibility | Image library | MediaCache |
|---|---|---|
| Memory cache | Yes | No |
| Image decoding / processing | Yes | No |
| UI integration (placeholders, transitions) | Yes | No |
| Disk cache | **Disabled** | Yes |
| TTL / expiry | No | Yes |
| Eviction (LRU/LFU/Decay) | No | Yes |
| Offline support | No | Yes |
| Pinned entries | No | Yes |
| Shared cache with video | No | Yes |
| Network layer (retry, auth, signed URLs) | Bypassed | Yes |
| SWR reactive refresh | No | Yes |

### How data flows

```
Request → MediaCache (SWR: serve stale, revalidate in background)
        → cached file on disk
        → Image library (decode, memory cache, display)
        → [SWR revalidation completes] → re-read file → library re-displays
```

### Platform-specific I/O notes

**iOS - true zero-copy via mmap.** `mappedData(forCacheKey:)` returns `Data` backed by mmap. When you pass this to `UIImage(data:)`, or through a Kingfisher `ImageDataProvider`, Core Graphics decodes directly from the kernel page cache - no `malloc`, no `memcpy`. This is the recommended path for all iOS integrations.

**Android - file-based streaming.** Android's `BitmapFactory` crosses a JNI boundary and reads through `InputStream` or `byte[]`, both of which require copying data from native memory into the Java heap. Glide and Coil also expect `InputStream` or Okio `Source`. Because of this, MediaCache's mmap (`mapFile(cacheKey)`) doesn't help for standard image decoding - `BitmapFactory.decodeFile()` and `FileInputStream` already read natively in chunks through Skia, with the OS paging data from the file cache on demand. The `mapFile()` API is still useful on Android for custom JNI decoders or direct `ByteBuffer` consumers that can read from native memory without copying.

Cancellation support is available through `MediaCache.cancel(cacheKey:)` on both platforms. If your image library supports cooperative cancellation (Kingfisher's `DownloadTask`, Glide's `DataFetcher.cancel()`), wire it through for faster cleanup on rapid scrolling.

---

## Offline Mobile Apps

<!-- docs:platforms hybrid native -->

On native mobile (iOS, Android, React Native, Flutter, Ionic), there's no Service Worker complexity. The cache **is** the offline layer, and the **caching strategies do the work**: pick the right strategy and `cache.get()` serves from disk when the network is unavailable, then returns fresh data from the network once connectivity is back. There is no separate "offline mode" and no mode switching - the app calls `cache.get()` and gets data regardless of connectivity, and anything it has fetched before is available offline automatically.

### How the strategies behave

| Strategy | Online | Offline |
|---|---|---|
| `cache-first` | Cached and fresh → served from cache, **zero network activity**. Missing or expired → fetched and cached | Cached and fresh → served from cache. Expired → the refetch fails, then the expired bytes are served as a last resort (see stale-if-error below). Missing → error |
| `stale-while-revalidate` | Fresh → served from cache. Stale → served from cache instantly while revalidating in the background | Served from cache; the background revalidation fails silently - data is still served. Past the server's SWR window → blocking refetch fails, expired bytes served as a last resort |
| `network-first` | Fetches fresh data, updates cache | Falls back to cached data on network error; expired entries only within the stale-if-error window |
| `cache-only` | Served from cache; miss → error, network never touched | Identical - this strategy never touches the network |
| any (uncached URL) | Fetches and caches | Error (nothing cached to fall back on) |

**Stale-if-error** (RFC 5861): expired cached bytes may be served as a *last
resort* after a **failed** network attempt - never as a first choice while the
network is reachable. It is on by default with an unlimited window and is
configurable via `staleIfError` at the cache level or per request: `true` /
omitted = unlimited, `false` / `0` = never serve expired content, a number =
only within N seconds past the entry's expiry. `cache-only` is exempt: it
never attempts the network, so it never serves expired entries.

```typescript
const cache = MediaCache.create({
  staleIfError: 3600,  // serve expired fallbacks up to 1h past expiry
});
await cache.get(url, { staleIfError: false });  // strict for this request
```

**Errors follow one contract everywhere** ("response or throw"): when a
strategy cannot produce a response - a failed download with
nothing servable cached, or a `cache-only` miss - the JS core rejects
(`CacheOnlyMissError` for cache-only misses), Kotlin `handle.await()` /
`getBlocking()` throw `MediaCacheException` (`code == "CACHE_ONLY_MISS"` /
`"GET_FAILED"`), Swift `handle.value` throws `MediaCacheError.cacheOnlyMiss` /
`.getFailed`, and the RN / Flutter / Capacitor awaitables reject with the
native error. Handles mirror the same failure into their observable state
(`status: 'error'`, `error` set) for consumers that prefer observing over
try/catch.

For offline-heavy apps, `network-first` and `stale-while-revalidate` are the
strategies that degrade gracefully in every state: fresh data whenever the
network is reachable, cached data when it isn't. `cache-first` is the right
fit for content that doesn't churn (media, versioned assets); entries without
a TTL never expire, so the stale-if-error window only matters for TTL'd
content.

Pin critical content with `cache.pin()` to protect it from eviction.

Prefetching is the optional second half - warm content the user hasn't opened yet (see [Background Prefetch](#background-prefetch) below) so the first offline session already has it. But it's an optimisation, not a requirement: the strategies above handle offline for everything the app has already touched.

<!-- docs:platforms react-native -->

### React Native

```typescript
import { MediaCache, NativeMediaCache } from "media-cache-react-native";

const cache = await MediaCache.create({
  ios:     () => NativeMediaCache.create({ name: "mediacache", maxSizeBytes: 500 * 1024 * 1024 }),
  android: () => NativeMediaCache.create({ name: "mediacache", maxSizeBytes: 500 * 1024 * 1024 }),
});

// Prefetch critical content on first launch or app startup
async function bootstrapOfflineContent() {
  await cache.prefetch([
    "https://cdn.example.com/hero.jpg",
    "https://cdn.example.com/intro-video.mp4",
    "https://api.example.com/config",
    "https://api.example.com/categories",
  ]);
}

// At runtime - same API, works offline transparently
const result = await cache.get("https://api.example.com/categories", {
  strategy: "cache-first",
});
// Returns cached data when offline, fresh data when online
```

<!-- docs:/platforms -->

<!-- docs:platforms ios -->

### iOS (Swift)

```swift
import MediaCacheKit

let cache = MediaCache.create(CacheConfig(maxSizeBytes: 500_000_000))

// Prefetch on app launch (background queue)
func bootstrapOfflineContent() async throws {
    try cache.prefetch([
        "https://cdn.example.com/hero.jpg",
        "https://api.example.com/config",
        "https://api.example.com/categories",
    ])
}

// At runtime - returns cached data when offline
let categories = try cache.get("https://api.example.com/categories",
                                strategy: .cacheFirst)

// Video: prefetch the full file for offline playback
let item = cache.playerItem(for: videoURL, downloadMode: .full)
```

<!-- docs:/platforms -->

<!-- docs:platforms android -->

### Android (Kotlin)

```kotlin
import dev.mediacache.*

val cache = MediaCache.create(context)

// Prefetch on app launch
suspend fun bootstrapOfflineContent() {
    cache.prefetch(listOf(
        "https://cdn.example.com/hero.jpg",
        "https://api.example.com/config",
        "https://api.example.com/categories",
    ))
}

// At runtime - same API, offline-transparent
val categories = cache.get("https://api.example.com/categories",
    strategy = CacheStrategy.CacheFirst)

// Video: prefetch full file for offline playback
val factory = cache.dataSourceFactory(VideoDownloadMode.FULL)
```

<!-- docs:/platforms -->

### Background Prefetch

For the best offline experience, prefetch content before the user needs it:

- **On first launch**: Download essential API data, hero images, and intro videos
- **On Wi-Fi**: Opportunistically cache frequently accessed content
- **On user action**: When a user saves an article/playlist for offline, prefetch all associated media
- **Periodic**: Use platform background tasks (iOS BGAppRefreshTask, Android WorkManager) to keep cached data fresh

```typescript
// React Native: prefetch when on Wi-Fi
import NetInfo from "@react-native-community/netinfo";

const state = await NetInfo.fetch();
if (state.type === "wifi") {
  await bootstrapOfflineContent();
}
```

<!-- docs:/platforms -->

---

## Electron Integration

<!-- docs:platforms electron -->

media-cache works in Electron with no code changes - the JS core is pure
JavaScript with pluggable storage and networking, so it runs in either
process. Electron's two process types have different capabilities:

| | Renderer process | Main process |
|---|---|---|
| Runtime | Chromium (full browser) | Node.js |
| DOM / Web APIs | Yes | No |
| `fetch` | Yes (native) | Yes (Node 18+) |
| IndexedDB / Cache API / OPFS | Yes | No |
| Service Worker | Yes | No |
| `node:fs` | No (unless `nodeIntegration`) | Yes |
| MSE / `<video>` | Yes | No |

### Renderer process: just the web path

The renderer is a full Chromium browser, so the entire web feature set works
unchanged: web storage adapters, the Service Worker, MSE streaming, framework
hooks, blob-URL handles - everything in this README's web sections applies
as-is (see the [web quick start](#quick-start)). Use this when the cache only
needs to live while a window is open, or for maximum parity with a web
deployment.

### Main process: persistent Node cache

For disk-backed caching that survives window reloads and serves multiple
`BrowserWindow`s, run a cache in the main process on the filesystem adapter:

```typescript
// main.ts
import { app } from "electron";
import { MediaCache } from "media-cache";
import { FilesystemStorageAdapter } from "media-cache/node";
import { join } from "node:path";

const cache = MediaCache.create({
  storage: new FilesystemStorageAdapter({
    directory: join(app.getPath("userData"), "media-cache"),
  }),
  maxSizeBytes: 1024 * 1024 * 1024,
  strategy: "cache-first",
  serviceWorkerControlled: false,   // no SW in the main process
});
```

Expose it to renderers over IPC via a preload bridge:

```typescript
// main.ts
import { ipcMain } from "electron";

ipcMain.handle("cache:get", async (_e, url: string, options?) => {
  const result = await cache.get(url, options);
  return {
    cacheKey: result.metadata.cacheKey,
    fromCache: result.fromCache,
    sizeBytes: result.metadata.sizeBytes,
    contentType: result.metadata.contentType,
  };
});
ipcMain.handle("cache:stats", () => cache.stats());
ipcMain.handle("cache:invalidate", (_e, cacheKey: string) => cache.invalidate(cacheKey));
```

```typescript
// preload.ts
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("mediaCache", {
  get: (url: string, options?: unknown) => ipcRenderer.invoke("cache:get", url, options),
  stats: () => ipcRenderer.invoke("cache:stats"),
  invalidate: (cacheKey: string) => ipcRenderer.invoke("cache:invalidate", cacheKey),
});
```

Use this for background download managers and persistent caches that outlive
individual windows.

### Hybrid: two caches, two jobs

Complex apps run **one cache per process**: the main process prefetches and
persists to disk (headless, survives restarts); the renderer keeps its own
web-storage cache for UI concerns (handles, hooks, SW serving, MSE playback).
They communicate over the IPC bridge above - the main process can hand a
renderer raw bytes or a `file://` path to a cached file (`file://` access
needs appropriate `webSecurity` / CSP configuration; a `protocol.handle`
custom protocol is the safer alternative).

| Concern | Main process | Renderer process |
|---|---|---|
| Storage | `FilesystemStorageAdapter` (disk) | IndexedDB / Cache API / OPFS |
| Persistence | Survives restarts | Cleared with browser data |
| Networking | Background prefetch | On-demand, user-triggered |
| Video | Pre-cache bytes | MSE streaming, `<video>` playback |
| UI integration | None (headless) | Hooks, `Handle`, SW |

### Feature support by process

Everything platform-neutral works in both processes: all five strategies,
eviction policies, sweeps, retry, events, metrics, ETag revalidation, pinning,
video prefetch (fetch + store), and chunk-level eviction. Process-bound
features follow the runtime: web storage adapters, the Service Worker, MSE
playback, and framework hooks are renderer-only; `FilesystemStorageAdapter`
is main-process (Node) only.

One caveat in the main process: `.src` is a `file://` URI when you use
`FilesystemStorageAdapter`, and an empty string with memory storage, which has
no path to point at - read those bytes via the body methods instead. (Node
*does* have `URL.createObjectURL`, but a blob URL there copies the whole asset
into the heap and pins it until `release()`, so the cache never mints one off
the web.) And playback always happens in the renderer: bridge pre-cached video
over IPC, a shared `file://` path, or a `protocol.handle` stream handler.

**Minimum versions:** Electron 25+ / Node 18+ (native `fetch`); on older
runtimes pass a custom [`request` fetcher](#networking--http-adapters).

<!-- docs:/platforms -->

---

## Cache Plugins

Plugins let you hook into the cache lifecycle - the moments just before the cache resolves a key, reads a cached file, writes a new entry, evicts something, or when a handler errors. Common uses: **size limits and integrity checks**, **request signing**, **custom key rewriting**, **eviction vetoes**, and **audit logging** - plus, in JS, **byte transforms** such as compression.

Plugins are intentionally split across two tiers:

| Tier | Where hooks run | Data passed through hooks | Use for |
|------|----------------|---------------------------|---------|
| **JS plugins** | JavaScript (web, RN web layer) | `ArrayBuffer` / string | Per-request transforms in browser/web runtimes, or auditing in JS code |
| **Native C++ plugins** | C++ core (iOS/Android/desktop) | File path (read-only, zero-copy) | Checks on native - size limits, checksums, signatures - that accept or reject |

The two tiers differ in one way that matters. JS byte hooks take and return an `ArrayBuffer`, so they can transform. C++ byte hooks are handed a file path and **observe or reject - they must not modify the file**: it is the very file the caller receives, and on a hit it is often the stored entry itself, so rewriting it in place would hand the caller the rewritten bytes and leave them at rest. For at-rest encryption on native, write a [storage adapter](#writing-a-custom-c-adapter) instead - it sees every byte written and read.

> **The data-bridge rule.** When running on a hybrid framework (React Native, Capacitor, Flutter), **only the plugin's string type name and scalar config cross the native bridge**, and they do so exactly once, at cache-creation time. Cache bytes **never** cross the bridge for plugin invocations. If you want to check or hash every cache entry on mobile, you must write your plugin in C++ and register it in your app's native code - exactly like the [Custom C++ Eviction Policies](#custom-c-eviction-policies-ios--android) flow.

### The 6 Hooks

| Hook | When it fires | Can mutate / veto? |
|------|--------------|--------------------|
| `requestWillStart` | Before any `cache.get()` work begins | Mutate headers / options |
| `cacheKeyWillResolve` | After the cache key is derived but before lookup | Rewrite the key |
| `cacheWillRead` | After a cached body is found, before returning it | JS: transform the bytes (decompress). C++: inspect the body; throwing fails this `get()` and leaves the entry cached |
| `cacheWillWrite` | After a download completes, before the entry is stored | JS: transform the bytes (compress). C++: inspect the body; throwing rejects the download - it is discarded, not cached |
| `cacheWillEvict` | Before the eviction manager removes an entry | Veto to keep the entry |
| `handlerDidError` | After any hook throws or a get fails - natively that includes offline, an HTTP error and a cache-only miss, never a cancellation | Recover. JS returns a replacement value; native answers with another stored entry, and the result is marked `fromFallback` |

All hooks are **synchronous and blocking** - the cache operation waits for them to complete. For passive observation (analytics, metrics, logging of hits/misses) use the [event system](#event-system) instead; events are async and fire-and-forget.

<!-- docs:platforms js -->

### JS Plugins (web / JS core)

```typescript
import { createCache, type MediaCachePlugin } from "media-cache";

const sizeGuard: MediaCachePlugin = {
  type: "size-guard",
  cacheWillWrite: (ctx, data) => {
    // Throwing rejects the download: the get fails and nothing is cached.
    if (data.byteLength > 5_000_000) throw new Error(`${ctx.url} is over 5 MB`);
    return data;
  },
  handlerDidError: (ctx, error) => {
    console.warn("cache error:", error, ctx.url, ctx.cacheKey);
    return null; // don't recover
  },
};

const cache = await createCache({ name: "my-cache", plugins: [sizeGuard] });
```

<!-- docs:/platforms -->

<!-- docs:platforms cpp -->

### Native C++ Plugins

Native plugins live in your app's native code - no data ever leaves C++. They are C++ classes, or C vtables for languages without C++ interop (see [Writing a plugin in C](#writing-a-plugin-in-c)). The byte hooks observe or reject; they never modify the stored body. Each is handed the body's file path, plus `ctx.sizeBytes` and `ctx.readRange(from, to)`, which read the body through the storage adapter. The path is empty when the adapter keeps no files (SQLite, an encrypting store), so a plugin meant for any backend should use those two rather than open the path. To encrypt or compress what's stored natively, write a [storage adapter](#writing-a-custom-c-adapter) instead.

#### Step 1: Write the C++ plugin

```cpp
#include <mediacache/cache_plugin.h>
#include <stdexcept>

class SizeGuardPlugin : public mediacache::CachePlugin {
 public:
  explicit SizeGuardPlugin(int64_t maxBytes) : maxBytes_(maxBytes) {}

  std::string name() const override { return "size-guard"; }

  // Throwing rejects the download: it is discarded rather than cached, and
  // the get() fails.
  void cacheWillWrite(const mediacache::PluginContext& ctx,
                      const std::string& /*filePath*/) override {
    if (ctx.sizeBytes > maxBytes_)
      throw std::runtime_error("size-guard: " + ctx.url + " is over maxBytes");
  }

 private:
  int64_t maxBytes_;
};

// Register the factory at library-load time. The `type` string is the
// name that the host language / hybrid framework passes in `plugins`.
__attribute__((constructor))
static void registerPlugins() {
  mediacache::registerCachePluginFactory(
    "size-guard",
    [](const mediacache::ScalarConfig& cfg) {
      return std::make_shared<SizeGuardPlugin>(
          mediacache::configInt(cfg, "maxBytes", 1024 * 1024));
    });
}
```

Drop the `.cpp` file into your app's native target (CMake on Android, SPM/Xcode on iOS). The `__attribute__((constructor))` ensures the factory is registered before any cache is constructed.

#### Step 2: Reference it from the host language

**Swift (iOS / MediaCacheKit)**

```swift
import MediaCacheKit

let cache = MediaCache.create(CacheConfig(
    plugins: [
        NativeCustomCachePlugin(type: "size-guard", config: ["maxBytes": 5_000_000])
    ]
))
```

**Kotlin (Android / media-cache-android)**

```kotlin
import dev.mediacache.*

val cache = MediaCache.create(context, CacheConfig(
    plugins = listOf(
        NativeCustomCachePlugin("size-guard", mapOf("maxBytes" to 5_000_000L))
    )
))
```

**React Native / Capacitor / Flutter**

Only the factory name + scalar config cross the bridge - no callbacks, no data:

```typescript
// React Native
await MediaCache.create({
  name: "my-cache",
  plugins: [{ type: "size-guard", maxBytes: 5_000_000 }],
});

// Capacitor
await MediaCachePlugin.create({
  config: {
    name: "my-cache",
    plugins: [{ type: "size-guard", maxBytes: 5_000_000 }],
  },
});
```

```dart
// Flutter
final cache = await MediaCache.create(CacheConfig(
  basePath: 'my-cache',
  plugins: const [
    CachePluginConfig('size-guard', {'maxBytes': 5000000}),
  ],
));
```

The C++ factory receives the scalar config (`int`, `double`, `String`, `bool` only) and instantiates the plugin natively. From that point on, every `cacheWillRead` / `cacheWillWrite` runs entirely in C++ against the stored body - **zero bridge traffic** per cache operation.

#### Writing your own integrity-check plugin

The cache does not ship a built-in content-integrity feature - you own the trust model. The plugin system gives you the hooks you need; here is a sketch:

```cpp
// cacheWillWrite: compute SHA-256 over ctx.readRange(0, ctx.sizeBytes) and
//                 compare it with the digest you expect (from your manifest,
//                 say) - on mismatch, throw: the download is discarded, never
//                 cached.
// cacheWillRead:  re-verify on a hit - on mismatch, throw: this get() fails
//                 and the entry stays cached, so invalidate it yourself
//                 (cache.invalidate(cacheKey)) and fetch again.
```

For a server-revalidation model (ETag / If-None-Match / `stale-while-revalidate`), use the [`stale-while-revalidate` strategy](#reactive-stale-while-revalidate) - revalidation is already built in.

#### Answering a failed get with a placeholder

`handlerDidError` runs when a `get()` fails: a hook threw, or the result is an error - offline, an HTTP error, a cache-only miss. A cancellation is not offered, since the caller asked for it. To answer the failure with something already stored, such as a placeholder image or an offline page, return `ctx.cacheMatch(key)`:

```cpp
class OfflinePlaceholder : public mediacache::CachePlugin {
 public:
  std::string name() const override { return "offline-placeholder"; }

  std::optional<mediacache::GetResult> handlerDidError(
      const mediacache::PluginContext& ctx, const std::string& /*error*/) override {
    if (!ctx.cacheMatch) return std::nullopt;
    return ctx.cacheMatch("placeholder");   // nullopt when nothing is stored under it
  }
};
```

Store the placeholder yourself first, for example with `put()` under the cache key `"placeholder"`. `cacheMatch` serves that entry as a hit, without running any plugin hooks, and the caller gets a successful result marked `fromFallback` (`CachedMedia.fromFallback` in Swift, Kotlin and Dart; `from_fallback` in C), with the placeholder's `cacheKey`. The failure it stands in for is logged as `plugin.fallback_served` at warn level. Plugins are asked in order and the first answer wins. A plugin whose `handlerDidError` throws is logged as `plugin.hook_failed`, and the next plugin is asked.

#### Writing a plugin in C

A plugin can also be written against the C vtable in `mediacache_ext.h`, the route for a language with no C++ interop (Rust, Zig, Go via cgo, Dart FFI). The core wraps it in a `CachePlugin`, so it is registered by name, called and contained exactly like the C++ one above. The [`"c-gatekeeper"` example](native/tester-plugins/cache_plugin_example.c) is a complete reference in plain C99, with every hook.

Every hook is optional. A NULL hook behaves as if the C++ method were not overridden, so set only the ones you need:

```c
#include <mediacache/mediacache.h>
#include <string.h>

static void https_only(void* self, const mc_plugin_ctx_t* ctx, mc_call_t* call) {
    mc_str_t url = mc_plugin_ctx_url(ctx);           // not NUL-terminated
    if (url.len >= 7 && memcmp(url.ptr, "http://", 7) == 0) {
        mc_call_fail(call, NULL, "https-only: refusing a plain-http URL");
        return;
    }
    mc_call_complete(call, MC_CALL_OK);
}

static void answer_with_placeholder(void* self, const mc_plugin_ctx_t* ctx, mc_str_t error,
                                    mc_call_t* call) {
    mc_call_set_bytes(call, "placeholder", strlen("placeholder"));   // a stored cache key
    mc_call_complete(call, MC_CALL_OK);
}

static int create(void* factory_data, const char* config_json, void** out_self) {
    *out_self = NULL;                      // stateless; config_json holds your params
    return 0;
}

static const mc_cache_plugin_vtable_t kHttpsOnly = {
    .struct_size = sizeof(mc_cache_plugin_vtable_t),
    .request_will_start = https_only,
    .handler_did_error = answer_with_placeholder,
};

// Once at startup, before a cache that names it is created:
mc_register_cache_plugin("https-only", &kHttpsOnly, create, NULL, NULL);
```

Swift and Kotlin then pass `NativeCustomCachePlugin(type: "https-only")`, the hybrid bindings `plugins: [{ type: "https-only" }]`, and Dart `'https-only'` or `CachePluginConfig('https-only')` - on desktop too - exactly as for a C++ factory. From C, build the handles yourself; `mc_create` takes them, even when it fails:

```c
mc_cache_plugin_t plugins[] = {
    mc_cache_plugin_create("https-only", NULL),        // any registered name, C or C++
    mc_cache_plugin_wrap(&kHttpsOnly, my_self),        // or a one-off instance
};
config.plugins = plugins;
config.plugin_count = 2;
```

Where it differs from C++:

- **The request.** Each hook gets a `mc_plugin_ctx_t`, read through accessors: `mc_plugin_ctx_url`, `mc_plugin_ctx_cache_key`, and in `cache_will_read` / `cache_will_write` the body's `mc_plugin_ctx_size` and `mc_plugin_ctx_read_range`. The range is read through the storage adapter, so it works when there is no file, and a range past the end is cut short there. The context is valid until the hook's call completes. After that, or once the call has timed out, reading the body returns -1.
- **Answers.** `cache_key_will_resolve` sets bytes with the new key, or completes without any to keep it. `cache_will_evict` sets the int 0 to keep the entry. `handler_did_error` sets bytes with the key of a stored entry, the C form of `ctx.cacheMatch`, or completes `MC_CALL_NOT_FOUND` to let the next plugin try. `MC_CALL_UNSUPPORTED` from any hook means "carry on as if I weren't here". Any other status the hook has no use for is a failure.
- **Deferring.** The core holds no lock while a hook runs, so every hook may answer later from another thread. Set `MC_EXT_DEFERS` and a `call_timeout_ms`; a hook that doesn't answer in time has failed.
- **Failing.** `mc_call_fail` is the C form of throwing, with the same results: `request_will_start`, `cache_key_will_resolve` and `cache_will_read` fail the get, and `cache_will_write` rejects the download. A failing `cache_will_evict` keeps the entry, and a failing `handler_did_error` lets the next plugin try. Both of those are logged as `plugin.hook_failed`.

#### Working examples in the tester apps

Every tester app under `test-app-*` ships four reference C++ plugin factories via a single shared source file - `tester-plugins/demo_plugins.cpp` - symlinked into each app's native target. These aren't unit-test helpers; they're compiled into the same app binaries the e2e suites run against:

| Factory name | Demonstrates | Hooks exercised |
|--------------|--------------|-----------------|
| `size-guard` | Observe-or-reject: refuses a download over a scalar `maxBytes` config, so nothing is cached | `cacheWillWrite` |
| `hook-counter` | Passive observation w/ atomic counters (read out via a dedicated C API) | all 6 |
| `key-prefix` | Cache key rewriting via scalar `prefix` config | `cacheKeyWillResolve` |
| `evict-veto` | Per-key eviction veto based on a `protectedPrefix` | `cacheWillEvict` |

Reach-through integrations (all symlinked, never copied):

| App | iOS path | Android path | Host-language binding | E2E runner |
|-----|---------|--------------|-----------------------|------------|
| [`test-app-ios`](test-app-ios/) | `DemoPlugins/` SPM target | - | Direct `@_silgen_name` to the C API | `DemoPluginsE2ETests.swift` (4 XCTest) |
| [`test-app-android`](test-app-android/) | - | `app/src/main/cpp/` + CMake (prefab-linked to `:media-cache-android`) | `DemoPluginCounters.kt` over JNI | `PluginE2ETest.kt` (4 instrumented) |
| [`test-app-rn`](test-app-rn/) | `ios/DemoPlugins/` + `DemoPlugins.podspec` | `android/app/src/main/cpp/` + CMake | `DemoPluginCounters` RN native module | 4 Detox cases in `cache-integration.test.ts` |
| [`test-app-flutter`](test-app-flutter/) | `ios/DemoPlugins/` + `DemoPlugins.podspec` | `android/app/src/main/cpp/` + CMake | `DemoPluginCountersPlugin.kt` + `DemoPluginCountersChannel.mm` MethodChannel | `integration_test/plugins_test.dart` (4 cases) |
| [`test-app-ionic`](test-app-ionic/) | `ios/DemoPlugins/` + `DemoPlugins.podspec` (registers a Capacitor plugin) | `android/app/src/main/cpp/` + CMake (registers a Capacitor plugin) | `DemoPluginCounters` Capacitor plugin | 4 Maestro flows (`.maestro/45-48-plugins-*.yaml`) driving `TestRunnerPage` ops via deep-link |

Run `make verify-tester-plugins` from the repo root to confirm all tester-plugin symlinks are intact (it's a prereq of every `e2e-*` target, so any drift fails fast).

<!-- docs:/platforms -->

---

### Installing Cache Plugins in Your App

The plugin API and wire-format is covered under [Cache Plugins](#cache-plugins); this section focuses on **where the code lives** and **what you have to add to your native build** for each framework. The rule of thumb: JS plugins are a pure `npm install` + config change; native C++ plugins require compiling **your** `.cpp` file into the host app's native target alongside `libmediacache` - same story as [Custom C++ Eviction Policies](#custom-c-eviction-policies-ios--android).

<!-- docs:platforms js -->

#### Just JS plugins (web / JS core)

No native build changes. Import, pass in config:

```ts
import { MediaCache } from "media-cache";

const cache = MediaCache.create({
  name: "my-cache",
  plugins: [myJsPlugin],   // see "JS Plugins" section
});
```

<!-- docs:/platforms -->

<!-- docs:platforms react-native -->

#### Native C++ plugins on React Native

1. **Drop the plugin source into the app's native targets.**

   - iOS: add the `.cpp` to your app's Xcode target (or ship it via a local Podspec - see `test-app-rn/DemoPlugins.podspec` for the reference pattern, which declares `s.dependency "MediaCacheKit"` and compiles the `.cpp` directly into the app's static-lib graph).
   - Android: add the `.cpp` to a `CMakeLists.txt` under `android/app/src/main/cpp/` and link it against the `mediacache_jni` prefab module exposed by the `media-cache-android` AAR:

     ```cmake
     find_package(media-cache-android REQUIRED CONFIG)
     add_library(my_plugins SHARED my_plugin.cpp)
     target_link_libraries(my_plugins PRIVATE media-cache-android::mediacache_jni)
     ```

     And in `android/app/build.gradle`:

     ```gradle
     android {
         buildFeatures { prefab true }
         defaultConfig {
             externalNativeBuild {
                 cmake { arguments "-DANDROID_STL=c++_shared" }
             }
         }
         packagingOptions { jniLibs { useLegacyPackaging = true } }
     }
     ```

2. **Reference the plugin by factory name from JS** - only the name + scalar config cross the bridge:

   ```ts
   await MediaCache.create({
     name: "my-cache",
     plugins: [{ type: "my-plugin", key: 0x42 }],
   });
   ```

3. **Cover the web build too, if you have one.** An RN app that runs on web has a second engine, and the JS engine cannot resolve a C++ factory name. Each engine takes its own half - the same plugin, said the way that engine understands it:

   ```ts
   const cache = await MediaCache.create({
     ios: () => NativeMediaCache.create({ name: "my-cache", plugins: [{ type: "my-plugin", key: 0x42 }] }),
     android: () => NativeMediaCache.create({ name: "my-cache", plugins: [{ type: "my-plugin", key: 0x42 }] }),
     web: () => JsMediaCache.create({ name: "my-cache", plugins: [myJsPlugin] }),
   });
   ```

   The six hook names are identical in both engines ([JS Plugins](#cache-plugins) and the C++ `CachePlugin`), so a pair of implementations is genuinely one plugin. Nothing checks that they agree, though: configure one side only and that platform behaves differently - a size guard set on native alone caches oversized bodies in the browser.

<!-- docs:/platforms -->

<!-- docs:platforms flutter -->

#### Native C++ plugins on Flutter

Same pattern, different build system - `test-app-flutter` is the reference:

- iOS: add a local `DemoPlugins.podspec` (or extend your existing Flutter plugin's podspec) that `s.dependency "MediaCacheKit"` and `s.source_files` points at your `.cpp`.
- Android: add a module-level `CMakeLists.txt` under `android/app/src/main/cpp/` as above (the prefab consumer pattern is identical to RN).
- Declare plugins in Dart:

  ```dart
  final cache = await MediaCache.create(CacheConfig(
    basePath: 'my-cache',
    plugins: const [CachePluginConfig('my-plugin', {'key': 0x42})],
  ));
  ```

<!-- docs:/platforms -->

<!-- docs:platforms ionic -->

#### Native C++ plugins on Capacitor / Ionic

Same `.cpp` + `CMakeLists.txt` + `DemoPlugins.podspec` pattern as RN - see `test-app-ionic` for the reference. One extra detail unique to Capacitor if your plugin ships a *companion* Capacitor plugin (e.g. for reading back counters):

- **iOS:** Capacitor only auto-registers plugins whose class name appears in the generated `capacitor.config.json` `packageClassList`, and local Podfile pods don't make it in there. Subclass `CAPBridgeViewController` and register your plugin in `capacitorDidLoad()` - there's a worked example at [`test-app-ionic/ios/App/App/MainViewController.swift`](test-app-ionic/ios/App/App/MainViewController.swift).
- **Android:** mirror the same registration in `MainActivity.onCreate` via `registerPlugin(YourPlugin::class.java)` - see [`test-app-ionic/android/…/MainActivity.kt`](test-app-ionic/android/app/src/main/java/dev/mediacache/demo/ionic/android/MainActivity.kt).

The JS engine takes the plugin objects themselves - there is no registry in a JS runtime for a type name to resolve against (just as its `storage` takes an adapter and its `evictionPolicy` takes a policy object). So each engine's config says it its own way:

```ts
const native = () => NativeMediaCache.create({
  name: "my-cache",
  plugins: [{ type: "my-plugin", key: 0x42 }],   // C++ factory name
});
await MediaCache.create({
  ios: native,
  android: native,
  web: () => JsMediaCache.create({ name: "my-cache", plugins: [myJsPlugin] }),  // JS instance
});
```

Neither config implies the other, and nothing checks that the two implementations agree: configure only the native one and your browser build runs without the plugin.

The `DemoPluginCounters*` plugins in the test apps demonstrate this end-to-end and are exercised by the e2e suites in every framework - they're the closest thing to copy-paste templates for writing your own. The Ionic and RN test apps also carry JS twins of the same four demo plugins, so the `plugins-*` ops assert the same behaviour in a browser as they do on a device.

<!-- docs:/platforms -->

---

## C++ Core (libmediacache)

The core is a standalone C++17 library with no platform dependencies - the
same binary logic runs on iOS, Android, macOS, Linux, and Windows, and backs
every native SDK (Swift, Kotlin, React Native, Flutter, Capacitor). Hosts talk
to it through a stable **C ABI** (`mc_*` functions - see
[C API Reference](#c-api-reference)); platform specifics (HTTP, connectivity)
are injected through narrow interfaces rather than compiled in.

**How a streamed read flows through the core:** a player asks the
`BlockingReader` for a byte range → the reader serves it from the `TeeBuffer`
if the bytes just arrived from the network (in-memory, no I/O), else from the
`RangeStore` via mmap (zero-copy from the page cache), else it blocks on a
condition variable while the `DownloadManager` fetches the range - and wakes
the moment the bytes land. Every downloaded byte is simultaneously teed to
disk, so the same fetch serves this playback *and* the cache.

It provides:

- **RangeStore** - Sparse byte-range storage with mmap-backed I/O. Writes stream directly to disk; reads are zero-copy via memory mapping.
- **DownloadManager** - Priority queue with configurable concurrency. Streams HTTP response bodies chunk-by-chunk to the RangeStore without buffering the full response.
- **TeeBuffer** - Per-key in-memory buffer (~2 MB) that holds recently-arrived network data near the active playback position. Eliminates the disk round-trip for fresh data - the player reads directly from memory while the same bytes are persisted to disk in parallel. See [TeeBuffer](#teebuffer-zero-copy-streaming).
- **BlockingReader** - Condition-variable-based reader that blocks until a requested byte range is available. Checks the TeeBuffer first (in-memory, no I/O) before falling back to the RangeStore (mmap from disk). Wakes immediately when new data arrives.
- **StreamingSession** - Manages a single asset's download state, tracks total size, supports range requests and MP4 layout probing.
- **StrategyEngine** - Resolves each request's strategy by type - the five built-ins or a [custom C++ strategy](#custom-c-strategies) from the factory registry - and hands it the building blocks (cache match, fetch-and-store, stale fallback, revalidation).
- **CacheIndex** - Persistent metadata index tracking keys, URLs, sizes, timestamps, and tags.
- **EvictionManager** - Configurable eviction policies (LRU, LFU, Decay) with size limits and TTL expiry. Decay is the default.
- **EventEmitter** - Type-safe event system for download progress, cache hits/misses, eviction, errors.
- **MetricsCollector** - Hit rates, bandwidth saved, latency, error counts.
- **MP4 Parser** - Lightweight parser for moov/mdat layout detection and keyframe indexing.
- **Adaptive Prefetch** - Heuristic prefetch window sizing based on playback patterns.

### Consuming the C++ core

Every SDK in this repo already embeds the core - a Swift, Kotlin, Dart, React
Native, or Capacitor app never touches this section. It's for the fifth
audience: a pure C++ project (desktop, Qt, NDK, a game engine) that wants the
engine directly.

There's no vcpkg port or Conan recipe. The core is distributed **as source from
a tagged git repo**, consumed with CMake - the same mechanism it uses for its
own dependency on nlohmann. Three entry points, one target name:

```cmake
# FetchContent (CMake ≥ 3.14, nothing to install)
include(FetchContent)
FetchContent_Declare(MediaCache
    GIT_REPOSITORY https://github.com/MediaCacheDev/media-cache.git
    GIT_TAG        v1.0.0
    GIT_SHALLOW    TRUE
    SOURCE_SUBDIR  native/libmediacache)
FetchContent_MakeAvailable(MediaCache)
target_link_libraries(myapp PRIVATE MediaCache::mediacache)
```

```cmake
# CPM.cmake
CPMAddPackage(NAME MediaCache
    GITHUB_REPOSITORY MediaCacheDev/media-cache
    GIT_TAG       v1.0.0
    SOURCE_SUBDIR native/libmediacache)
target_link_libraries(myapp PRIVATE MediaCache::mediacache)
```

```cmake
# find_package, against a prefix you built and installed yourself
find_package(MediaCache 1.0 REQUIRED)
target_link_libraries(myapp PRIVATE MediaCache::mediacache)
```

`SOURCE_SUBDIR` is required in the first two: the core lives at
`native/libmediacache` inside the monorepo, not at the repo root.

**Build options.** All of them are off or narrow by default, so adding the core
to your build adds exactly one static library:

| Option | Default | What it does |
|---|---|---|
| `MC_BUILD_CURL_HTTP` | `OFF` | Build the reference cURL `PlatformHttp` as `MediaCache::curl_http` |
| `MC_BUILD_SHARED` | `OFF` | Shared library instead of static |
| `MC_BUILD_TESTS` | top-level only | GoogleTest suite - never built when you're the parent project |
| `MC_INSTALL` | top-level only | Emit install/export rules (`find_package` support) |
| `MC_USE_SYSTEM_NLOHMANN` | `OFF` | Resolve nlohmann with `find_package` instead of the pinned fetch |

**You must supply the HTTP client.** The core is a framework core, not a
link-and-go library: it has no bundled networking, and `MediaCacheConfig::http`
is a required field. The platform SDKs inject URLSession and OkHttp; for a
desktop build, turn on `MC_BUILD_CURL_HTTP` and link `MediaCache::curl_http`,
which brings the core, libcurl, and `#include "platform_http_curl.h"` with it:

```cpp
config.http = std::make_shared<mediacache::CurlPlatformHttp>();
```

That implementation (~250 lines over libcurl's multi interface) is also the
worked example for writing your own - see [PlatformHttp
Interface](#platformhttp-interface) for the contract, and
`native/desktop_example` for a complete consumer that builds with
`make build-desktop-example`.

**What you don't have to supply:** nlohmann. It's a private, build-time-only
dependency compiled into the archive and absent from every public header, so
the installed library imposes neither its headers nor its linkage on you. If
your build already has an nlohmann target, the core defers to it rather than
fetching a second copy. `make check-core-headers` guards that property, and
`make verify-cpp-consumer` builds a throwaway out-of-tree project against both
`find_package` and FetchContent to keep this channel honest.

### PlatformHttp Interface

The core defines a `PlatformHttp` abstract class. Each platform provides an implementation:

| Platform | Implementation | File |
|----------|---------------|------|
| iOS/macOS | `URLSessionPlatformHttp` (Obj-C++) | `apple/MediaCacheKit/Sources/CMediaCache/platform/URLSessionPlatformHttp.mm` |
| Android | `OkHttpPlatformHttp` (C++ via JNI) | `android/media-cache/src/main/cpp/platform_http_okhttp.cpp` |
| Desktop | `CurlPlatformHttp`, or your own | `native/libmediacache/src/platform_http_curl.cpp` (`MC_BUILD_CURL_HTTP`) |

A host without C++ supplies its transport through the C API instead - a vtable
fed through an exchange, wrapped with `mc_http_transport_wrap` (see
[HTTP transports](#http-transports)). The core wraps it in a `PlatformHttp`,
so nothing downstream can tell the two apart.

All native implementations use streaming delegates (`NSURLSessionDataDelegate` / OkHttp streaming body) to forward chunks directly to the C++ `onChunk` callback without buffering the full response in memory. Flutter and React Native both use these same implementations via their respective native SDK dependencies (`media-cache` and `MediaCacheKit`).

If you write your own `PlatformHttp`, disable that client's response cache - see [Avoid double-caching: disable other caches](#avoid-double-caching-disable-other-caches).

---

## Platform Feature Matrix

| Feature | JS/Web | C++ Core | iOS (Swift) | Android (Kotlin) | React Native | Flutter (FFI) | Ionic/Capacitor |
|---------|--------|----------|-------------|-------------------|--------------|---------------|-----------------|
| **Cache Config** | | | | | | | |
| `basePath` / `maxSizeBytes` | N/A (uses storage adapter) | Yes | Yes | Yes | Yes | Yes | Yes (all platforms) |
| `location` (`cache` / `files` / `documents`) | N/A (browser owns placement) | N/A (takes a resolved path) | Yes (`CacheConfig.location`) | Yes (`CacheConfig.location`, resolved by `MediaCache.create(context, …)`) | Yes (`location`) | Yes (`CacheConfig.location`; desktop needs `basePath`) | Yes (config + per-platform overrides) |
| `layout` (`mirror` / `flat` / `hashed`) | Yes (FS, OPFS, Cache API, IDB) | Yes (`StorageLayout` enum on `MediaCacheConfig`) | Yes (`CacheConfig.layout`) | Yes (`CacheConfig.layout`) | Yes (`CacheConfig.layout`) | Yes (`CacheConfig.layout`) | Yes (config + per-platform overrides) |
| `naming` (`original` / `uuid`) | Yes (`MediaCacheConfig.naming`) | Yes (`MediaCacheConfig.naming`) | Yes (`CacheConfig.naming`) | Yes (`CacheConfig.naming`) | Yes (`CacheConfig.naming`) | Yes (`CacheConfig.naming`) | Yes (config + per-platform overrides) |
| `strategy` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `ttl` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `maxConcurrentDownloads` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `cleanupIntervalMs` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `logLevel` | Yes | Yes (`mc_config_t.log_level`) | Yes | Yes | Yes | Yes | Yes |
| `logger` (injectable sink) | Yes (`Logger`) | Yes (C callback) | Yes (`MediaCacheLogger` protocol) | Yes (`MediaCacheLogger` fun interface) | Yes (JS sink, native records forwarded) | Yes (function typedef) | Yes (JS sink, native records forwarded) |
| `forwardTrace` | N/A (no bridge) | N/A | Yes | Yes | Yes | Yes | Yes |
| `redactUrls` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `cookies` (app cookie store) | N/A (browser jar, via `credentials`) | No (curl adapter sends none) | Yes (`HTTPCookieStorage`) | Yes (WebView store) | Yes | Yes | Yes |
| `evictionPolicy` | Yes (LRU/LFU/Decay) | Yes | Yes | Yes | Yes | Yes | Yes |
| `proactiveSweep` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `idleCacheDecay` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `sync` (index/disk reconciliation) | Yes (`SyncConfig`) | Yes (`MediaCacheConfig::sync` / `mc_config_t.sync_*`) | Yes (`SyncConfig`) | Yes (`SyncConfig`) | Yes (`sync` config group) | Yes (`SyncConfig`) | Yes (`sync` config group) |
| `sync(removeOrphans?)` | Yes (`{ removeOrphans }`) | Yes (`std::optional<bool>` / three-state int) | Yes (`Bool?`) | Yes (`Boolean?`) | Yes (`{ removeOrphans }`) | Yes (`{removeOrphans}`) | Yes (`{ removeOrphans }`) |
| `storagePressure` (device-low-storage eviction) | No (native-only; browsers own origin storage) | Yes (`checkStoragePressure` + provider) | Yes (foreground check + BGTask + poll) | Yes (broadcast receiver + WorkManager + poll) | Yes (config + `checkStoragePressure`) | Yes (config + `checkStoragePressure`) | Yes (native; web resolves 0) |
| `pin()` / `unpin()` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `getEntry(cacheKey)` | Yes | Yes (`mc_get_entry`) | Yes (`getEntry(for:)`) | Yes (`getEntryJSON`) | Yes (NM `getEntry`) | Yes (FFI + method channel) | Yes |
| **Video Streaming** | | | | | | | |
| Strategy: `progressive` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| Strategy: `full` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| **HLS** | Yes (hls.js / Shaka adapters) | Yes (`VideoMemberStore`) | Yes (local proxy) | Yes (`VideoMemberDataSource`) | Native yes; web via JS adapters | Native yes (Android + iOS) | Native yes; web via JS adapters |
| **DASH** | Yes (dash.js / Shaka adapters) | Yes (`VideoMemberStore`) | No (AVPlayer has no DASH) | Yes (`VideoMemberDataSource`) | Native Android only; web via JS adapters | Native Android only | Native Android only; web via JS adapters |
| One entry per video (`VideoMemberStore`) | Yes (composite entry) | Yes | Yes | Yes | Native (via SDK) | Native (via SDK) | Native (via SDK) |
| Video byte-range `get({ range })` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| Progressive-MP4 seconds `get({ range: { fromSeconds, toSeconds } })` | Yes (moov-resolved) | Yes (`from_seconds`/`to_seconds`) | Yes (`GetOptions.rangeSeconds`) | Yes (`GetOptions.rangeSeconds`) | Yes (`range: { fromSeconds, toSeconds }`) | Yes (`GetOptions.rangeSeconds`) | Yes (`range: { fromSeconds, toSeconds }`) |
| Manifest seconds warm (`warmVideoSection`) | Yes (`get({ range, composite })`) | Yes (`mc_warm_video_section`) | Yes (`warmVideoSection`) | Yes (`warmVideoSection`) | Yes (`store.warmSection`) | Yes (`store.warmSection`) | Yes (`warmVideoSection`) |
| HLS/DASH warm `bitrate` selection (highest / lowest / bits-sec cap) | Yes (`bitrate` string; `selectVariantIndex` predicate web-only) | Yes (`variant_preference` + `max_bitrate` wire) | Yes (`bitrate: "highest"/"lowest"/"2500k"`) | Yes (`bitrate = "highest"/"lowest"/"2500k"`) | Yes (`bitrate: "highest"/"lowest"/"2500k"`) | Yes (`bitrate: "highest"/"lowest"/"2500k"`) | Yes (`bitrate: "highest"/"lowest"/"2500k"`) |
| Playback ABR cap (`bitrate`) | Yes (hls.js `autoLevelCapping` / dash.js `maxBitrate`) | n/a (control-plane) | Hint (`preferredPeakBitRate`) | Exact (`setMaxVideoBitrate`) | Android exact / iOS hint / web exact | Android exact / iOS hint | Android exact / iOS hint / web exact |
| Composite Layer-1 chunks (`writeChunk`/`readChunk`/`ranges`/`evictChunk`) | Yes | Yes (`mc_composite_*_chunk`) | Yes (`CompositeEntry`) | Yes (`CompositeEntry`) | Yes (base64 bridge) | Yes (FFI) | Yes (base64 bridge) |
| Videos indexed in cache | Via `onMetadataUpdate` callback | `ensureIndexEntry` in C API | Via C API | Via C API | Via C API (NM) | Via native SDKs | Via SDK |
| **`get()` Options** | | | | | | | |
| `strategy` + `ttl` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `cacheKey` | Yes | Yes (`mc_get`) | Yes (`GetOptions`) | Yes (`GetOptions`) | Yes (NM `get`) | Yes (`GetOptions`) | Yes |
| `ignoreServerHeaders` | Yes | Yes (`mc_get`) | Yes (`GetOptions`) | Yes (`GetOptions`) | Yes (NM `get`) | Yes (`GetOptions`) | Yes |
| `headers` / `tags` | Yes | Yes (`mc_get`) | Yes (`GetOptions`) | Yes (`GetOptions`) | Yes (NM `get`) | Yes (`GetOptions`) | Yes |
| `includeQueryString` | Yes (config + per-request) | Yes (`mc_config_t` + `mc_get_options_t`) | Yes (`GetOptions`) | Yes (`GetOptions`) | Yes (config + get) | Yes (`GetOptions`) | Yes (config + get) |
| `priority` (per-`get()`) | Yes (`CacheRequestOptions.priority`) | Yes (`mc_get_options_t.priority`) | Yes (`GetOptions.priority`) | Yes (`GetOptions.priority`) | Yes (`BackendGetOptions.priority`) | Yes (`GetOptions.priority`) | Yes (`GetOptions.priority`) |
| `pinned` (per-`get()`) | Yes (`CacheRequestOptions.pinned`) | Yes (`mc_get_options_t.pinned`) | Yes (`GetOptions.pinned`) | Yes (`GetOptions.pinned`) | Yes (`BackendGetOptions.pinned`) | Yes (`GetOptions.pinned`) | Yes (`GetOptions.pinned`) |
| **Server Headers** | | | | | | | |
| `Cache-Control` / `Expires` parsing | Yes (`resolveTtl`) | `StrategyEngine` field | Via C++ | Via C++ | Via C++ | Via C++ (FFI) | Via SDK |
| `ignoreServerHeaders` option | Yes | Yes (`GetOptions`) | Yes (`GetOptions`) | Yes (`GetOptions`) | Yes (NM `get`) | Yes (`GetOptions`) | Yes |
| **Signed URLs** | Yes (`resolveSignedUrl`) | Yes (callback + 403 retry) | Yes (`GetOptions.resolveSignedUrl`) | Yes (`GetOptions.resolveSignedUrl`) | Via JS layer | Via C++ (callback) | Via SDK |
| **Native Video Overlay** | N/A | N/A | AVPlayer | ExoPlayer | `<StreamingVideo>` (with seekTo + shared cache) | `VideoPlayer` (forked video_player) | ExoPlayer / AVPlayer overlay |

### Video Prefetch: the three concerns

Video prefetch is organized as three separate concerns, with consistent naming on JS and a largely parallel shape on native:

| Concept | What it does | JS config | Native config |
|---|---|---|---|
| **Precache arbitrary files** | Background-download full files at low priority. Not video-specific - goes through the strategy engine, so TTL/eviction/plugins all apply. | `cache.prefetch([url])` | C++ `MediaCache::prefetch()` |
| **Prefetch first N of a video before playback** | Fetch the first N bytes (or seconds resolved via moov duration) before driving `"prefetching"` → `"prefetchReady"`. | `StreamOptions.prefetchSeconds` / `prefetchBytes` on `cache.stream()` (per-stream; internally `VideoSessionConfig`) with fallback to `MediaCacheConfig.videoPrefetch.{prefetchSeconds,prefetchBytes}` (cache-wide default). Precedence: stream bytes → stream seconds → cache bytes → cache seconds. | `MediaCacheConfig.videoPrefetch.{prefetchSeconds,prefetchBytes}` (cache-wide default). Per-session prefetch is a post-create call: `mc_session_prefetch_seconds(session, seconds)` - resolves via moov, calls `requestRange(0, bytes)` internally. |
| **Download mode during/after prefetch** | `"progressive"` (default): fetch chunks within `bufferAheadMs` of the playhead, idle when buffer is sufficient, resume when playhead advances. `"full"`: start streaming immediately AND continue downloading the entire file in the background; does **not** block playback. | `StreamOptions.downloadMode` on `cache.stream()` (per-stream; internally `VideoSessionConfig`) / `MediaCacheConfig.videoPrefetch.downloadMode` (cache default). | C API session-creation `download_mode: MC_DOWNLOAD_MODE_PROGRESSIVE \| MC_DOWNLOAD_MODE_FULL \| MC_DOWNLOAD_MODE_DEFAULT`, plus cache-level `mc_config_t.download_mode`. |
| **Playback buffer size (fetch-ahead window)** | How far ahead of the playhead to keep cached during active streaming. | Per-session `StreamingSessionOptions.fetchAheadSeconds` (seconds; web `StreamOptions.fetchAheadSeconds`), falling back to `MediaCacheConfig.videoPrefetch.fetchAheadSeconds` (seconds). Wired to MSE's `StreamingCacheConfig.prefetchWindowMs` (converted seconds→ms at the entry point). | Per-session `fetchAheadSeconds` (seconds) → C-API `mc_get_options_t.fetch_ahead_seconds` → C++ `StreamingConfig.prefetchWindowMs` (×1000), falling back to the cache-level `mc_config_t.fetch_ahead_seconds`. Android `MediaCacheDataSource` window derives from `fetchAheadSeconds`; iOS maps it to `AVPlayerItem.preferredForwardBufferDuration`. **Default: 10s** on web/C++/Android. |

Cache-level `videoPrefetch` defaults (`downloadMode`, `prefetchBytes`, `prefetchSeconds`, `fetchAheadSeconds`) are configurable in every SDK - web `MediaCacheConfig.videoPrefetch`, RN/Capacitor config `videoPrefetch`, Flutter `CacheConfig.videoPrefetch`, Swift/Kotlin `videoPrefetch`/`VideoPrefetchConfig`. A per-session `StreamingSessionOptions` field always wins; when unset, the C++ core (`makeStreamingSession`) and the web SW/MSE paths fall back to the cache-level default, then to the 10s floor.

---

## C API Reference

<!-- docs:platforms cpp -->

The C API (`mediacache.h`) is the universal interface used by all platform bindings.

### Lifecycle

```c
mc_cache_t mc_create(const mc_config_t* config);
void mc_destroy(mc_cache_t cache);

// Bundled transports for mc_config_t.http; the cache keeps its own reference.
mc_http_transport_t mc_http_transport_urlsession(int cookies);   // Apple only
mc_http_transport_t mc_http_transport_curl(void);                // link MediaCache::curl_http
void mc_http_transport_release(mc_http_transport_t transport);
```

A cache fetches through `mc_config_t.http`; with NULL it has no network and
serves only what is stored. One transport handle can serve every cache in the
process - release yours once the caches are created:

```c
mc_http_transport_t http = mc_http_transport_urlsession(/*cookies=*/1);
config.http = http;
mc_cache_t cache = mc_create(&config);
mc_http_transport_release(http);
```

To fetch with a client of your own, see [HTTP transports](#http-transports).

### Get / Has

```c
mc_get_result_t mc_get(mc_cache_t cache, const char* url, const mc_get_options_t* opts);
int mc_has(mc_cache_t cache, const char* cache_key);
```

`mc_get_result_t.from_fallback` is 1 when the get failed and a plugin's `handler_did_error` answered it with another stored entry (see [Answering a failed get with a placeholder](#answering-a-failed-get-with-a-placeholder)). `cache_key` is then that entry's and `error` is NULL.

### Signed URLs

```c
typedef void (*mc_sign_url_fn)(void* ctx, mc_str_t cache_key, mc_call_t* call);

// On mc_config_t (every get), mc_get_options_t (one get, wins over the config's)
// and mc_video_member_config_t (member fetches, called with the member URL):
mc_sign_url_fn sign_url;   // NULL = inherit / fetch plain URLs
void* sign_url_ctx;
```

The signer answers on `call` with the `mc_call_*` functions from
[Extensions](#extensions-mediacache_exth):

```c
static void sign(void* ctx, mc_str_t cache_key, mc_call_t* call) {
    char* url = my_backend_sign(ctx, cache_key.ptr, cache_key.len);   // any length
    if (url == NULL) {
        mc_call_complete(call, MC_CALL_NOT_FOUND);          // fetch the plain URL
        return;
    }
    mc_call_set_bytes(call, url, strlen(url));
    mc_call_set_int(call, expires_at_ms);                   // optional; else read from the URL
    mc_call_complete(call, MC_CALL_OK);
    free(url);
}
```

`mc_call_fail(call, code, message)` fails the fetch rather than sending it
unsigned. The signer is called on a worker thread and may keep `call` and
answer later from any thread, which is how a host whose signing is
asynchronous (Dart, JavaScript, a network round trip) answers without
blocking. A late answer is bounded by the connect timeout of the struct the
signer is set on - 15 s by default; after that the fetch fails and the
eventual answer is ignored. Either way `signed_url.resolve_failed` is logged
with the error code (`EXTENSION_TIMEOUT` for the late answer). Signatures
are stored and reused until they expire, as described in
[How resolution works](#how-resolution-works).

### Streaming

```c
mc_session_t mc_create_session(mc_cache_t cache, const char* cache_key, const char* url,
                               int download_mode);
void mc_destroy_session(mc_session_t session);
void mc_request_range(mc_session_t session, int64_t start, int64_t end);
void mc_session_player_idle(mc_session_t session);
int mc_session_read_blocking(mc_cache_t cache, mc_session_t session, int64_t start, int64_t end,
                             uint8_t* buffer, size_t buffer_size);
int64_t mc_session_total_size(mc_session_t session);
int mc_read_blocking(mc_cache_t cache, const char* cache_key, int64_t start, int64_t end,
                     uint8_t* buffer, size_t buffer_size);
int64_t mc_get_total_size(mc_cache_t cache, const char* cache_key);
int mc_get_buffered_ranges(mc_cache_t cache, const char* cache_key,
                           int64_t* out_ranges, int max_ranges);
```

A player reads with `mc_session_read_blocking` and sizes the resource with `mc_session_total_size`. A `network-only` session's bytes live only in its memory buffer, so only these see them. `mc_read_blocking` reads what the cache holds for `cacheKey`.

`mc_get_total_size` returns the total file size for a cache entry (resolved from the HTTP `Content-Length` header on first download), or `-1` if unknown.

### Downloads

```c
void mc_enqueue_download(mc_cache_t cache, const char* cache_key, const char* url,
                         int64_t from_bytes, int64_t to_bytes, int priority);
void mc_cancel_download(mc_cache_t cache, const char* cache_key);
```

### Invalidation

```c
void mc_invalidate(mc_cache_t cache, const char* cache_key);
int mc_invalidate_many(mc_cache_t cache, const char** cache_keys, int count);
int mc_invalidate_by_tag(mc_cache_t cache, const char* tag);
void mc_clear(mc_cache_t cache);

// mode: MC_INVALIDATE_HARD (what the plain functions do) or MC_INVALIDATE_SOFT
void mc_invalidate_mode(mc_cache_t cache, const char* cache_key, int mode);
int mc_invalidate_many_mode(mc_cache_t cache, const char** cache_keys, int count, int mode);
int mc_invalidate_by_tag_mode(mc_cache_t cache, const char* tag, int mode);
```

### Revalidation

```c
// status: MC_REVALIDATE_UPDATED | _NOT_MODIFIED | _FAILED | _UNSUPPORTED
typedef struct {
    int status;
    int64_t size_bytes;      // bytes now cached (UPDATED / NOT_MODIFIED)
    const char* uri;         // stored file, or "" when the bytes are not one file
    const char* error;       // NULL unless FAILED
    const char* error_code;  // NULL unless FAILED: "ENTRY_NOT_FOUND", "NO_SOURCE_URL", ...
    const char* reason;      // NULL unless UNSUPPORTED: "partial", "video", "composite", "member"
} mc_revalidate_result_t;

// Blocks until the fetch settles. Returns 0 and fills `out`, or -1 for a NULL
// handle, key or `out`. Strings are valid until the next mc_revalidate on the
// same thread.
int mc_revalidate(mc_cache_t cache, const char* cache_key, int force, mc_revalidate_result_t* out);
```

### Index

```c
int mc_list_all(mc_cache_t cache, mc_entry_t* entries, int max_entries);
int mc_entry_count(mc_cache_t cache);
int mc_get_entry(mc_cache_t cache, const char* cache_key, mc_entry_t* entry);  // O(1) single-entry lookup
```

### Stats / Metrics / Events

```c
mc_stats_t mc_get_stats(mc_cache_t cache);
mc_metrics_t mc_get_metrics(mc_cache_t cache);
int mc_on_event(mc_cache_t cache, int event_type, mc_event_callback_t cb, void* user_data);
void mc_remove_event(mc_cache_t cache, int listener_id);
```

### Connectivity / Retry

```c
// mc_config_t includes const char* retry_config_json and mc_connectivity_t connectivity.
typedef struct mc_connectivity* mc_connectivity_t;

mc_connectivity_t mc_create_connectivity_observer(void);   // starts online
void mc_destroy_connectivity_observer(mc_connectivity_t observer);
void mc_set_online(mc_connectivity_t observer, int online);
```

One observer holds one online flag, and every cache created with it reads
that flag: transport retries with `waitForReconnect` park while it reports
offline and resume when `mc_set_online(observer, 1)` arrives. Each cache keeps
its own reference, so destroying the observer only drops yours - a cache
created with it keeps the last state it was set to, and it is freed with the
last cache. Leave `connectivity` NULL to treat the device as always online.

```c
mc_connectivity_t net = mc_create_connectivity_observer();
config.connectivity = net;
mc_cache_t images = mc_create(&config);
mc_cache_t videos = mc_create(&video_config_with_same_net);

on_reachability_changed(bool up) { mc_set_online(net, up); }   // reaches both caches
```

### Storage pressure

```c
int64_t mc_check_storage_pressure(mc_cache_t cache, int64_t device_free_bytes, int signalled);
void mc_set_device_free_bytes_provider(mc_cache_t cache, int64_t (*provider)(void* ctx), void* ctx);
```

`mc_check_storage_pressure` with `device_free_bytes = -1` asks the provider.
The default provider is `std::filesystem::space` on `base_path`; a host whose
platform reports something better (iOS's "available for important usage",
say) installs its own. A negative answer means unknown and never counts as
pressure. The provider is called from `mc_check_storage_pressure` and the
background sweep, on any thread, so it must be thread-safe and must not call
back into the cache. NULL restores the default. See
[Storage Pressure Eviction](#storage-pressure-eviction) for thresholds and triggers.

### Extensions (`mediacache_ext.h`)

`mediacache_ext.h` (included by `mediacache.h`) is the model shared by
extensions written in C, or in any language that can export a C function:
Rust, Zig, Go via cgo, Dart FFI, Python cffi. Each extension kind - storage
adapter, index adapter, eviction policy, plugin, strategy, HTTP transport - is a vtable of
function pointers plus a `self` pointer you own. The core wraps the vtable in
the C++ interface a C++ implementation would subclass, so nothing downstream
can tell them apart. From Rust, the `mediacache` crate wraps every kind below
as a safe trait (see [Extensions in Rust](#extensions-in-rust)). From Dart on
desktop, `media_cache` wraps every kind but strategies as an abstract class
(see [Extensions in Dart](#extensions-in-dart)).

```c
int mc_ext_abi_version(void);       // the MC_EXT_ABI_VERSION the library was built with

typedef struct { const char* ptr; size_t len; } mc_str_t;   // UTF-8, never NUL-terminated

#define MC_EXT_DEFERS 0x1u          // vtable flag: methods may complete later

typedef struct mc_call mc_call_t;   // passed to every vtable method

// Results. Every value is copied.
void mc_call_set_int(mc_call_t* call, int64_t value);
void mc_call_set_bytes(mc_call_t* call, const void* data, size_t len);
void mc_call_push_str(mc_call_t* call, mc_str_t value);
void mc_call_push_pair(mc_call_t* call, mc_str_t first, mc_str_t second);
void mc_call_push_triple(mc_call_t* call, mc_str_t first, mc_str_t second, mc_str_t third);

// Finishing the call: exactly one of these, exactly once.
void mc_call_complete(mc_call_t* call, int status);   // MC_CALL_OK, _NOT_FOUND, _UNSUPPORTED
void mc_call_fail(mc_call_t* call, const char* error_code, const char* message);
```

Every vtable method returns `void` and receives an `mc_call_t*`. It reports
its result through the setters, then finishes the call with `mc_call_complete`
or `mc_call_fail`. After that the call belongs to the core again: setters on a
finished call are ignored, and the method must not touch it.

| Status | Meaning |
|---|---|
| `MC_CALL_OK` | Success. |
| `MC_CALL_NOT_FOUND` | The method's "absent" answer: no such key, a read miss. |
| `MC_CALL_FAILED` | Failure. Use `mc_call_fail`, which says why. |
| `MC_CALL_UNSUPPORTED` | Declined. The core does what it would if the method were missing. |

`mc_call_fail` takes an `MC_ERROR_*` code such as `MC_ERROR_STORAGE_ERROR`, or
`NULL` for `EXTENSION_FAILED`. The failure becomes an exception at the point
where a C++ implementation would have thrown. It's handled the same way, under
the same code: on a background thread it's logged and contained (see
[When an adapter, policy or plugin throws](#when-an-adapter-policy-or-plugin-throws)),
and at the C API it becomes `mc_last_error_code()`.

**Synchronous by default.** A method completes before it returns, and the core
carries on with no thread hop and no copy of its inputs. Inputs (keys, data,
buffers) are valid until the method returns. Returning without completing is a
bug: the operation fails with `EXTENSION_FAILED`, and
`extension.call_incomplete` is logged.

**Deferred completion.** A vtable with `MC_EXT_DEFERS` set may return first and
complete later, from any thread. That's the only option for a runtime that
can't answer synchronously on a foreign thread, such as Dart's
`NativeCallable.listener`. The core copies the inputs into the call, so they
stay valid until completion. It waits up to the registration's timeout, 30
seconds by default. On timeout the operation fails with `EXTENSION_TIMEOUT` and
`extension.call_timed_out` is logged. The call stays alive until you complete
it, so a late completion is safe, and ignored. The thread that will complete a
call must never be blocked inside a cache call that is waiting on it: that
deadlock looks exactly like a timeout.

**Threading.** Methods run on core threads: download workers, the index flush
thread, eviction and sync passes, and whichever thread called into the cache.
They must be thread-safe, must not unwind out of the function (a Rust panic, a
C++ exception), and must not call back into the cache that called them.

**ABI.** `MC_EXT_ABI_VERSION` changes only when the meaning of an existing
function or field changes. New functions, vtable methods and config fields
don't bump it. Each vtable starts with `struct_size`, and the core never reads
past the size you compiled against. A host built against a newer header than
the library it loads can compare `mc_ext_abi_version()` and refuse to start.

#### Vtables

Every vtable starts with the same fields, then the kind's methods:

```c
size_t struct_size;        // sizeof the vtable as you compiled it
uint32_t flags;            // MC_EXT_* bits
int64_t call_timeout_ms;   // MC_EXT_DEFERS only: 0 = 30 s, negative = wait forever
void (*destroy)(void* self);                             // optional
void (*attach)(void* self, const mc_ext_host_t* host);   // optional
```

`attach` runs once, before any other method, and hands over the host services
below. `destroy` runs once, when the last cache using the instance lets go, on
whichever thread that happens.

The core copies the vtable when it is registered or wrapped, so yours need not
outlive the call, and fields past `struct_size` read as NULL. A vtable the core
can't use is rejected outright rather than failing on first use. The
registration returns -1 (or the wrap returns NULL), `mc_last_error_code()` is
`CONFIG_ERROR`, and `extension.registration_rejected` is logged with one of
these reasons:

| `reason` | Meaning |
|---|---|
| `null-vtable` | No vtable was passed. |
| `struct-too-small` | `struct_size` doesn't cover the required methods. |
| `unknown-flags` / `unknown-caps` | A bit this library doesn't know. |
| `missing-method` | A required method is NULL; `message` names it. |
| `incomplete-cap` | A declared capability tier is missing a method; `message` names it. |
| `sync-only-method` | `MC_EXT_DEFERS` is set and a method that can't defer isn't NULL; `message` names it. |
| `sync-only-kind` | `MC_EXT_DEFERS` is set on a strategy, which must answer before `handle` returns. |
| `unknown-streaming` | A strategy's `streaming` isn't one of the `MC_STREAMING_*` values. |
| `empty-type-name` / `null-create` | Registration only. |
| `builtin-type` | A strategy registration claiming a built-in strategy's name. |

#### Host services

```c
typedef struct mc_ext_host mc_ext_host_t;   // valid from attach until destroy returns

int mc_ext_log_enabled(const mc_ext_host_t* host, int level);
// Emits through the owning cache's logger: the record carries its cacheId and
// reaches its sink. Prefix event names with your extension's name.
void mc_ext_log(const mc_ext_host_t* host, int level, const char* event,
                const mc_log_field_t* fields, int field_count);
// Storage adapters only: the path the cache's layout gives a physical key.
// Returns the full length (call again when >= out_size), or -1 for no path.
int64_t mc_ext_resolve_path(const mc_ext_host_t* host, mc_str_t key, char* out, size_t out_size);
```

#### Factories and instances

```c
// Builds one instance per cache, on the thread calling mc_create. config_json
// is the JSON object from the cache's *_config_json, with basePath added.
// Return 0 and set *out_self (NULL is allowed), or non-zero to fail mc_create
// with EXTENSION_FAILED.
typedef int (*mc_ext_create_fn)(void* factory_data, const char* config_json, void** out_self);
typedef void (*mc_ext_release_fn)(void* factory_data);

// mc_config_t fields: a wrapped instance wins over the *_type name.
mc_storage_adapter_t storage_adapter;
mc_index_adapter_t index_adapter;
// ...and for eviction, over eviction_policy_type, which wins over the
// eviction_policy enum.
mc_eviction_policy_t eviction_policy_instance;
```

A registration is selected by type name from every binding, exactly like a C++
factory. Registering a name again replaces it, and unregistering returns 1 if
something was removed; caches already created keep their instances. `release`
runs once on `factory_data` after the registration is removed or replaced and
every instance created from it is destroyed. It never runs at process exit,
when your runtime may already be gone.

A wrapped instance (`mc_*_wrap(vtable, self)`) is for one cache.
`mc_create` takes ownership of it whether or not it succeeds, and
`mc_*_release` disposes of one you end up not passing.

#### Storage adapters

```c
typedef struct {
    /* common header */
    // Required.
    void (*write_at)(void* self, mc_str_t key, int64_t offset, const uint8_t* data, size_t len,
                     mc_call_t* call);
    void (*read_at)(void* self, mc_str_t key, int64_t offset, uint8_t* dst, size_t len,
                    mc_call_t* call);
    void (*remove)(void* self, mc_str_t key, mc_call_t* call);
    // Optional.
    void (*size)(void* self, mc_str_t key, mc_call_t* call);
    void (*total_bytes)(void* self, mc_call_t* call);
    void (*file_path)(void* self, mc_str_t key, mc_call_t* call);
    void (*install_file)(void* self, mc_str_t key, mc_str_t src_path, int move, mc_call_t* call);
} mc_storage_adapter_vtable_t;

int mc_register_storage_adapter(const char* type_name, const mc_storage_adapter_vtable_t* vtable,
                                mc_ext_create_fn create, void* factory_data,
                                mc_ext_release_fn release);
int mc_unregister_storage_adapter(const char* type_name);
mc_storage_adapter_t mc_storage_adapter_wrap(const mc_storage_adapter_vtable_t* vtable, void* self);
void mc_storage_adapter_release(mc_storage_adapter_t adapter);
```

Keys are physical: `<cacheKey>`, or `<cacheKey>#seg<N>` for segmented video.
The core keeps all the range logic and treats each key as a random-access
blob. Every method is called with the cache's store lock held.

| Method | Answers |
|---|---|
| `write_at` | Writes at `offset`, growing the object. A gap left by writing past the end reads back as zeros. |
| `read_at` | `mc_call_set_int` with the count read, at most `len`, and 0 at or past the end. `MC_CALL_NOT_FOUND` for no such object. `MC_CALL_UNSUPPORTED` for bytes that can't be read back, which fails the read with `STORAGE_UNREADABLE`. |
| `remove` | Absent is not an error. |
| `size` / `total_bytes` | `mc_call_set_int`; `MC_CALL_NOT_FOUND` from `size` when absent. The core does not call either to size entries. |
| `file_path` | `mc_call_set_bytes` with a file holding exactly the object's bytes. Present means results can have files (the core may `mmap` it); `MC_CALL_NOT_FOUND` means this object has none. |
| `install_file` | Adopts `src_path`, moving it when `move` is non-zero: `mc_call_set_int` with its size. Absent or `MC_CALL_UNSUPPORTED` streams the file through `write_at` instead. |

#### Index adapters

```c
#define MC_INDEX_CAP_GRANULAR_CHUNKS 0x1u   // put_chunk, remove_chunk, remove_chunks, iterate_chunks
#define MC_INDEX_CAP_QUERY           0x2u   // eviction_candidates
#define MC_INDEX_CAP_ATOMIC          0x4u   // native atomic counters, for shared stats

typedef struct {
    /* common header */
    uint32_t caps;   // MC_INDEX_CAP_*
    // Required.
    void (*get_entry)(void* self, mc_str_t key, mc_call_t* call);
    void (*put_entry)(void* self, mc_str_t key, mc_str_t record, mc_call_t* call);
    void (*remove_entry)(void* self, mc_str_t key, mc_call_t* call);
    void (*iterate)(void* self, mc_call_t* call);
    void (*get_meta)(void* self, mc_call_t* call);
    void (*put_meta)(void* self, mc_str_t json, mc_call_t* call);
    // Optional.
    void (*replace_all)(void* self, const mc_str_t* keys, const mc_str_t* records, size_t count,
                        mc_call_t* call);
    void (*set_follows_external_writes)(void* self, int follows);
    // MC_INDEX_CAP_GRANULAR_CHUNKS.
    void (*put_chunk)(void* self, mc_str_t parent, mc_str_t chunk_id, mc_str_t record,
                      mc_call_t* call);
    void (*remove_chunk)(void* self, mc_str_t parent, mc_str_t chunk_id, mc_call_t* call);
    void (*remove_chunks)(void* self, mc_str_t parent, mc_call_t* call);
    void (*iterate_chunks)(void* self, mc_call_t* call);
    // MC_INDEX_CAP_QUERY.
    void (*eviction_candidates)(void* self, mc_index_query_t query, int count,
                                mc_index_filters_t filters, mc_call_t* call);
} mc_index_adapter_vtable_t;

// mc_register_index_adapter, mc_unregister_index_adapter, mc_index_adapter_wrap
// and mc_index_adapter_release mirror the storage functions.
```

Records are opaque strings: the core owns serialisation and the adapter never
parses them. Results that don't fit their method are failures with
`EXTENSION_FAILED`, never quietly misread.

| Method | Answers |
|---|---|
| `get_entry` / `get_meta` | `mc_call_set_bytes` with the record; `MC_CALL_NOT_FOUND` when absent. Completing OK with nothing set is a failure. |
| `iterate` | `mc_call_push_pair(key, record)` for every record. |
| `replace_all` | Stores exactly these records, dropping any others. NULL or `MC_CALL_UNSUPPORTED` makes the core put each record and remove the rest itself. |
| `iterate_chunks` | `mc_call_push_triple(parent, chunk_id, record)` for every chunk. |
| `eviction_candidates` | Up to `count` keys in eviction order, by `mc_call_push_str`. Pushing none makes the core rank in memory. |

#### Eviction policies

```c
typedef struct {
    mc_str_t key;
    mc_str_t url;            // empty for a chunk
    mc_str_t parent_key;     // non-empty for a chunk
    const mc_str_t* tags;
    size_t tag_count;
    int64_t total_size;      // -1 when unknown
    int64_t cached_bytes;
    int64_t created_at;      // epoch ms
    int64_t last_accessed_at;
    int64_t expires_at;      // 0 = no expiry
    int64_t access_count;
    double score;            // the decay score the bookkeeping maintains
    int pinned;
    int complete;
    int stale;
} mc_policy_entry_t;

typedef struct {             // the bookkeeping on_access may change
    double score;
    int64_t access_count;
    int64_t last_accessed_at;
} mc_policy_access_t;

typedef struct {
    /* common header */
    // Required.
    void (*eviction_candidates)(void* self, const mc_policy_entry_t* const* entries,
                                size_t entry_count, int count, mc_call_t* call);
    // Optional.
    void (*on_access)(void* self, const mc_policy_entry_t* entry, mc_policy_access_t* access,
                      int64_t now_ms);
    void (*query_descriptor)(void* self, mc_call_t* call);
} mc_eviction_policy_vtable_t;

int mc_register_eviction_policy(const char* type_name, const mc_eviction_policy_vtable_t* vtable,
                                mc_ext_create_fn create, void* factory_data,
                                mc_ext_release_fn release);
int mc_unregister_eviction_policy(const char* type_name);
int mc_has_eviction_policy_factory(const char* type_name);   // built-ins count
mc_eviction_policy_t mc_eviction_policy_wrap(const mc_eviction_policy_vtable_t* vtable, void* self);
// Any registered name - built-in, C or C++ - with a JSON object of scalars.
mc_eviction_policy_t mc_eviction_policy_create(const char* type_name, const char* config_json);
void mc_eviction_policy_release(mc_eviction_policy_t policy);

// mc_config_t: by name, with the factory's params; "decay" also reads
// decay_half_life_ms, size_weight and age_weight for keys the JSON lacks.
const char* eviction_policy_type;
const char* eviction_policy_config_json;
```

The core keeps the budget, the pass, pins, downloads in flight and plugin
vetoes. The policy only ranks what it's shown, and optionally keeps the
bookkeeping its ranking reads. The built-ins `"lru"`, `"lfu"` and `"decay"` are
registrations like any other, so naming one through `eviction_policy_type` or
`mc_eviction_policy_create`, or registering over it, works as for a custom
type. Unregistering an override brings the built-in back. An unknown
`eviction_policy_type` fails `mc_create` with `CONFIG_ERROR`.

| Method | Answers |
|---|---|
| `eviction_candidates` | Up to `count` keys, first to go first, by `mc_call_push_str`. `entries` is an array of pointers, so the struct can grow. Pushing none ends the pass with nothing evicted. More than `count`, or anything but keys, is a failure. |
| `on_access` | Runs on every hit with the index locked: adjust `access` and return. No call object, and a vtable with `MC_EXT_DEFERS` must leave it NULL (`sync-only-method`). NULL keeps the LRU bookkeeping. |
| `query_descriptor` | `mc_call_set_bytes` with `{"orderBy": "<column>", "ascending": true, "params": {...}}` - the `mc_index_query_t` a query-capable index ranks by. `MC_CALL_NOT_FOUND`, or NULL, ranks in memory. Malformed JSON is a failure. |

A candidate with a `parent_key` stands for one chunk of a chunk-evicted video,
under a key the core made up: push it back like any other key. A failing
method ends the pass the way a throwing C++ policy does, with
`eviction.failed` and `policy-threw`. Nothing is evicted, and the next pass
tries again.

#### Plugins

```c
// The request a hook is called for; valid until the hook's call completes.
typedef struct mc_plugin_ctx mc_plugin_ctx_t;
mc_str_t mc_plugin_ctx_url(const mc_plugin_ctx_t* ctx);
mc_str_t mc_plugin_ctx_cache_key(const mc_plugin_ctx_t* ctx);
int64_t mc_plugin_ctx_size(const mc_plugin_ctx_t* ctx);      // -1 outside read/write
// Copies [from, to) of the stored body into dst; a range past the end is cut
// short. -1 outside read/write, or once the call is over.
int64_t mc_plugin_ctx_read_range(const mc_plugin_ctx_t* ctx, int64_t from, int64_t to,
                                 uint8_t* dst);

typedef struct {
    /* common header */
    // All optional.
    void (*request_will_start)(void* self, const mc_plugin_ctx_t* ctx, mc_call_t* call);
    void (*cache_key_will_resolve)(void* self, const mc_plugin_ctx_t* ctx, mc_str_t key,
                                   mc_call_t* call);
    void (*cache_will_read)(void* self, const mc_plugin_ctx_t* ctx, mc_str_t file_path,
                            mc_call_t* call);
    void (*cache_will_write)(void* self, const mc_plugin_ctx_t* ctx, mc_str_t file_path,
                             mc_call_t* call);
    void (*cache_will_evict)(void* self, const mc_plugin_ctx_t* ctx, mc_str_t key,
                             mc_call_t* call);
    void (*handler_did_error)(void* self, const mc_plugin_ctx_t* ctx, mc_str_t error,
                              mc_call_t* call);
} mc_cache_plugin_vtable_t;

int mc_register_cache_plugin(const char* type_name, const mc_cache_plugin_vtable_t* vtable,
                             mc_ext_create_fn create, void* factory_data,
                             mc_ext_release_fn release);
int mc_unregister_cache_plugin(const char* type_name);
int mc_has_cache_plugin_factory(const char* type_name);     // C and C++ registrations
mc_cache_plugin_t mc_cache_plugin_wrap(const mc_cache_plugin_vtable_t* vtable, void* self);
// Any registered name - C or C++ - with a JSON object of scalars. NULL with
// CONFIG_ERROR for a name nothing is registered under.
mc_cache_plugin_t mc_cache_plugin_create(const char* type_name, const char* config_json);
void mc_cache_plugin_release(mc_cache_plugin_t plugin);

// mc_config_t: consumed by mc_create, even when it fails.
mc_cache_plugin_t* plugins;
int plugin_count;
```

A vtable may stop at the common header: it is a plugin that does nothing. A
hook's file path is empty when the storage adapter keeps no files, so read the
body through `mc_plugin_ctx_read_range` instead. The core holds no lock while a
hook runs, so every hook may defer with `MC_EXT_DEFERS`. A get that a hook
fails with `mc_call_fail` carries the hook's code in
`mc_get_result_t.error_code`.

| Hook | Answers |
|---|---|
| `request_will_start` | Complete OK to go on; fail to refuse the request. |
| `cache_key_will_resolve` | `mc_call_set_bytes` with the key to use. Completing without bytes keeps `key`, which is the previous plugin's answer. An empty key is a failure. |
| `cache_will_read` / `cache_will_write` | Complete OK to accept the body. Failing a read fails the get and leaves the entry cached; failing a write rejects the download. |
| `cache_will_evict` | `mc_call_set_int(call, 0)` keeps the entry. Anything else lets it go. Failing keeps it too, and is logged as `plugin.hook_failed`. |
| `handler_did_error` | `mc_call_set_bytes` with the key of a stored entry, which is served marked `from_fallback`. `MC_CALL_NOT_FOUND`, no bytes, or a key with nothing stored under it lets the next plugin try. When none answers, the failure stands. |

`MC_CALL_UNSUPPORTED` from any hook means "as if the hook were NULL". Any other
status a hook has no use for, such as `MC_CALL_NOT_FOUND` from
`request_will_start`, is a failure.

#### Strategy vtables

```c
#define MC_FRESHNESS_FRESH 0      // mc_handler_freshness
#define MC_FRESHNESS_STALE 1      // servable: stale-while-revalidate or must-revalidate
#define MC_FRESHNESS_EXPIRED 2
#define MC_FRESHNESS_MISSING 3

#define MC_STREAMING_CACHE_FIRST 0   // what range, streaming and segment requests do
#define MC_STREAMING_NETWORK_FIRST 1
#define MC_STREAMING_CACHE_ONLY 2
#define MC_STREAMING_NETWORK_ONLY 3

// One get's building blocks, and what they produce. Both valid for one
// handle() call, on its thread.
typedef struct mc_strategy_handler mc_strategy_handler_t;
typedef struct mc_strategy_result mc_strategy_result_t;

mc_str_t mc_handler_url(const mc_strategy_handler_t* handler);
mc_str_t mc_handler_cache_key(const mc_strategy_handler_t* handler);
int mc_handler_freshness(const mc_strategy_handler_t* handler);   // before the strategy ran
int mc_handler_entry(const mc_strategy_handler_t* handler, mc_policy_entry_t* out);  // 0: none

const mc_strategy_result_t* mc_handler_cache_match(mc_strategy_handler_t* handler, int accept_stale,
                                                   int accept_must_revalidate);   // NULL: miss
const mc_strategy_result_t* mc_handler_fetch_and_cache_put(mc_strategy_handler_t* handler,
                                                           int64_t deadline_ms);  // -1: none
const mc_strategy_result_t* mc_handler_fetch(mc_strategy_handler_t* handler);   // not stored
const mc_strategy_result_t* mc_handler_serve_stale(mc_strategy_handler_t* handler);  // NULL: no
int mc_handler_revalidate(mc_strategy_handler_t* handler);   // -1: could not start
const mc_strategy_result_t* mc_handler_miss(mc_strategy_handler_t* handler, const char* message);

int mc_strategy_result_ok(const mc_strategy_result_t* result);
mc_str_t mc_strategy_result_error(const mc_strategy_result_t* result);   // empty on success

typedef struct {
    /* common header */             // flags must be 0
    int streaming;                  // MC_STREAMING_*
    // Required. Returns a result `handler` produced during this call.
    const mc_strategy_result_t* (*handle)(void* self, mc_strategy_handler_t* handler);
} mc_cache_strategy_vtable_t;

// -1 for a built-in type, or a vtable it cannot honour.
int mc_register_cache_strategy(const char* type_name, const mc_cache_strategy_vtable_t* vtable,
                               mc_ext_create_fn create, void* factory_data,
                               mc_ext_release_fn release);
int mc_unregister_cache_strategy(const char* type_name);
int mc_has_cache_strategy_factory(const char* type_name);   // C and C++ registrations
```

A registered type is selected like any other: `mc_config_t.strategy`,
`mc_get_options_t.strategy` (with `strategy_config_json` for a one-off
instance), or a `strategies_json` descriptor, whose scalars reach `create` as
`config_json`. Strategies are registered by type only, with no
`mc_cache_strategy_wrap`, because entries persist the type that stored them.

| Block | Answers |
|---|---|
| `mc_handler_cache_match` | A hit: fresh entries always, stale-but-servable ones with `accept_stale`, unexpired must-revalidate ones with `accept_must_revalidate`. NULL on a miss. |
| `mc_handler_fetch_and_cache_put` | The fetched and stored entry, or a failed result. Past `deadline_ms` the failure is `DEADLINE_EXCEEDED` while the download goes on; calling it again waits for that same download. |
| `mc_handler_fetch` | The body without storing it, in memory as for a network-only get. |
| `mc_handler_serve_stale` | The stale-if-error copy after a failed fetch, or NULL when the rules say no. |
| `mc_handler_revalidate` | Starts a background conditional request; 0 once started. A failure to start is logged as `revalidate.failed` and returns -1. |
| `mc_handler_miss` | A failed result with `message` as its error - how a strategy refuses a request. |

`mc_handler_entry` fills an `mc_policy_entry_t`, the view eviction policies
get, whose strings are valid for the call. A block that throws inside the core
returns a failed result carrying the error; handing that result back fails the
get with the original error and code, as it would under a built-in strategy.

#### HTTP transports

```c
typedef struct { mc_str_t name, value; } mc_header_t;
typedef struct {
    mc_str_t url, method;
    const mc_header_t* headers; size_t header_count;
    int64_t connect_timeout_ms, stall_timeout_ms;   // 0 = the transport's default
} mc_http_request_t;
typedef struct mc_http_exchange mc_http_exchange_t;

void mc_http_headers(mc_http_exchange_t* ex, int status, const mc_header_t* headers, size_t n);
int  mc_http_body(mc_http_exchange_t* ex, const uint8_t* data, size_t len);  // nonzero = stop
void mc_http_complete(mc_http_exchange_t* ex, const char* error);           // exactly once

typedef struct {
    /* common header; flags must be 0, call_timeout_ms is unused */
    void (*start)(void* self, const mc_http_request_t* request, mc_http_exchange_t* ex);  // required
    void (*cancel)(void* self, mc_str_t url);                                            // optional
} mc_http_transport_vtable_t;

mc_http_transport_t mc_http_transport_wrap(const mc_http_transport_vtable_t* vtable, void* self);
void mc_http_transport_release(mc_http_transport_t transport);
```

A request is naturally asynchronous, so a transport gets an exchange to feed
rather than an `mc_call_t`: the status and headers once, the body in order,
then exactly one `mc_http_complete`. The request and its strings stay valid
until then, and every exchange function may be called from any thread -
including from inside `start`, for a client that blocks:

```c
static void start(void* self, const mc_http_request_t* req, mc_http_exchange_t* ex) {
    my_request_t* r = my_client_begin(self, req->url, req->method, req->headers,
                                      req->header_count, req->connect_timeout_ms);
    my_request_on_response(r, on_response, ex);   // calls mc_http_headers
    my_request_on_data(r, on_data, ex);           // calls mc_http_body; stop when nonzero
    my_request_on_done(r, on_done, ex);           // calls mc_http_complete(ex, error_or_NULL)
}
```

Complete with NULL whenever the response arrived whole, whatever its status:
a 404 is an answer, not a failure. An error string means the transfer itself
failed, and the core retries it under the transport lane of the retry policy.
`mc_http_body` returns nonzero once the request is cancelled; `cancel`, when
present, is called with the URL as well so a client can stop at once. Either
way, complete the exchange.

The core blocks a download worker on each exchange, so the thread that feeds
it must never be waiting on a cache call. A transport should enforce the
request's timeouts itself. As a backstop, one that sends nothing for the
connect plus stall timeout is abandoned: the fetch fails, `cancel` is called,
`extension.call_timed_out` is logged, and the late calls are ignored.

Unlike adapters and plugins, a transport is shared rather than consumed: each
cache created with the handle keeps its own reference, and `destroy` runs
when the last one goes.

<!-- docs:/platforms -->

---

## Building

<!-- docs:tabs -->

### C++ Core

```bash
cd native/libmediacache
mkdir build && cd build
cmake .. -DCMAKE_BUILD_TYPE=Release
make -j$(nproc)

# Or, from the repo root:
make test-cpp                 # configure, build, run the GTest suite
make build-desktop-example    # the reference C++ consumer + cURL backend
make verify-cpp-consumer      # install + build an out-of-tree consumer
```

### Rust

```bash
cd rust
cargo test                    # builds the core with CMake, then the crates' tests
cargo test --features curl    # with the bundled libcurl transport

# Or, from the repo root:
make test-rust
make gen-rust-bindings        # after changing mediacache.h or mediacache_ext.h
make check-rust-bindings      # fails while the committed bindings are stale
```

The bindgen output in `mediacache-sys/src/bindings.rs` is committed, so
building needs no libclang; only the two binding targets do. The CMake build
fetches nlohmann/json: set `FETCHCONTENT_SOURCE_DIR_NLOHMANN_JSON` to a local
checkout to build offline, or `MEDIACACHE_LIB_DIR` to link a prebuilt
`libmediacache.a` and skip CMake altogether.

### iOS (Swift Package)

```bash
cd examples/ios
xcodegen generate
xcodebuild -project MediaCacheDemo.xcodeproj \
  -scheme MediaCacheDemo \
  -destination 'platform=iOS Simulator,name=iPhone 16 Pro' \
  build
```

Or open `apple/MediaCacheKit/Package.swift` in Xcode directly.

### Android

```bash
cd examples/android
./gradlew :app:assembleDebug
```

### React Native

```bash
cd examples/rn
npm install

# iOS
cd ios && pod install && cd ..
npx react-native run-ios

# Android
npx react-native run-android
```

The native module (`media-cache-react-native`) wraps the Android (`media-cache-android`) and iOS (`MediaCacheKit`) SDKs via NativeModules. On iOS, the Podfile must include `MediaCacheKit` as a local pod dependency. The module is compatible with both old and new React Native architectures, on Hermes and JavaScriptCore.

The example app builds as new architecture on Hermes by default. To build and test another combination, pass `RN_ARCH=old` and/or `RN_JS_ENGINE=jsc` to the e2e targets:

```bash
make e2e-rn-android RN_ARCH=old                   # old architecture, Hermes
make e2e-rn-android RN_JS_ENGINE=jsc              # new architecture, JavaScriptCore
make e2e-rn-ios RN_ARCH=old RN_JS_ENGINE=jsc      # old architecture, JavaScriptCore
```

Android reads the flags in `.detoxrc.js` and iOS in the Podfile. `start-metro` reads `RN_JS_ENGINE` as well, because Metro produces different syntax for each engine, and it restarts a Metro already serving the other one. On iOS a variant's `pod install` rewrites the tracked `Podfile.lock`; the next default run writes it back.

Two things break only in a variant. Both are guarded in the normal suites, so you don't need a variant run to catch them:

- **Adding a method to the TurboModule spec** (`js/react-native/src/NativeMediaCache.ts`) has one extra step on Android: codegen only runs for the new architecture, so the old-arch base class (`android/src/oldarch/…/MediaCacheModuleSpec.kt`) has to declare the same surface itself. Run [`make gen-rn-oldarch-spec`](scripts/gen-rn-oldarch-spec.mjs) and commit the result; `make check-rn-oldarch-spec` and [a parity test](js/react-native/src/__tests__/oldarch-spec-parity.test.ts) in the normal suite fail if the two drift. A missing entry compiles cleanly in a new-arch build and fails only with `newArchEnabled=false`, as `'<name>' overrides nothing`.
- **Using `BigInt`, `atob` or `btoa` in `js/core`.** Android's JavaScriptCore has none of them. A `BigInt` literal fails the parse of the whole bundle, so every screen is blank; `atob` / `btoa` fail only on the path that calls them. [`engine-portability.test.ts`](js/core/src/__tests__/engine-portability.test.ts) rejects all three outside the browser-only service worker, and [`js/core/src/base64.ts`](js/core/src/base64.ts) is the engine-independent base64 to use instead.

### Flutter

```bash
cd examples/flutter
flutter pub get

# Android
flutter build apk --debug
flutter install

# iOS simulator
flutter build ios --simulator --debug
flutter install --device-id <simulator-id>
```

Desktop has a test suite of its own, which drives the real core over FFI:

```bash
make test-dart        # unit tests; the FFI tests skip themselves
make test-dart-ffi    # builds a shared core in native/libmediacache/build-shared, then runs test/ffi on it
```

`MEDIACACHE_LIBRARY_PATH` names the `libmediacache` the package loads on desktop,
in place of the one its platform plugin bundles. `test-dart-ffi` sets it, since
`flutter test` has no plugin bundling one.

The Flutter plugin (`media_cache`) delegates to the native Android and iOS SDKs via platform channels. On Android, `FlutterMediaCachePlugin` wraps `media-cache-android` which compiles `libmediacache` via CMake. On iOS, the plugin depends on `MediaCacheKit` via CocoaPods. The video player plugins (`media_cache_video_player_android` / `media_cache_video_player_avfoundation`) are forked from the official Flutter `video_player` with cache integration added.

### Ionic / Capacitor

```bash
cd js/capacitor
npm install
npm run build
```

The Capacitor plugin's Android module references `media-cache-android` as a project dependency. The iOS module depends on `MediaCacheKit` via CocoaPods. After `npx cap sync` in your Ionic app, both native SDKs are compiled alongside the plugin.

### Web (TypeScript)

```bash
pnpm install
pnpm build
```

Adding a subpath to `media-cache`'s `exports` map takes one more step: run [`make gen-subpath-stubs`](scripts/gen-subpath-stubs.mjs) and commit the directory it writes. `exports` is the only thing mapping `media-cache/react-native/hooks` onto a file in `dist/`, and a bundler that doesn't read `exports` looks for a path of that name instead - Metro does exactly that with `unstable_enablePackageExports` off, the default up to React Native 0.78 / Expo SDK 52. Each subpath therefore also ships a directory containing nothing but a `package.json` pointing `main`/`module`/`react-native`/`types` back into `dist/`, which legacy resolvers follow and `exports`-aware ones never look at. `make check-subpath-stubs` and [a test](js/core/src/__tests__/subpath-stubs.test.ts) in the normal suite fail if a subpath has no directory, if a shim points at a file that isn't there, or if one is missing from `files` and would be left out of the tarball. They're committed rather than built because turbo only caches `dist/`.

<!-- docs:/tabs -->

### Bridge modules

The thin native layers between each framework and the SDK - the React Native,
Capacitor and Flutter plugins - have no compiler of their own. `make build-aar`
builds the Android SDK module, `make build-xcframework` builds the Apple one,
and neither touches the bridges: their only compiler is a demo app. A bridge
can therefore stay broken for as long as nobody builds one.

These targets compile the bridges and nothing else - no app, no emulator, no
test run. They build the packed copy each demo app installs, which is what a
downstream consumer compiles, so the install step is part of the target.

```bash
make build-bridges           # everything below
make build-bridges-android   # Kotlin:       RN + Capacitor + Flutter
make build-bridges-ios       # ObjC++/Swift: same three
make build-bridges-web       # TypeScript:   RN + Capacitor

# Or one at a time:
make build-bridge-rn-android
make build-bridge-capacitor-ios
```

The Dart half of the Flutter bridge needs no target here - every `flutter test`
or `flutter build` compiles it.

---

## Testing

Every suite runs through the repo-root `Makefile` - it builds whatever the
suite needs first (AAR, XCFramework, packed tarballs, tester plugins), boots
the emulator/simulator if one isn't running, and starts the fixture server.

The repo ships **five runnable tester apps** under `examples/` - `rn` (React
Native), `flutter`, `ionic` (Capacitor), `ios` (SwiftUI), and `android`
(Compose). The e2e suites below drive
them, but they're equally useful as interactive playgrounds: each has
screens for gets, streaming video, eviction, events, and plugins that you
can poke at on a simulator/emulator while reading the code.

### Test suites

| Suite | Tool | Target | Covers |
|-------|------|--------|--------|
| JS unit + integration | vitest | `make test-js` | JS core, framework bindings, state-adapter integration tests against the **real** Redux / Zustand / MobX / Vuex / Pinia libraries |
| JS browser e2e | Playwright | `make test-js-e2e` | `js/core` in real Chromium - SW serving, MSE streaming, storage adapters |
| C++ core | GTest (ctest) | `make test-cpp` | `libmediacache` unit tests |
| iOS / macOS SDK | `swift test` | `make e2e-native-ios` | `MediaCacheKit` (Swift + embedded C++); `make e2e-ios-playback` runs the real-decode AVPlayer suite |
| Android SDK | instrumented (connected) tests | `make e2e-native-android` | `media-cache-android` on an emulator, consumed as an AAR from mavenLocal; `make e2e-android-playback` runs the real-decode ExoPlayer suite |
| React Native e2e | Detox | `make e2e-rn-android` / `e2e-rn-ios` | the RN tester app end-to-end, incl. the JSI fast paths and C++-store state sync |
| Flutter e2e | `integration_test` | `make e2e-flutter-android` / `e2e-flutter-ios` | cache, plugins, eviction policies, SQLite adapter, video playback |
| Ionic / Capacitor e2e | Maestro | `make e2e-ionic-android` / `e2e-ionic-ios` | the Ionic tester app driving the same op-id table as Detox |
| Web runtimes e2e | Playwright | `make e2e-rn-web` / `e2e-ionic-web` | RN-Web (expo export) and Capacitor Web (vite) - same ops/assertions as the native e2e |

Aggregates: `make test-unit` (JS + JS-e2e + C++), `make e2e-android` /
`e2e-ios` / `e2e-web` (per-platform sweeps), `make e2e-all`, and
`make test-all` (unit + Android + iOS; continue-on-fail with a summary).

Coverage: `make coverage-js` (vitest + v8), `make coverage-cpp`
(gcov + lcov), `make coverage-swift` (llvm-cov), or `make coverage` for all
three merged into one HTML report at `coverage/html/index.html`.

### Fixture server

E2E suites fetch from a local Node server on **:4567** (TTL / ETag endpoints
plus ~14 MB of synthetic video fixtures generated by
`scripts/generate_test_media.sh` - requires **ffmpeg**). Targets that need it
depend on it automatically; `make start-test-server` / `make stop-test-server`
manage it manually. Android emulators reach it via `10.0.2.2:4567`.

### Devices, knobs & logs

- Defaults: Android AVD `Pixel_9_Pro`, iOS simulator `iPhone 16 Pro` - both
  auto-booted when absent. Both are standard env vars (defaults live at the
  top of the `Makefile`) - point them at your own devices:
  `AVD_NAME=My_AVD IOS_SIMULATOR="iPhone 15" make e2e-rn-android`.
- `HEADLESS=1 make e2e-rn-android` runs the emulator CI-style (no window,
  software GPU); `VERBOSE_EMULATOR=1` streams `emulator.log` while booting.
- Noisy build phases (Gradle, `pod install`, `cap sync`, Vite) are wrapped
  by `scripts/quiet-build.sh`: stdout shows a compact ✓/✗ line and the full
  log lands in `.build-logs/<step>.log` (on failure the tail is dumped
  inline). Test runners keep their live output.
- `make reset-rn-metro` clears the RN tester app's Metro, watchman and
  file-map caches; `make clean` wipes every build cache of this repo (C++, Pods,
  Gradle, Flutter, Metro, DerivedData, local CocoaPods repo, and our own
  `dev.mediacache` artifacts in `~/.m2` so `build-aar` really does rebuild).
- Both stay inside this repo's own state. `examples/rn/metro.config.js` points
  Metro's transform and file-map caches at `examples/rn/.metro-cache` rather
  than the `$TMPDIR/metro-cache` that every React Native project on the machine
  shares, and DerivedData is matched by the workspace each build came from
  (`scripts/clean_derived_data.sh`) rather than by name - `Runner-*` and `App-*`
  are what Flutter and Capacitor call every app they generate, not just ours.
- `make clean-all` is the escape hatch for when the stale cache turns out to be
  a shared one. It runs `clean` and then clears the machine-wide counterparts:

| Cleared by `clean-all` and not by `clean` | Who else pays for it |
|------------------------------------------|----------------------|
| All Xcode DerivedData, plus `ModuleCache.noindex` and friends | Every Xcode project rebuilds cold |
| `$TMPDIR/metro-cache`, `$TMPDIR/metro-file-map-*` | Every other RN project re-transforms its bundle |
| Every watchman watch (`watch-del-all`) | Watches re-establish on the next start |
| `~/Library/Caches/CocoaPods`, downloaded specs included | Every CocoaPods project re-downloads pods and specs |
| `~/.gradle/caches` | Every Gradle project re-downloads its dependencies |

  Nothing there survives only in a cache, so the cost is time rather than data.
  It prints the sizes and asks before deleting anything - `make clean` included,
  so declining leaves the machine untouched. `YES=1 make clean-all` skips the
  prompt, and `make clean-all ARGS=--dry-run` prints the sweep without running
  it. `~/.m2/repository` stays out of even this: it also holds artifacts someone
  installed from a working copy, which no build here can reproduce.

### Prerequisites

What you need depends on how deep into the matrix you go:

| Scope | Requirements |
|-------|--------------|
| JS unit tests | Node + pnpm |
| JS browser e2e | + Playwright browsers (`pnpm exec playwright install`) |
| C++ core | CMake + a C++17 toolchain (GTest is fetched by CMake) |
| Fixtures / any e2e | ffmpeg + ffprobe (`brew install ffmpeg`) |
| iOS / macOS | Xcode + an iPhone simulator; CocoaPods |
| Android | Android SDK + NDK, `ANDROID_HOME`, an AVD named `Pixel_9_Pro` |
| RN e2e | Detox (dev dependency of `test-app-rn`) + the platform toolchains |
| Ionic e2e | Maestro CLI |
| Flutter | Flutter SDK |
| Coverage reports | lcov + genhtml (`brew install lcov`) |
| Installing the RN / Ionic / Flutter test apps | the **local registries** below |

The RN, Ionic, and Flutter e2e targets install their test apps **by package
name from local registries** - exactly like a public consumer would - so they
need **Verdaccio** (local npm, auto-started via `npx`), **unpub** (local
pub.dev), and **MongoDB** (unpub's metadata store,
`brew install mongodb-community`). The `install-test-app-*` targets boot and
publish to them automatically; the full model - daemons, force republish,
`.npmrc` / `PUB_HOSTED_URL` wiring - is documented under
[Local publish](#local-publish-the-dev-loop-equivalent-of-public-publish).

---

## Packaging & Distribution

MediaCache ships **the same SDK artifacts** in dev and in prod - the only thing that changes between "working in this repo" and "installed from a published registry" is **where the artifact is resolved from**. No SDK consumer builds from source, there are no vendored symlinks in consumer apps, and there are no bundled copies of native binaries inside the npm packages. That means the dev loop mirrors the future public install flow 1:1, and the tester apps under `examples/` are the reference implementations for each framework.

The one deliberate exception is the C++ core on its own: pure-C++ projects have no registry to install from, so they consume `native/libmediacache` as source from a git tag via CMake. That channel is documented under [Consuming the C++ core](#consuming-the-c-core) and is independent of everything below.

### Artifacts produced

Running `make build-sdks` (or any `make e2e-*` which depends on it) produces four canonical artifacts:

| SDK | Artifact | Module/import name |
|-----|----------|--------------------|
| Android core | `media-cache-<version>.aar` (+ Maven POM with `prefab` publish config) | `dev.mediacache:media-cache` |
| iOS C++/ObjC++ layer | `CMediaCache.xcframework` (device + simulator) | `CMediaCache` (CocoaPods / SwiftPM binaryTarget) |
| iOS Swift layer | `MediaCacheKit.xcframework` (depends on `CMediaCache`) | `MediaCacheKit` (CocoaPods / SwiftPM binaryTarget) |
| JS core & framework wrappers | `media-cache-*.tgz` (tsup → CJS + ESM) | `media-cache`, `media-cache-react-native`, `media-cache-capacitor`, `media_cache` |

The C++ headers that user-authored plugins / eviction policies need (`<mediacache/cache_plugin.h>`, `<mediacache/eviction_policy.h>`, `<mediacache/scalar_config.h>`, …) are **bundled inside the AAR (via `prefab`) and inside `CMediaCache.xcframework/Headers/`**, so consumer apps can `#include` them without a separate header-only package.

<!-- docs:id local-registry-dev-workflow -->
### Dev workflow: local registries for every layer

When building from this repo, every package is published to a per-user local registry that the matching ecosystem tool consumes transparently:

| Layer | Local registry | Where it lives on disk | Daemon? |
|-------|----------------|------------------------|---------|
| Android AAR | `mavenLocal()` | `~/.m2/repository/dev/mediacache/media-cache/<v>/` | no (file-system) |
| iOS XCFrameworks | local **CocoaPods spec repo** | `~/.cocoapods/repos/media-cache-local/` | no (file-system) |
| SwiftPM | path-based binaryTarget | `dist/{CMediaCache,MediaCacheKit}.xcframework` | no (file-system) |
| JS packages | **Verdaccio** local npm registry | `.local-registries/verdaccio/storage/` | yes - `make verdaccio-{start,stop,status}` |
| Flutter packages | **unpub** local pub registry | `.local-registries/unpub/` | yes - `make unpub-{start,stop,status}` |

The full local-publish flow is `make publish-local` (boots daemons + publishes everything). See [Local publish](#local-publish-the-dev-loop-equivalent-of-public-publish) below for the complete model.

A tester-app Podfile in this repo therefore looks like this - no file paths, no relative references:

```ruby
# examples/rn/ios/Podfile
source 'https://cdn.cocoapods.org/'
source File.expand_path(ENV['COCOAPODS_LOCAL_REPO'] || '~/.cocoapods/repos/media-cache-local')

target 'MediaCacheDemo' do
  use_expo_modules!
  pod 'media-cache-react-native', '~> 0.1'
  pod 'DemoPlugins', :path => '..'   # tester-only C++ plugin sources
end
```

and the Android side just adds `mavenLocal()` to its repositories block:

```gradle
// test-app-*/android/build.gradle
allprojects {
    repositories {
        mavenLocal()                // ← resolves media-cache-android from ~/.m2
        google()
        mavenCentral()
    }
}
```

That's the **only** difference between dev resolution and published resolution - swap `mavenLocal()` for `mavenCentral()`, and the `ENV['COCOAPODS_LOCAL_REPO']` source for `'https://cdn.cocoapods.org/'`. Nothing else in the tester apps' configuration changes.

### How it will be published

At ship time, the same artifacts are pushed to public registries:

| SDK | Public registry | Consumer-facing install |
|-----|-----------------|-------------------------|
| `media-cache` (JS core) | npm | `npm install media-cache` |
| `media-cache-react-native` | npm + CocoaPods Trunk (iOS source-form podspec references `CMediaCache` + `MediaCacheKit`) + Maven Central (transitive `media-cache-android`) | `npm install media-cache-react-native` → `pod install` + Gradle sync pull native SDKs transitively. Add `media-cache` only for the JS engine (React Native Web, or a web target alongside native) |
| `media-cache-capacitor` | npm + CocoaPods Trunk + Maven Central | `npm install media-cache media-cache-capacitor && npx cap sync` |
| `media_cache` | pub.dev (metadata + iOS podspec embedded) + Maven Central (transitive) | `flutter pub add media_cache` |
| `media_cache_video_player` (federated) | pub.dev - app-facing API + 2 implementation packages (`_android` + `_avfoundation`) | `flutter pub add media_cache_video_player` (impls pulled in transitively) |
| `media-cache-android` | Maven Central (`dev.mediacache:media-cache`) | `implementation 'dev.mediacache:media-cache:<v>'` |
| `CMediaCache` / `MediaCacheKit` | CocoaPods Trunk + SwiftPM (binaryTarget to GitHub Release zip) | `pod 'MediaCacheKit'` / SPM URL |

**The npm package never bundles the native SDKs.** The iOS / Android SDKs are resolved by CocoaPods / Gradle from their respective registries at install time. This keeps the JS package small, honours Apple / Google's guidance against redistributing prebuilt third-party binaries inside app bundles, and makes version upgrades work like every other hybrid framework the community is used to.

### SwiftPM consumer install

Public SwiftPM consumers add `media-cache` like any other Swift package - pointing at the repo URL, not a subfolder:

```swift
// Package.swift
dependencies: [
    .package(url: "https://github.com/MediaCacheDev/media-cache", from: "1.0.0"),
],
targets: [
    .target(
        name: "YourApp",
        dependencies: [
            .product(name: "MediaCacheKit", package: "media-cache"),
        ]
    ),
]
```

Or via Xcode → File → Add Package Dependencies → `https://github.com/MediaCacheDev/media-cache`.

The root `/Package.swift` exposes both xcframeworks as `.binaryTarget(url:, checksum:)` entries hosted on the matching `v<X>` GitHub Release. `MediaCacheKit` is the default consumer entry and pulls `CMediaCache` transitively; the standalone `CMediaCache` library is exposed for plugin authors writing C++ `IEvictionPolicy` / `CachePlugin` subclasses against `<CMediaCache/mediacache/*.h>`.

For in-repo development (and the `test-app-ios` tester) the source-form manifest at `MediaCacheKit/Package.swift` is still the source of truth - that's where contributors run `swift test` and where the Swift API itself is defined. Only the *root* manifest does the binaryTarget redirect.

### CocoaPods consumer install

Public CocoaPods consumers add the pod the standard way - no `:path =>` or `:podspec =>` overrides, no extra source line. Trunk's central index resolves the spec on `pod install`:

```ruby
# Podfile
platform :ios, '15.0'
target 'YourApp' do
  use_frameworks!
  pod 'MediaCacheKit', '~> 1.0'
  # CMediaCache is a transitive dep of MediaCacheKit and pulled in
  # automatically - only declare it directly if you're writing
  # C++ `IEvictionPolicy` / `CachePlugin` subclasses against the
  # `<CMediaCache/mediacache/*.h>` headers.
end
```

Then the usual:

```bash
pod install
open YourApp.xcworkspace
```

Both `CMediaCache.podspec` and `MediaCacheKit.podspec` are pushed to CocoaPods Trunk by `make publish-pods` on every release. The trunk-shape podspecs (in `dist/podspecs/`) carry `s.vendored_frameworks` + `s.source = { :http => '…/v<X>/<artifact>.xcframework.zip', :sha256 => '…' }` - so consumers download the pre-built xcframework directly from the matching GitHub Release, identical artefact to what SwiftPM consumers receive. No source compilation, no Xcode workspace surgery.

### SwiftPM vs CocoaPods: which should I use?

Both install paths resolve to the **same xcframework binaries** hosted on GitHub Releases - pick whichever fits your project:

| | **SwiftPM** | **CocoaPods** |
|---|---|---|
| **Tooling** | Built into Xcode 11+ - no extra install | `gem install cocoapods` (Ruby) |
| **Manifest** | `Package.swift` (Swift code) | `Podfile` + `*.podspec` (Ruby DSL) |
| **Discovery** | Git URL (`https://github.com/MediaCacheDev/media-cache`) | Trunk index (`pod 'MediaCacheKit'`) |
| **Workspace** | None - adds to your `.xcodeproj` directly | Generates `*.xcworkspace` (you open this, not the `.xcodeproj`) |
| **Hooks / install scripts** | Not supported | `prepare_command`, `script_phases` |
| **Best fit** | New apps, all-Swift codebases, Xcode-first workflows | Legacy/mixed apps already using Pods, RN/Flutter/Capacitor wrappers |

Modern greenfield projects tend to prefer SwiftPM (no extra tool, native Xcode integration). Existing apps with a Podfile usually stay on CocoaPods to keep one tool. We publish to **both** every release so neither half of the ecosystem is locked out - there's no preferred channel from media-cache's side.

Cross-platform consumers don't see this choice: React Native, Capacitor, and Flutter all route their iOS dependency layer through CocoaPods (it integrates better with their generated Xcode projects), so installing `media-cache-react-native` / `media-cache-capacitor` / `media_cache` automatically pulls in the CocoaPods variant of `MediaCacheKit` + `CMediaCache`. Consumers writing pure-Swift iOS apps pick whichever channel they prefer.

### Versioning model: `versions.env`

A media-cache release pushes to **five public registries** (SwiftPM, CocoaPods Trunk, Maven Central, npm, pub.dev). Each registry reads its version from a different file (`Package.swift`, `*.podspec`, `build.gradle`, `package.json`, `pubspec.yaml`). To make per-package version control sane, the repo has **one source-of-truth file** at `/versions.env`:

```bash
# versions.env
MEDIA_CACHE_JS_VERSION=1.0.0                            # media-cache (npm)
MEDIA_CACHE_RN_VERSION=1.0.0                            # media-cache-react-native (npm + CocoaPods)
MEDIA_CACHE_CAPACITOR_VERSION=1.0.0                     # media-cache-capacitor (npm + CocoaPods)
MEDIA_CACHE_NATIVE_VERSION=1.0.0                        # CMediaCache + MediaCacheKit + media-cache-android (lockstep)
MEDIA_CACHE_FLUTTER_VERSION=1.0.0                       # media_cache (pub.dev)
MEDIA_CACHE_VIDEO_PLAYER_VERSION=2.0.0                  # media_cache_video_player (pub.dev)
MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION=0.1.0          # media_cache_video_player_android (pub.dev)
MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION=0.1.0     # media_cache_video_player_avfoundation (pub.dev)
```

The dev decides which package moves and by how much - edit `versions.env`, then run:

```bash
make bump-versions                       # propagate versions.env → derived files
make bump-versions ARGS=--check          # CI guard: exit non-zero if any derived file drifted
make bump-versions ARGS=--dry-run        # show diffs without writing
```

`scripts/bump_versions.sh` is the **only** writer of the derived files (Package.swift, the 4 podspecs, media-cache-android/build.gradle, the 4 pubspec.yamls, the 3 package.jsons, Makefile). Hand-edits to those files get clobbered on the next bump - they are derived state, not authority.

### Cutting a public release

Three setup-once concerns govern who can publish:

| Registry | One-time setup | Per-release auth |
|----------|----------------|------------------|
| **SwiftPM** | `gh auth login` (the GitHub CLI authenticates against your account; the SDK ships as a binary `.zip` attached to a tagged GitHub Release). | None - the `gh` session token covers the lifetime of the publish. |
| **CocoaPods Trunk** | `pod trunk register your-email@example.com 'Your Name' --description=laptop` once; click the email confirmation link. Writes a session token to `~/.netrc`. | None - Trunk session is long-lived. Verify with `pod trunk me`. |
| **Maven Central** | (1) Create a Sonatype Central Portal account at [central.sonatype.com](https://central.sonatype.com); (2) verify the `dev.mediacache` namespace via DNS TXT record on `mediacache.com`; (3) generate a User Token (publisher username/password); (4) generate a GPG key, upload to `keys.openpgp.org`, set `ORG_GRADLE_PROJECT_signingInMemoryKey` + …`Password`. Full walkthrough at the top of `scripts/publish_maven.sh`. | Env vars `ORG_GRADLE_PROJECT_mavenCentralUsername` + `…Password` + signing key in scope. |
| **npm** | `npm login` once on this machine (or set `NPM_TOKEN` env var with a granular automation token). Recommend enabling 2FA in `auth-only` mode so automation tokens skip OTP prompts. | None for `npm login`; for token, env var visible to the shell. |
| **pub.dev** | `dart pub login` once - opens a browser, signs in via Google OAuth, writes a refresh token to `~/Library/Application Support/dart/pub-credentials.json`. The first publisher of a brand-new package becomes its owner. | None - refresh token is persistent. |

Once those are set, edit `versions.env`, commit the diff, and the umbrella target runs the whole pipeline:

```bash
# 1. Edit versions.env in your editor.
# 2. Apply + verify:
make bump-versions
git diff                  # sanity check the propagation
git add . && git commit -m "release: bump versions"

# 3. Publish to all five public registries.
make publish              # SwiftPM → CocoaPods → Maven → npm → pub.dev
```

For partial republishes (a single registry failed, or you want to ship a JS-only patch), use the per-registry targets - each one is idempotent (re-running an already-published version is a no-op):

```bash
make publish-spm     # SwiftPM only - bumps + tags + GH Release
make publish-pods    # CocoaPods Trunk - 4 podspecs in dep order
make publish-maven   # Maven Central - Vanniktech plugin
make publish-npm     # npm - 3 packages in dep order
make publish-pub     # pub.dev - 4 Flutter packages in dep order
```

Pass extra flags via `ARGS=`:

```bash
make publish-spm   ARGS=--dry-run    # write checksums, don't tag/push
make publish-spm   ARGS=--no-push    # local commit + tag only (review then push)
make publish-spm   ARGS=--rebuild    # force fresh xcframework build
make publish-pods  ARGS="--skip MediaCacheCapacitor"
make publish-maven ARGS=--no-wait    # don't poll Central index after publish
make publish-npm   ARGS="--tag next"
make publish-pub   ARGS=--dry-run    # validate every pubspec without uploading
```

#### What each script does, in order

**`publish_release.sh` (SwiftPM)** - runs first because the others depend on the GitHub Release tag being live:

1. **Pre-flight** - working tree clean, on the release branch (default `main`), `swift` + `gh` CLIs present, `gh` authenticated, no `v$VERSION` tag exists locally or on origin.
2. **Bump versions** - delegates to `scripts/bump_versions.sh` which writes the new SemVer into ~10 files across SwiftPM, CocoaPods, Gradle, Flutter, npm, and the Makefile (idempotent - re-runs cleanly).
3. **Build** - `make build-xcframework` if `dist/{CMediaCache,MediaCacheKit}.xcframework.zip` are missing or `--rebuild` was passed.
4. **Checksums** - `swift package compute-checksum <zip>` for each xcframework. **This is not the same as `shasum -a 256`** - SwiftPM hashes the *zip's payload*, not the zip envelope, so timestamp drift between rebuilds doesn't change the value. Anything else produces a checksum SwiftPM rejects with "checksum mismatch" at resolve time.
5. **Template** - rewrite the two checksum constants in `/Package.swift` in-place (the version was bumped in step 2).
6. **Validate** - `swift package describe --type json` to confirm the manifest still parses.
7. **Commit + tag** - `chore(release): v<X>` commit covering all bumped files; annotated tag (signed if `git config user.signingkey` is set, unsigned otherwise).
8. **Push + Release** - `git push origin <branch>` + `git push origin v<X>`, then `gh release create v<X> dist/CMediaCache.xcframework.zip dist/MediaCacheKit.xcframework.zip`. Release notes are auto-extracted from `CHANGELOG.md` (the `## v<X>` block) if present, else fall back to a one-line placeholder; `GH_RELEASE_NOTES=path/to/notes.md` overrides.
9. **Smoke test** - generate a throw-away SwiftPM consumer in `/tmp`, depend on `exact: "<X>"`, and run `swift package resolve`. Catches checksum drift between the in-tree checksum and the uploaded zip immediately.

**`publish_pods.sh` (CocoaPods Trunk)** - pushes 4 podspecs:

1. Verifies `pod trunk me` succeeds (one-time `pod trunk register` setup).
2. Generates `dist/podspecs/{CMediaCache,MediaCacheKit}.podspec` from a template - these are the *trunk-shape* binary podspecs (`s.vendored_frameworks` + `s.source = { :http => 'https://github.com/.../v<X>/<artifact>.xcframework.zip', :sha256 => … }`). The source-form `MediaCacheKit/MediaCacheKit.podspec` is left untouched (still used by in-repo dev).
3. `pod spec lint` against each podspec locally (best-effort - source-form pods that depend on `MediaCacheKit` will fail lint at this stage because Trunk doesn't have v$VERSION yet; that's expected).
4. Pushes to Trunk in dep order with retry/backoff: `CMediaCache` → `MediaCacheKit` → `media-cache-react-native` / `MediaCacheCapacitor`. Trunk's CDN takes 30–120 s to propagate; the script polls between dependent pushes for the "Unable to find a specification for `<dep>`" error and retries.

`media_cache.podspec` is **not** pushed to Trunk - Flutter plugin podspecs ship inside the Dart package on pub.dev and are consumed by the Flutter plugin embedding mechanism (Flutter's `pub get` sets up a `:path` reference to the iOS bridge automatically when an iOS target builds). See `publish_pub.sh` for that path.

**`publish_maven.sh` (Maven Central via Sonatype Central Portal)** - single-artifact publish:

1. Verifies all four required env vars (`ORG_GRADLE_PROJECT_mavenCentralUsername` + `…Password` + `…signingInMemoryKey` + `…signingInMemoryKeyPassword`) are present.
2. Verifies Java 17+ is available (required by AGP 8.x and Vanniktech's plugin).
3. Runs `./gradlew :media-cache-android:publishAndReleaseToMavenCentral` - Vanniktech's all-in-one task that builds AAR + sources jar + javadoc jar, GPG-signs every artifact, creates a Sonatype deployment, uploads, waits for server-side validation (POM completeness, signatures, sources/javadoc presence - typical 30–120 s), and auto-promotes the deployment to Maven Central.
4. Polls `https://repo.maven.apache.org/maven2/dev/mediacache/media-cache/<v>/...` until the new version is visible on the Maven repo (typically <2 min after release). The Maven Central *search index* (`search.maven.org`) lags 15–60 min, but most consumers pull from the repo directly which is live immediately.

**`publish_npm.sh` (npm)** - runs after the natives because the JS packages reference the iOS pods + Android AAR via runtime install hooks; if a user `npm install`s before the natives are live, `pod install` / Gradle sync will 404. Sequencing npm after natives keeps a clean install path from the moment npm is updated.

1. Verifies `npm whoami` succeeds (skipped when targeting a custom registry like Verdaccio - local registries usually allow anonymous publishes).
2. Runs `pnpm install --frozen-lockfile=false` to refresh the workspace, then `pnpm run build` in `packages/media-cache` and `media-cache-capacitor` (the RN package ships `src/` directly - no build step).
3. Publishes in dep order: `media-cache` (no deps) first, then waits for it to be visible on the npm index, then publishes `media-cache-react-native` and `media-cache-capacitor` (both peerDep `media-cache`). Re-published versions are silently treated as success - partial-failure recovery is just "fix it and re-run".

The `--registry <url>` flag redirects the entire publish to a custom registry - used by `publish_local_npm.sh` to target Verdaccio, but you can also point it at any private npm registry your org runs.

**`publish_pub.sh` (pub.dev)** - publishes the four Flutter packages in federated-plugin dependency order:

1. Verifies `dart` CLI is available.
2. Re-aligns derived files with `versions.env` (idempotent re-bump).
3. Publishes in dep order: `media_cache` first (no deps), then `media_cache_video_player_android` + `media_cache_video_player_avfoundation` (federated implementations), then `media_cache_video_player` (depends on all three). `wait_for_pub_index` polls the registry between dependent publishes - pub.dev typically takes a few seconds to make a freshly-published version visible to the validator.

The `--hosted-url <url>` flag (or `PUB_HOSTED_URL` env var) redirects the publish to a custom registry - used by `publish_local_pub.sh` to target unpub.

<!-- docs:id local-publish -->
### Local publish: the dev-loop equivalent of public publish

Every public registry has a local-mirror counterpart so the dev loop can install **by package name** (not by tarball path) - exactly like a public consumer would. Test apps ship configured for the local mirrors:

| Public registry | Local mirror | Backing storage | Daemon |
|-----------------|--------------|-----------------|--------|
| **SwiftPM** | path-based `.binaryTarget` in `MediaCacheKit/Package.swift` | `dist/{CMediaCache,MediaCacheKit}.xcframework` | none (file-system) |
| **CocoaPods Trunk** | local CocoaPods spec repo | `~/.cocoapods/repos/media-cache-local/` | none (file-system) |
| **Maven Central** | `mavenLocal()` | `~/.m2/repository/` | none (file-system) |
| **npm** | **Verdaccio** (local npm registry) | `.local-registries/verdaccio/storage/` | `make verdaccio-{start,stop,status,restart,logs}` |
| **pub.dev** | **unpub** (local pub registry) | `.local-registries/unpub/` (tarballs) + MongoDB `dart_pub.packages` (metadata) | `make unpub-{start,stop,status,restart,logs}` + `make mongo-status` |

Once-only setup:

```bash
# Verdaccio comes via npx - no install needed; first run downloads it.

# unpub is started via a tiny in-repo wrapper (tools/unpub_local/) - no
# `dart pub global activate` needed. The wrapper passes
# `overrideUploaderEmail` to `unpub.App`, which short-circuits unpub's
# default Google OAuth check and lets us run fully offline. The first
# `make unpub-start` runs `dart pub get` + JIT-compiles a kernel
# snapshot (one-time, ~20 s); subsequent boots are instant.

# unpub still needs MongoDB for its metadata store:
brew tap mongodb/brew
brew install mongodb-community               # ~200 MB resident when running
brew services start mongodb-community        # daemonised; survives reboot

# Verify MongoDB is reachable (used by unpub):
make mongo-status
```

> **Why MongoDB?** unpub follows pub.dev's protocol exactly - package metadata in MongoDB, tarballs on the filesystem. There is no built-in filesystem-only mode. Stop MongoDB when you don't need it (`brew services stop mongodb-community`) to free the resident process; restart for the next dev session.

> **Why a wrapper around unpub?** unpub's bundled `bin/unpub.dart` validates every upload's bearer token by calling `oauth2.googleapis.com/tokeninfo` - making fully offline operation impossible and surfacing as a confusing `DetailedApiRequestError(status: 400)`. The fix is upstream-friendly: `unpub.App` exposes `overrideUploaderEmail`, but the bundled CLI doesn't. Our 30-line wrapper at `tools/unpub_local/bin/unpub_local.dart` re-uses the same App class with that flag set. No fork, no patched pub-cache.

<!-- docs:id local-republish-same-version -->
### Same-version republish: the dev-loop reality

The whole point of local registries is **iterating without bumping versions**. `make publish-local{,-npm,-pub}` defaults to **force mode**: it wipes the existing version from the local registry before publishing fresh. Edit code, run, see the change in your test app - no version dance.

| Registry | What "force" does | Triggered by |
|----------|-------------------|--------------|
| **Verdaccio (npm)** | `npm unpublish <pkg>@<ver> --force --registry=...` for each package, then publish | `make publish-local-npm` (default ON) |
| **unpub (pub.dev)** | Stop unpub → delete our four packages' documents from MongoDB `dart_pub.packages` and their tarballs → restart unpub → publish | `make publish-local-pub` (default ON) |
| **mavenLocal (Android AAR)** | `./gradlew publishToMavenLocal` overwrites by default - same-version semantics already correct | implicit (`make build-aar`) |
| **CocoaPods local spec repo** | Filesystem overwrite - same-version semantics already correct | implicit (`make build-xcframework`) |
| **SwiftPM** | In-repo `dist/*.xcframework` is rebuilt in-place - same-version semantics already correct | implicit (`make build-xcframework`) |

Force mode only ever removes the packages it is about to publish, by name - including on the unpub side, which used to drop the whole `packages` collection and wipe the tarball directory on every publish, taking any other package you host locally with it. `--skip <pkg>` therefore keeps that package *in* the registry as well as out of the publish, since nothing would put it back. `--dry-run` describes the removal instead of performing it (it used to unpublish for real and then do a dry publish).

On the npm side, whether a version is there is settled by asking the registry (`GET /<pkg>/<version>`, 200 or 404) rather than by running `npm unpublish` and reading failure as absence. Those are not the same thing, and treating them as one printed "not present (first publish)" over authentication errors. A version that *is* present and then refuses to be removed stops the run before the publish, because the alternative - publishing over a version the registry is still serving - reports success while your test app resolves the old tarball.

Pass `--no-force` to opt out of the wipe (rare - useful for verifying that the same-version idempotent branch in `publish_npm.sh` / `publish_pub.sh` runs in the local mirror flow):

```bash
make publish-local-npm ARGS=--no-force
make publish-local-pub ARGS=--no-force
```

Then the local-publish loop is a single command:

```bash
# Boot Verdaccio + unpub if not running, build everything, publish to all five local mirrors.
make publish-local

# Or individually:
make publish-local-npm     # → Verdaccio (auto-starts daemon)
make publish-local-pub     # → unpub     (auto-starts daemon)
make publish-local-maven   # alias to `build-aar`        (writes to ~/.m2/repository)
make publish-local-pods    # alias to `build-xcframework` (writes to ~/.cocoapods/repos/media-cache-local)
make publish-local-spm     # no-op - Package.swift already references in-repo dist/
```

Test apps then install by name - **identical** to a public consumer's install:

```bash
# RN test app - picks up media-cache + media-cache-react-native from Verdaccio.
make install-test-app-rn

# Capacitor / Ionic test app - picks up media-cache + media-cache-capacitor from Verdaccio.
make install-test-app-ionic

# Flutter test app - picks up media_cache + media_cache_video_player from unpub.
make install-test-app-flutter

# All three at once:
make install-test-apps
```

The test apps' `package.json` / `pubspec.yaml` look exactly like a public consumer's:

```json
// test-app-rn/package.json
"dependencies": {
  "media-cache": "^1.0.0",
  "media-cache-react-native": "^1.0.0",
  ...
}
```

```yaml
# test-app-flutter/pubspec.yaml
dependencies:
  media_cache: ^1.0.0
  media_cache_video_player: ^2.11.1
  ...
```

The redirect to local registries happens via standard ecosystem mechanisms:
- **npm** - `test-app-{rn,ionic}/.npmrc` sets `registry=http://localhost:4873/` (Verdaccio proxies to npmjs.org for any package not in the local store, so public packages still resolve transparently).
- **pub.dev** - `make install-test-app-flutter` runs `flutter pub get` with `PUB_HOSTED_URL=http://localhost:4000` (unpub proxies to pub.dev for upstream packages it doesn't have).

**Resetting local registries** - `make publish-local` already handles same-version republishes via force mode (above). Reach for the deeper reset only if force mode failed mid-run, or before reproducing a clean-install bug:

```bash
make clean-local-registries                 # remove this repo's packages from both registries
make clean-local-registries ARGS=--dry-run  # print what that would remove, remove nothing
make publish-local                          # republish everything fresh
```

The reset takes out **only this repo's packages** - the names in `js/*/package.json` and `dart/*/pubspec.yaml`, plus the ones we published under before the rename. Both registries are shared, so a `rm -rf` of their storage would take far more with it than ours:

| Left alone | Why it matters |
| --- | --- |
| Verdaccio's proxied npm cache (`@babel`, `@expo`, …) | Hundreds of upstream tarballs sit in the same storage directory. Losing them costs you a cold, slow `npm install` on the next run. |
| Any other package you host in Verdaccio | It is your local registry; nothing says it may only hold ours. |
| `verdaccio/htpasswd` | The registry's user accounts. |
| `secret` in `storage/.verdaccio-db.json` | Signs every token this registry has issued. Delete the file and unrelated `npm` tokens stop working, so the file is edited - our names come out of `list`, the secret stays. |
| Other packages' documents in `dart_pub.packages` | The old reset dropped the whole collection; now it deletes our names only. |

A registry you started by hand rather than through `make verdaccio-start` has no PID file, so the reset cannot stop it and will say so. Stop it yourself if you want the pruned `list` to stick. Publishing into such a registry does work - `make publish-local-npm` uses whatever is answering on the port, and only `stop` and `restart` need the PID file - it just says that it is not the one managing it.

**Hosting your own packages in the same Verdaccio** - that works, and `tools/verdaccio.config.yaml` is set up so this repo cannot tread on them. Reads are anonymous, so any test app's `npm install` resolves without credentials. Writes are anonymous only for our own three packages, which `make publish-local-npm` regenerates from source; everything else needs a login:

```bash
npm login --registry http://localhost:4873   # once; npm keeps the token
npm publish --registry http://localhost:4873
```

The catch-all rules previously granted anonymous publish *and* unpublish to every package name, which was harmless when the registry only ever held packages we could rebuild with a `make` target, and stops being harmless once it holds something you cannot. Note also that the registry listens on `0.0.0.0:4873`, so it answers the network, not just loopback - narrow it to `127.0.0.1:4873` in the config if you would rather it did not. Changes to the config apply on `make verdaccio-restart`.

**`npm error code E401 - Unable to authenticate, your authentication token seems to be invalid`** - the saved token has stopped being decodable, and the fix is one command:

```bash
make verdaccio-token    # validate, and mint a replacement if the registry says no
make verdaccio-remint   # mint unconditionally
```

`make publish-local-npm` now does that check for itself, so this is for publishing by hand or from another repo. Nothing needs deleting, and there is no need to guess whether the token is the problem: the check is `npm whoami` against the registry, which is the same path a publish takes.

Two details make a stale token worth explaining rather than just fixing. It goes stale because Verdaccio encrypts each token with the `secret` in `storage/.verdaccio-db.json`, so regenerating that storage - which any wipe of the directory does - silently invalidates every token minted before it, with nothing in the file to say so. And the failure is lopsided: Verdaccio treats a token it cannot decode as *anonymous* rather than refusing it, so writes to our own three packages keep working (they grant anonymous publish and unpublish), while any other package - yours, under the `$authenticated` catch-all - fails with `E401`. A registry hosting only our packages can carry a dead token indefinitely without a symptom; add one of your own and it surfaces immediately.

<!-- docs:id local-republish-core -->
### Re-publishing the C++ core only

```bash
# One shot: rebuild C++ core + publish AAR to mavenLocal + publish
# xcframeworks to local CocoaPods spec repo. Idempotent + incremental.
make build-sdks

# Or individually:
make build-aar          # → ~/.m2/repository
make build-xcframework  # → dist/*.xcframework + ~/.cocoapods/repos/media-cache-local

# Verify the tester apps can still resolve everything:
make e2e-ios
make e2e-android
```

The `build-xcframework` target also unconditionally invalidates CocoaPods' auto-mirror and Release cache for the two xcframework pods - required because CocoaPods aggressively caches by checksum and we ship fresh checksums on every rebuild (see `scripts/invalidate_cocoapods_caches.sh`).

---

## Repository Structure

One directory per language runtime. `native/libmediacache` is the canonical
C++ core, and the Apple, Android, Dart, Rust, React Native, and Capacitor SDKs
are bindings over it; `js/core` is the separate TypeScript engine that backs the
web.

```
media-cache/
├── native/                     C++17 core - the engine every native SDK wraps
│   ├── libmediacache/            Canonical source
│   │   ├── include/mediacache/     Public headers - C++ API + C ABI
│   │   ├── src/                    Implementation
│   │   └── tests/                  GoogleTest suite
│   ├── desktop_example/          Desktop usage example (cURL PlatformHttp)
│   └── tester-plugins/           Shared demo CachePlugin factories, symlinked
│                                   into the example apps - see §Cache Plugins
│
├── apple/MediaCacheKit/        Swift package + pod MediaCacheKit (iOS / macOS)
│   ├── Sources/
│   │   ├── CMediaCache/          C++ sources + URLSession HTTP + C API header
│   │   └── MediaCacheKit/        Swift API, AVPlayer integration, HLS proxy
│   ├── Tests/
│   └── libmediacache/            Copy of native/libmediacache, kept in step by
│                                   scripts/sync_libmediacache.sh
│
├── android/media-cache/        Android library - dev.mediacache:media-cache
│   └── src/main/
│       ├── cpp/                  JNI bridge + OkHttp platform HTTP
│       └── java/dev/mediacache/  Kotlin API, ExoPlayer MediaCacheDataSource
│
├── js/                         pnpm workspace - every npm package
│   ├── core/                     `media-cache` - JS engine + all web bindings
│   │   └── src/
│   │       ├── index.ts            Engine entry + MediaCache.create()
│   │       ├── storage/ web/ node/ Storage adapters (IndexedDB, Cache API, OPFS, fs)
│   │       ├── sw/                 Service Worker fetch handler + registration
│   │       ├── react/ preact/ vue/ solid/ svelte/ angular/  Framework bindings
│   │       ├── react-native/       RN hooks, MediaCache interface, JsMediaCache, MediaCache.create
│   │       ├── video/              MSE sessions, streaming adapters
│   │       ├── hls/ dash/ shaka/   Adaptive parsers + player integrations
│   │       └── logging/            Logger, levels, redaction
│   ├── react-native/             `media-cache-react-native` - native backend
│   │   ├── src/                    MediaCache, Handle, <CachedVideo>, <StreamingVideo>
│   │   ├── cpp/                    JSI installers (zero-copy body reads)
│   │   ├── ios/                    TurboModule + AVPlayer view + resource loader
│   │   └── android/                TurboModule + ExoPlayer view
│   └── capacitor/                `media-cache-capacitor` - Capacitor plugin
│       ├── src/                    TS API, web implementation, <media-cache-player>
│       ├── android/                Kotlin plugin over media-cache-android
│       └── ios/                    Swift plugin over MediaCacheKit
│
├── dart/                       Flutter packages (pub.dev)
│   ├── media_cache/              MethodChannel on mobile, dart:ffi on desktop
│   ├── media_cache_video_player/            Cache-backed player (federated)
│   ├── media_cache_video_player_android/    ExoPlayer implementation
│   └── media_cache_video_player_avfoundation/  AVPlayer implementation
│
├── rust/                       Cargo workspace over the C API
│   ├── mediacache-sys/           Raw bindings; builds and links libmediacache
│   └── mediacache/               Safe API + extension traits
│
├── examples/                   Demo apps, also the end-to-end test beds
│   ├── ios/                      SwiftUI demo app
│   ├── android/                  Jetpack Compose demo app
│   ├── rn/                       React Native demo app (Detox e2e)
│   ├── flutter/                  Flutter demo app (integration_test)
│   └── ionic/                    Ionic / Capacitor demo app (Maestro e2e)
│
├── website/                    Docusaurus site, generated from this README
├── logging/                    vocabulary.json - the shared event registry
├── scripts/                    Build, publish, and codegen scripts
├── tools/                      Local registry configs (Verdaccio, unpub)
├── test-server/                Static media server for local runs
└── Makefile                    Every build, test, and e2e target
```

---

## Versioning & Support

Every published package follows [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html):

- **Major** (`2.0.0`) - a breaking change to the public API.
- **Minor** (`1.1.0`) - new, backwards-compatible functionality, including deprecations.
- **Patch** (`1.0.1`) - backwards-compatible bug fixes.

The **public API** is what this documentation and the [API reference](https://mediacache.dev/api/) describe. Anything marked internal, or not exported from a package's entry points, can change in any release.

**Deprecation.** An API is deprecated in a minor release - marked in the code, the docs and the changelog, with its replacement named - and removed no earlier than the next major release.

**Packages are versioned independently.** Upgrading one does not require upgrading the others unless its dependency range says so. The exceptions:

- The native SDKs - `CMediaCache`, `MediaCacheKit` and `media-cache-android` - share one C++ source tree and always release together under one version and one git tag (`v<version>`).
- The forked Flutter video-player packages carry the version of the upstream `video_player` release they are based on; our own releases on the same base add `+N` (`2.11.1+1`).

**Changelogs.** Each package keeps its own, in the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format:

| Package | Changelog |
| --- | --- |
| `media-cache` (npm) | [js/core/CHANGELOG.md](https://github.com/MediaCacheDev/media-cache/blob/main/js/core/CHANGELOG.md) |
| `media-cache-react-native` (npm) | [js/react-native/CHANGELOG.md](https://github.com/MediaCacheDev/media-cache/blob/main/js/react-native/CHANGELOG.md) |
| `media-cache-capacitor` (npm) | [js/capacitor/CHANGELOG.md](https://github.com/MediaCacheDev/media-cache/blob/main/js/capacitor/CHANGELOG.md) |
| `media_cache` (pub.dev) | [dart/media_cache/CHANGELOG.md](https://github.com/MediaCacheDev/media-cache/blob/main/dart/media_cache/CHANGELOG.md) |
| `media_cache_video_player` (pub.dev) | [dart/media_cache_video_player/CHANGELOG.md](https://github.com/MediaCacheDev/media-cache/blob/main/dart/media_cache_video_player/CHANGELOG.md) |
| `media_cache_video_player_android` (pub.dev) | [dart/media_cache_video_player_android/CHANGELOG.md](https://github.com/MediaCacheDev/media-cache/blob/main/dart/media_cache_video_player_android/CHANGELOG.md) |
| `media_cache_video_player_avfoundation` (pub.dev) | [dart/media_cache_video_player_avfoundation/CHANGELOG.md](https://github.com/MediaCacheDev/media-cache/blob/main/dart/media_cache_video_player_avfoundation/CHANGELOG.md) |
| `media-cache-android` (Maven Central) | [android/media-cache/CHANGELOG.md](https://github.com/MediaCacheDev/media-cache/blob/main/android/media-cache/CHANGELOG.md) |
| `MediaCacheKit` (SwiftPM / CocoaPods) | [apple/MediaCacheKit/CHANGELOG.md](https://github.com/MediaCacheDev/media-cache/blob/main/apple/MediaCacheKit/CHANGELOG.md) |
| `libmediacache` (C++ core) | [native/libmediacache/CHANGELOG.md](https://github.com/MediaCacheDev/media-cache/blob/main/native/libmediacache/CHANGELOG.md) |

**Minimum supported versions.** Raising any of these is a breaking change and happens only in a major release.

| Platform | Minimum |
| --- | --- |
| iOS | 15 |
| macOS | 12 |
| Android | API 24 (Android 7.0) |
| Node.js / Electron (main process) | Node 18 / Electron 25 |
| React Native | 0.71 |
| Capacitor | 6 |
| Flutter (`media_cache`) | Flutter 3.22 / Dart 3.4 |
| Flutter (`media_cache_video_player`) | Flutter 3.38 / Dart 3.10 |
| C++ core | C++17, CMake 3.16 |

---

## License

MIT
