# capacitor-media-cache

Capacitor plugin for **MediaCache** — cross-platform streaming media cache powered by the libmediacache C++ core.

Provides a unified TypeScript API that works across **Web**, **Android**, and **iOS**:

| Platform | Implementation |
|----------|---------------|
| **Web** | Delegates to the `media-cache` npm package (IndexedDB + MSE streaming) |
| **Android** | Wraps `mediacache-android` SDK (C++ core via JNI, ExoPlayer integration) |
| **iOS** | Wraps `MediaCacheKit` SDK (C++ core via C bridge, AVPlayer integration) |

## Install

```bash
npm install capacitor-media-cache
npx cap sync
```

## Usage

```typescript
import { MediaCache } from 'capacitor-media-cache';

// Create a cache instance
const { cacheId } = await MediaCache.create({
  config: {
    name: 'my-app-cache',
    maxSizeBytes: 500 * 1024 * 1024,
    defaultStrategy: 'cache-first',
    maxConcurrentDownloads: 6,
    debug: false,
  },
});

// Fetch a resource (cache-first strategy)
const result = await MediaCache.get({
  cacheId,
  url: 'https://example.com/video.mp4',
  options: {
    strategy: 'cache-first',
    ttl: 3600,
    tags: ['video', 'hero'],
  },
});
console.log(result.uri, result.fromCache, result.sizeBytes);

// Check cache status
const { value: isCached } = await MediaCache.has({
  cacheId,
  key: result.key,
});

// Get stats and metrics
const stats = await MediaCache.getStats({ cacheId });
const metrics = await MediaCache.getMetrics({ cacheId });
```

### Video Streaming

```typescript
// Create a streaming session (progressive = download near playback position)
const { sessionId } = await MediaCache.createStreamingSession({
  cacheId,
  key: 'hero-video',
  url: 'https://cdn.example.com/hero.mp4',
  prefetchStrategy: 'progressive',
});

// Request a byte range
await MediaCache.requestRange({
  cacheId,
  sessionId,
  start: 0,
  end: 1024 * 1024,
});

// Check what's buffered
const { ranges } = await MediaCache.getBufferedRanges({
  cacheId,
  key: 'hero-video',
});

// Clean up
await MediaCache.destroyStreamingSession({ cacheId, sessionId });
```

### Native Video Overlay

On Android (ExoPlayer) and iOS (AVPlayer), the plugin can render a native video player view on top of the WebView, backed by the cache:

```typescript
const { playerId } = await MediaCache.playVideo({
  cacheId,
  url: 'https://cdn.example.com/hero.mp4',
  prefetchStrategy: 'progressive',
  x: 0,
  y: 100,
  width: 360,
  height: 200,
});

await MediaCache.seekVideo({ playerId, positionMs: 5000 });
await MediaCache.pauseVideo({ playerId });
await MediaCache.resumeVideo({ playerId });
await MediaCache.destroyVideo({ playerId });
```

## API Reference

### Lifecycle
- `create(config)` → `{ cacheId }`
- `destroy(cacheId)`

### Cache Operations
- `get(cacheId, url, options?)` → `CacheResult`
- `has(cacheId, key)` → `{ value: boolean }`
- `invalidate(cacheId, key)`
- `invalidateByTag(cacheId, tag)` → `{ count }`
- `clear(cacheId)`

### Stats & Metrics
- `getStats(cacheId)` → `CacheStats`
- `getMetrics(cacheId)` → `CacheMetrics`
- `resetMetrics(cacheId)`

### Downloads
- `enqueueDownload(cacheId, key, url, options?)`
- `cancelDownload(cacheId, key)`

### Streaming
- `createStreamingSession(cacheId, key, url, prefetchStrategy?)` → `{ sessionId }`
- `destroyStreamingSession(cacheId, sessionId)`
- `requestRange(cacheId, sessionId, start, end)`
- `sessionPlayerIdle(cacheId, sessionId)`
- `getBufferedRanges(cacheId, key)` → `{ ranges: ByteRange[] }`

### Native Video
- `playVideo(cacheId, url, options?)` → `{ playerId }`
- `pauseVideo(playerId)`
- `resumeVideo(playerId)`
- `seekVideo(playerId, positionMs)`
- `destroyVideo(playerId)`

## Architecture

```
┌──────────────────────────────────────────────┐
│  Ionic / Capacitor App (TypeScript)          │
│  import { MediaCache } from                  │
│    'capacitor-media-cache'                   │
└──────────┬─────────┬──────────┬──────────────┘
           │ Web     │ Android  │ iOS
           ▼         ▼          ▼
   ┌──────────┐ ┌─────────┐ ┌─────────┐
   │ media-   │ │ media-  │ │ Media-  │
   │ cache    │ │ cache-  │ │ CacheKit│
   │ (npm)    │ │ android │ │ (Swift) │
   └────┬─────┘ └────┬────┘ └────┬────┘
        │ JS          │ JNI      │ C API
        ▼             ▼          ▼
   ┌──────────────────────────────────┐
   │   libmediacache (C++ core)      │
   │   TeeBuffer · RangeStore ·      │
   │   DownloadManager · BlockingReader│
   └──────────────────────────────────┘
```

On the web, the JS `media-cache` package handles everything in-browser (IndexedDB + MSE). On native platforms, the Capacitor plugin bridges to the same C++ core that powers the standalone Android and iOS SDKs.

## Building

```bash
cd capacitor-media-cache
npm install
npm run build
```

For native development, open the test app in Android Studio or Xcode after `npx cap sync`.
