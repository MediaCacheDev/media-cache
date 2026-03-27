# Third-Party Video Player Integration

MediaCache integrates with third-party streaming players through dedicated adapters that intercept network requests and route them through the cache. No forking required — each adapter plugs into the player's extension API.

## Integration Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                     Browser / Web                           │
│                                                             │
│  ┌──────────┐    ┌─────────────┐    ┌──────────────────┐   │
│  │  hls.js  │───▶│ CacheLoader │───▶│                  │   │
│  └──────────┘    └─────────────┘    │                  │   │
│                                     │   MediaCache     │   │
│  ┌──────────┐    ┌─────────────┐    │   _storage       │   │
│  │  dash.js │───▶│ Interceptor │───▶│                  │   │
│  └──────────┘    └─────────────┘    │   (IndexedDB,    │   │
│                                     │    memory, etc)   │   │
│  ┌──────────┐    ┌─────────────┐    │                  │   │
│  │  Shaka   │───▶│ Cache Filter│───▶│                  │   │
│  └──────────┘    └─────────────┘    └──────────────────┘   │
│                                                             │
│  ┌──────────┐    ┌─────────────┐                            │
│  │ Video.js │───▶│  Streaming  │───▶  (adapter pattern)     │
│  │ Plyr etc │    │  Adapter    │                            │
│  └──────────┘    └─────────────┘                            │
└─────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────┐
│                      Mobile                                 │
│                                                             │
│  ┌──────────────┐   ┌────────────────────────────────────┐  │
│  │ ExoPlayer    │──▶│ CacheDataSource (per-URL caching)  │  │
│  │ HLS / DASH   │   └────────────────────────────────────┘  │
│  └──────────────┘                                           │
│                                                             │
│  ┌──────────────┐   ┌────────────────────────────────────┐  │
│  │ AVPlayer     │──▶│ CacheResourceLoaderDelegate        │  │
│  │ HLS native   │   │ (progressive; HLS: future work)    │  │
│  └──────────────┘   └────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

Two integration patterns exist depending on who owns the streaming pipeline:

| Pattern | Who fetches data | When to use |
|---------|-----------------|-------------|
| **Built-in MSE** | MediaCache (`createVideoSession`) | Progressive MP4 with raw `<video>`, no player library |
| **Player adapter** | The player library, routed through MediaCache | hls.js, dash.js, Shaka, Video.js, Plyr, etc. |

---

## HLS — hls.js Integration

Replace the default loader with `createHlsCacheLoader`. Every manifest and segment fetch flows through MediaCache — no double-caching, full offline support for previously cached content.

```typescript
import Hls from "hls.js";
import { createMediaCache } from "media-cache";
import { IndexedDBStorageAdapter } from "media-cache/web";
import { createHlsCacheLoader } from "media-cache/hls";

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter({ dbName: "video-cache" }),
});

const hls = new Hls({
  loader: createHlsCacheLoader({
    cache,
    manifestTtl: 10,    // live manifests refresh every 10s
    segmentTtl: 3600,   // segments cached for 1 hour
    keyTtl: 86400,      // encryption keys cached for 1 day
  }),
});

hls.loadSource("https://cdn.example.com/live/master.m3u8");
hls.attachMedia(videoElement);
```

### How it works

1. hls.js calls `CacheLoader.load(context)` for every request (manifests, segments, keys)
2. The loader calls `cache.get(context.url)` which checks storage, fetches on miss, and caches the response
3. The response data is read from storage and returned to hls.js via `callbacks.onSuccess()`
4. hls.js's ABR, buffer management, and DRM remain intact — the loader only replaces the transport layer
5. `abort()` and `destroy()` are wired to `AbortController` for clean cancellation

### Request classification

| hls.js type | Cache tag | Default TTL |
|-------------|-----------|-------------|
| `manifest`, `level`, `audioTrack`, `subtitle` | `hls-manifest` | 10s |
| `fragment` | `hls-segment` | 3600s |
| `key` | `hls-key` | 86400s |

### Prefetching with HLS sessions

For proactive prefetching (e.g., preloading the next few segments), combine the cache loader with `createHlsSession`:

```typescript
import { createHlsSession } from "media-cache/hls";

const session = await createHlsSession(manifestUrl, fetch);

// Prefetch next 5 segments from segment index 10
await session.prefetchSegments(cache, 10, 5);

// For live streams, refresh the playlist periodically
setInterval(() => session.refresh(fetch), 5000);
```

---

## DASH — dash.js Integration

Attach cache interceptors to a dash.js v5 `MediaPlayer`. The response interceptor caches all fetched data; the request interceptor serves from cache on subsequent requests.

```typescript
import dashjs from "dashjs";
import { createMediaCache } from "media-cache";
import { IndexedDBStorageAdapter } from "media-cache/web";
import { attachDashCacheInterceptor } from "media-cache/dash";

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter({ dbName: "video-cache" }),
});

const player = dashjs.MediaPlayer().create();

const detach = attachDashCacheInterceptor(player, cache, {
  // Optional: skip caching for DRM licence requests
  shouldCache: (url) => !url.includes("/licence"),
});

player.initialize(videoElement, "https://cdn.example.com/stream.mpd", false);

// Clean up when done
detach();
```

### How it works

1. **Request interceptor**: Checks if the URL exists in cache storage. On a hit, rewrites the request URL to a blob URL backed by cached data (instant, no network round-trip).
2. **Response interceptor**: Caches every successful network response. For blob URL responses (cache hits), revokes the blob URL and restores the original URL.
3. dash.js's ABR decisions, buffer management, and DRM remain completely unaffected.

### Prefetching with DASH sessions

```typescript
import { createDashSession } from "media-cache/dash";

const session = await createDashSession(mpdUrl, fetch);

// List available video qualities
const videoReps = session.getVideoRepresentations();
console.log(videoReps.map(r => `${r.width}x${r.height} @ ${r.bandwidth}bps`));

// Prefetch next 5 segments of a specific representation
await session.prefetchSegments(cache, videoReps[0].id, 0, 5);
```

---

## DASH / HLS — Shaka Player Integration

Attach cache filters to a Shaka Player instance. Shaka handles both HLS and DASH, so this single adapter covers all formats.

```typescript
import shaka from "shaka-player";
import { createMediaCache } from "media-cache";
import { IndexedDBStorageAdapter } from "media-cache/web";
import { attachShakaCacheFilter } from "media-cache/shaka";

const cache = createMediaCache({
  storage: new IndexedDBStorageAdapter({ dbName: "video-cache" }),
});

const player = new shaka.Player(videoElement);

const detach = attachShakaCacheFilter(player, cache, {
  shouldCache: (url) => !url.includes("/drm/"),
});

await player.load("https://cdn.example.com/stream.mpd");
// or: await player.load("https://cdn.example.com/live/master.m3u8");

// Clean up when done
detach();
```

### How it works

1. **Request filter**: For each request URI, checks cache storage. On a hit, rewrites the URI list to a blob URL backed by cached data.
2. **Response filter**: Caches every successful response. For blob URL responses (cache hits), revokes the blob URL, restores the original URI, and sets `fromCache: true`.
3. Shaka's ABR, DRM, and buffer management are unaffected — filters only modify the transport layer.

---

## Video.js Integration

Video.js manages its own MSE pipeline via `videojs-http-streaming` (VHS). Use the `StreamingPlayerAdapter` to prefetch and cache bytes alongside Video.js's playback:

```javascript
import videojs from "video.js";
import { createStreamingAdapter } from "media-cache/video";

const adapter = createStreamingAdapter(key, url, storage, fetcher, emitter);

const player = videojs("my-player", {
  sources: [{ src: url, type: "video/mp4" }],
});

player.on("play", () => adapter.onPlay(player.currentTime() * 1000));
player.on("pause", () => adapter.onPause());
player.on("seeking", () => adapter.onSeek(player.currentTime() * 1000));
player.on("ended", () => adapter.onPlaybackEnd());

adapter.on("bufferProgress", (event) => {
  // event.bufferedRanges, event.bufferedPercent, event.bufferedTimeline
});

adapter.on("seekReady", () => {
  // Data around the seek target is cached — resume playback
});

player.on("dispose", () => adapter.destroy());
```

---

## Plyr Integration

Plyr wraps a `<video>` element. Use MediaCache's built-in MSE session on the underlying element:

```javascript
import Plyr from "plyr";
import { createVideoSession } from "media-cache/video";

const video = document.getElementById("player");
const plyr = new Plyr(video);

const session = createVideoSession(url, {
  storage,
  mimeType: 'video/mp4; codecs="avc1.640029,mp4a.40.2"',
});

await session.attachTo(video);
session.startCaching();

video.addEventListener("seeking", () => session.onSeek(video.currentTime * 1000));
video.addEventListener("play", () => session.onPlay());
video.addEventListener("pause", () => session.onPause());
```

---

## The Adapter API

For players not covered above, the `StreamingPlayerAdapter` provides a generic bidirectional interface:

```typescript
import { createStreamingAdapter } from "media-cache/video";

const adapter = createStreamingAdapter(key, url, storage, fetcher, emitter, {
  prefetchWindowMs: 10_000,
  pauseDownloadOnPause: true,
});
```

### Player → Adapter (lifecycle events)

| Method | When to call |
|--------|-------------|
| `adapter.onPlay(currentTimeMs)` | Player starts or resumes |
| `adapter.onPause()` | Player pauses |
| `adapter.onSeek(targetTimeMs)` | Player seeks |
| `adapter.onBufferRequest({ start, end })` | Player requests a byte range |
| `adapter.onPlaybackEnd()` | Playback reached the end |
| `adapter.onError(error)` | Player error |

### Adapter → Player (state events)

| Event | Payload |
|-------|---------|
| `bufferProgress` | `bufferedRanges`, `bufferedPercent`, `bufferedTimeline`, `totalSize` |
| `seekReady` | `timeMs` — data around seek target is available |
| `streamReady` | `uri`, `initialBufferedPercent` — initial data available |
| `downloadComplete` | `totalSize` — entire file cached |
| `stalled` | `timeMs`, `missingRange` — buffer underrun |
| `error` | `error`, `recoverable` |

---

## Mobile: Android (ExoPlayer)

On Android, `CacheDataSource` implements ExoPlayer's `DataSource` interface. ExoPlayer's `HlsMediaSource` and `DashMediaSource` both use `DataSource.Factory` for all network I/O — each segment URL gets its own cache session automatically.

```kotlin
val factory = cache.dataSourceFactory(VideoPrefetchStrategy.PROGRESSIVE)
val player = ExoPlayer.Builder(context)
    .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
    .build()

// HLS — works out of the box
player.setMediaItem(MediaItem.fromUri("https://cdn.example.com/live/master.m3u8"))

// DASH — works out of the box
player.setMediaItem(MediaItem.fromUri("https://cdn.example.com/stream.mpd"))

player.prepare()
player.play()
```

**Note:** The `ProgressiveBufferController` is designed for single-file progressive playback and should not be attached for HLS/DASH streams. ExoPlayer handles adaptive bitrate, buffer management, and segment scheduling internally.

---

## Mobile: iOS (AVPlayer)

AVPlayer natively handles HLS with no third-party player needed. For progressive MP4 caching, use `CacheResourceLoaderDelegate`:

```swift
let item = cache.playerItem(for: videoURL, prefetchStrategy: .progressive)
let player = AVPlayer(playerItem: item)
player.play()
```

**HLS caching on iOS**: AVPlayer's native HLS stack does not expose individual segment requests to `AVAssetResourceLoaderDelegate`. For HLS segment-level caching, future options include manifest URL rewriting with custom URL schemes or a local HTTP proxy. For offline HLS, consider Apple's `AVAssetDownloadURLSession`.

---

## Platform Support Matrix

| Format | Web (Chrome/Firefox) | Web (Safari) | Android | iOS |
|--------|---------------------|-------------|---------|-----|
| **Progressive MP4** | MSE session | MSE session | ExoPlayer + CacheDataSource | AVPlayer + ResourceLoader |
| **HLS** | hls.js + CacheLoader | Native or hls.js + CacheLoader | ExoPlayer + CacheDataSource | AVPlayer native (cache: future) |
| **DASH** | dash.js interceptor or Shaka filter | dash.js interceptor or Shaka filter | ExoPlayer + CacheDataSource | Not supported natively |
