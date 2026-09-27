<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>

# media-cache-capacitor

Capacitor plugin for **MediaCache** - cross-platform streaming media cache powered by the libmediacache C++ core.

Provides a unified TypeScript API that works across **Web**, **Android**, and **iOS**:

| Platform | Implementation |
|----------|---------------|
| **Web** | Delegates to the `media-cache` npm package (Cache API storage by default; video plays through its `cache.stream()`: MSE or Service Worker) |
| **Android** | Wraps `media-cache-android` SDK (C++ core via JNI, ExoPlayer integration) |
| **iOS** | Wraps `MediaCacheKit` SDK (C++ core via C bridge, AVPlayer integration) |

**Docs:** [mediacache.dev](https://mediacache.dev) · **Source:** [github.com/MediaCacheDev/media-cache](https://github.com/MediaCacheDev/media-cache) (the full docs are also in the repo's README)

On the website, the [configurator](https://mediacache.dev/) turns the platforms
and features you pick into the install, setup and usage code for exactly that
configuration.

## Install

```bash
npm install media-cache media-cache-capacitor
npx cap sync
```

## Usage

`MediaCache.create()` is the only thing the module exports as a value: it
resolves to a `CacheInstance`, and every operation is a method on that
instance. There is no `cacheId` to carry around.

```typescript
import { MediaCache } from 'media-cache-capacitor';

// Create a cache instance
const cache = await MediaCache.create({
  name: 'my-app-cache',
  maxSizeBytes: 500 * 1024 * 1024,
  defaultStrategy: 'cache-first',
  logLevel: 'warn', // 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'silent'
});

// Fetch a resource (cache-first strategy)
const result = await cache.get('https://example.com/video.mp4', {
  strategy: 'cache-first',
  ttl: 3600,
  tags: ['video', 'hero'],
});
console.log(result.src, result.fromCache, result.sizeBytes);

// Check cache status
const isCached = await cache.has(result.key);

// Get stats and metrics
const stats = await cache.stats();
const metrics = await cache.metrics();

// Tear it down when the surface owning it goes away
await cache.destroy();
```

### Video Streaming

There is no `cache.stream()` here: across the native bridge the plugin hands
you the player instead of a stream handle. Use `<media-cache-player>` (below)
to play while caching, `prefetchStream` / `warmVideoSection` to warm without
playing, and a streaming session to feed a player of your own.

```typescript
// Create a streaming session (progressive = download near playback position)
const { sessionId } = await cache.createStreamingSession({
  key: 'hero-video',
  url: 'https://cdn.example.com/hero.mp4',
  options: { downloadMode: 'progressive', fetchAheadSeconds: 10 },
});

// Request a byte range
await cache.requestRange({ sessionId, fromBytes: 0, toBytes: 1024 * 1024 });

// Check what's buffered
const ranges = await cache.getBufferedRanges('hero-video');

// Clean up
await cache.destroyStreamingSession({ sessionId });

// Feed warming - register the entry + warm just the head, then forget the
// session. A later session/player for the same key resumes from the cached head.
await cache.prefetchStream({
  url: 'https://cdn.example.com/feed-1.mp4',
  options: {
    cacheKey: 'feed-item-1',         // omit to key on the URL
    prefetchBytes: 1024 * 1024,      // ~1 MB head (or `prefetchSeconds: 3`)
    strategy: 'stale-while-revalidate',
    tags: ['feed'],
  },
});
```

### Video: `<media-cache-player>` (two tiers)

The packaged player is the `<media-cache-player>` web component. It has two
tiers, selected via the `playback-mode` attribute - mirroring React Native's
`<CachedVideo>` / `<StreamingVideo>` and Flutter's `VideoPlayerController.cached` / `.cachedDownload`:

**Both tiers play through the native overlay player** (ExoPlayer / AVPlayer)
hole-punched behind/above the WebView - not an in-WebView `<video>` - for
performance and correct z-stacking. The only difference is what feeds the
native player:

| `playback-mode` | Tier | What happens |
|---|---|---|
| `"stream"` (default) | stream-while-cache | Native overlay player fed by the cache `MediaCacheDataSource` / resource loader - plays progressively while downloading. On web (no native layer), `cache.stream()` drives an embedded `<video>` (MSE or Service-Worker serve-and-fill). |
| `"download"` | download-then-play | Runs `cache.get()` to fully download the file first, then hands the finished local file to the **same native overlay player** with no cache data source / resource loader in the playback path. Decoupled → instant/exact seek. On web (no native layer), the embedded `<video>` plays the local blob directly. |

> Prefer a plain WebView `<video>` instead? Call `cache.get(...)` yourself
> and bind your own `<video src>` to `media.src` - it is already
> WebView-loadable on every platform (a blob URL on web, a Capacitor file URL
> on native). The packaged `<media-cache-player>` is always native.

Which cache the element reads from is the `cache` **property**, not an
attribute - an instance can't be spelled in HTML. Set it before `play()`:

```html
<!-- streaming (default) -->
<media-cache-player
  url="https://cdn.example.com/hero.mp4"
  prefetch-strategy="progressive"
  style="width: 100%; aspect-ratio: 16/9;"
></media-cache-player>

<!-- download-then-play (simple tier) -->
<media-cache-player
  url="https://cdn.example.com/hero.mp4"
  playback-mode="download"
  style="width: 100%; aspect-ratio: 16/9;"
></media-cache-player>

<!-- streaming with full per-request cache options (ttl/tags/headers/priority/
     retry/pinned) - makes the streamed video a first-class cache entry.
     stream-options is a JSON string; resolve signed URLs in JS. -->
<media-cache-player
  url="https://cdn.example.com/hero.mp4"
  stream-options='{"ttl":3600,"tags":["feed"],"headers":{"Authorization":"Bearer …"}}'
  video-eviction-mode="chunk"
  style="width: 100%; aspect-ratio: 16/9;"
></media-cache-player>
```

```typescript
document.querySelector('media-cache-player').cache = cache;
```

Both tiers expose the same imperative surface and events:

```typescript
const el = document.querySelector('media-cache-player');
el.cache = cache;              // required before the first play()
await el.play();
await el.pause();
await el.seek(5000);           // ms
await el.setFullscreen(true);
el.addEventListener('player-update', (e) => console.log(e.detail)); // {currentTime, duration, isPlaying}
el.addEventListener('player-error', (e) => console.error(e.detail.error));
el.addEventListener('player-cache-progress', (e) => console.log(e.detail)); // {cachedBytes, totalSize, percent, ranges}
```

#### Low-level player API

For direct control (the component wraps these for both tiers). The native
view gets its size and position from a `<media-cache-player>` element bound
with `player-id`; a player with no element has no frame and shows nothing.

```typescript
// Streaming tier - cache feeds the native player.
const { playerId } = await cache.createPlayer({
  url: 'https://cdn.example.com/hero.mp4',
  options: { downloadMode: 'progressive', fetchAheadSeconds: 10 },
});

// Download tier - fully fetch first, then play the local file natively.
const media = await cache.get('https://cdn.example.com/hero.mp4');
const { playerId: dlPlayerId } = await cache.createPlayer({
  url: 'https://cdn.example.com/hero.mp4', // stays the cache key
  playbackMode: 'download',
  localSrc: media.src,                     // resolved local file path
});

el.setAttribute('player-id', playerId);   // the element now sizes and tracks it

// The player verbs are scoped to a playerId, not to a cache - they ride on the
// instance so there's nothing extra to import.
await cache.playerSeek({ playerId, positionMs: 5000 });
await cache.playerPause({ playerId });
await cache.playerPlay({ playerId });
await cache.destroyPlayer({ playerId });
```

## API Reference

`MediaCache.create(config)` → `Promise<CacheInstance>` is the whole
module-level surface. Everything below is a method on the instance.

The hot operations take positional arguments and return the value itself; the
long tail keeps the wire's single options object (minus `cacheId`, which the
instance supplies) and the wire's wrapper object.

### Lifecycle
- `MediaCache.create(config?)` → `CacheInstance`
- `cache.destroy()`

### Cache Operations
- `cache.get(url, options?)` → `CachedMedia | null`
- `cache.getLive(url, options?)` → `Handle` - awaitable, plus progress events and `cancel()`
- `cache.put(url | null, data, options?)` → `string` (the key)
- `cache.prefetch(urls | specs, sharedOptions?)`
- `cache.has(urlOrKey)` → `boolean`
- `cache.release(key)` - free the resources backing a resolved `src`.
  **Web-only effect**: in a PWA without a Service Worker, `get()` returns a
  `blob:` URL that pins the payload in memory until revoked; `release()`
  revokes every blob URL minted for the key. On iOS/Android (`file://` src)
  and in SW mode it's a no-op, so call it unconditionally when the consuming
  element is done (the `watchMedia` watcher calls it from `destroy()`).
  Caveat: the scope is per key within this cache - releasing revokes blob URLs
  for *all* live consumers of that key (already-decoded `<img>`s keep
  displaying; new loads need a fresh `get()`). `cache.destroy()` sweeps all of
  them.
- `cache.invalidate(key)`
- `cache.invalidateMany(keys)` → `number` (how many of them had an entry)
- `cache.invalidateByTag(tag)` → `number`
- `cache.clear()`

### Stats & Metrics
- `cache.stats()` → `CacheStats`
- `cache.metrics()` → `CacheMetrics`
- `cache.resetMetrics()`

### Events
- `cache.on(eventType, listener, options?)` → `CacheSubscription` - already
  scoped to this cache and this event type; `subscription.remove()` (or
  `cache.off(subscription)`) detaches it. `options` carries the progress
  cadence (`everyMs` / `deltaPercent` / `deltaBytes` / `leading` / `trailing`).

### Downloads
- `cache.enqueueDownload({ key, url, options? })`
- `cache.cancelDownload({ key })`

### Streaming
- `cache.createStreamingSession({ key, url, options?: StreamingSessionOptions })` → `{ sessionId }` - `options` is a single `StreamingSessionOptions` bundle that extends `GetOptions` (ttl/tags/headers/priority/retry/pinned/strategy → first-class streamed entry) and adds the streaming-only knobs `downloadMode`, `prefetchBytes`, `prefetchSeconds`, `fetchAheadSeconds`, `videoStorageMode`, `videoEvictionMode`, `chunkSizeBytes`. Signed-URL resolution runs in JS (pass the resolved url).
- `cache.destroyStreamingSession({ sessionId })`
- `cache.requestRange({ sessionId, fromBytes, toBytes })`
- `cache.sessionPlayerIdle({ sessionId })`
- `cache.getBufferedRanges(key)` → `ByteRange[]`
- `cache.prefetchStream({ key, url, options?: StreamingSessionOptions })` - registers a first-class cache entry and warms just the head, then releases the session (web maps to `cache.stream()` without `attach()`). Head size comes from `options.prefetchBytes` (preferred) / `options.prefetchSeconds`.
- `cache.setVideoEvictionMode(key, mode)` → `boolean` - switch an existing video between `'whole'` and `'chunk'` eviction. Resolves `false` when the entry is missing or already stored whole: the layout is settled at the first write and the bytes are never migrated.

### Video shape

`videoStorageMode` ("how are the bytes laid out?"), `videoEvictionMode` ("what
unit does eviction reclaim?") and `chunkSizeBytes` (default 4 MiB) are available
both on `MediaCache.create(config)` and per item on `StreamingSessionOptions`, with the
item winning. Both modes take `'whole'` or `'chunk'`.

Leaving them out is not the same as passing `'whole'`. Asking for `'chunk'`
eviction without naming a storage mode promotes storage to `'chunk'` so the
request can be honoured; asking for it against an explicit `videoStorageMode:
'whole'` is refused with a warning and falls back to whole-video eviction.
HLS/DASH parents are always chunk-stored - `videoStorageMode` does not apply to
them - but their eviction mode is still a choice.

### Video player
- `<media-cache-player>` web component - the `cache` property names the instance; `playback-mode="stream"` (default) | `"download"`; both tiers play through the native overlay player; methods `play()`, `pause()`, `seek(ms)`, `setFullscreen(bool)`; events `player-update`, `player-error`, `player-cache-progress`. Streaming tier also accepts `stream-options` (JSON option bundle) + `video-eviction-mode` (`"whole"` | `"chunk"`) attributes.
- Low-level: `cache.createPlayer({ url, playbackMode?, localSrc?, mimeType?, playerPosition?, options? })` → `{ playerId, cacheKey }` - `playbackMode: 'stream' | 'download'`, `localSrc` (the `get()`-resolved local file, required for `'download'`), and (streaming tier) a single `options: StreamingSessionOptions` bundle.
- `cache.playerPlay({ playerId })` / `cache.playerPause({ playerId })`
- `cache.playerSeek({ playerId, positionMs })`
- `cache.playerSetFullscreen({ playerId, fullscreen })`
- `cache.destroyPlayer({ playerId })`

## Architecture

```
┌──────────────────────────────────────────────┐
│  Ionic / Capacitor App (TypeScript)          │
│  import { MediaCache } from                  │
│    'media-cache-capacitor'                   │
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

On the web, the JS `media-cache` package handles everything in-browser (storage, plus MSE or Service Worker streaming). On native platforms, the Capacitor plugin bridges to the same C++ core that powers the standalone Android and iOS SDKs.

## Documentation

- **[Configurator](https://mediacache.dev/)** - pick Ionic / Capacitor and the
  features you need, and get the code for exactly that configuration.
- **[Ionic / Capacitor quick start](https://mediacache.dev/getting-started/quick-start/?platform=ionic)**.
- **[API reference](https://mediacache.dev/api/)**.
- **[Source on GitHub](https://github.com/MediaCacheDev/media-cache)** - the
  full docs are also in the repo's README.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
