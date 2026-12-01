<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>

# media-cache-capacitor

Capacitor plugin for **MediaCache** - cross-platform streaming media cache powered by the libmediacache C++ core.

One TypeScript interface, `MediaCache`, with two engines behind it:

| Engine | Runs on | Implementation |
|--------|---------|---------------|
| **`NativeMediaCache`** | iOS, Android | The C++ core through the native SDKs - `MediaCacheKit` (AVPlayer) on iOS, `media-cache-android` (ExoPlayer) on Android |
| **`JsMediaCache`** | Web, and inside the iOS / Android WebView | The `media-cache` npm package - Cache API storage by default; video through MSE or a Service Worker |

`MediaCache.create({ ios, android, web })` picks one per platform, so the rest
of the app is written once against the interface.

**Docs:** [mediacache.dev](https://mediacache.dev) · **Source:** [github.com/MediaCacheDev/media-cache](https://github.com/MediaCacheDev/media-cache) (the full docs are also in the repo's README)

On the website, the [configurator](https://mediacache.dev/) turns the platforms
and features you pick into the install, setup and usage code for exactly that
configuration.

## Install

```bash
npm install media-cache media-cache-capacitor
npx media-cache-capacitor setup-ios   # once: adds our CocoaPods spec repo to ios/App/Podfile
npx cap sync
```

## Usage

Each platform entry is a factory. Only the one for the platform the app is
running on is called:

```typescript
import { MediaCache, NativeMediaCache, JsMediaCache } from 'media-cache-capacitor';

const shared = {
  name: 'my-app-cache',
  maxSizeBytes: 500 * 1024 * 1024,
  strategy: 'cache-first',
  logLevel: 'warn', // 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'silent'
} as const;

const cache = await MediaCache.create({
  ios: () => NativeMediaCache.create(shared),
  android: () => NativeMediaCache.create(shared),
  web: () => JsMediaCache.create(shared),
});

// Fetch a resource. `get` returns a Handle: await it for the result,
// or watch it while it loads.
const media = await cache.get('https://example.com/video.mp4', {
  strategy: 'cache-first',
  ttl: 3600,
  tags: ['video', 'hero'],
});
if (media) console.log(media.src, media.fromCache, media.sizeBytes);

const isCached = await cache.has('https://example.com/video.mp4');
const stats = await cache.stats();

// Tear it down when the surface owning it goes away
await cache.destroy();
```

`default` stands in for any platform you leave out. A platform with no entry
and no `default` rejects with an error naming the platforms you did configure.

### The two configs

Each engine takes its own config. The shared settings (`name`,
`maxSizeBytes`, `strategy`, `retry`, `negativeCache`, `resolveSignedUrl`,
...) mean the same on both. The rest belong to one engine:

- **`NativeMediaCacheConfig`** - `evictionPolicy` as a name plus its
  parameters (`'decay'`, `decayHalfLifeMs`, ...), `cookies`, `plugins` as C++
  factory names, the SQLite adapters, and the index settings.
- **`JsMediaCacheConfig`** - the core `media-cache` config. It takes
  `evictionPolicy` as an object (`new DecayEvictionPolicy(...)`), `plugins` as
  plugin objects, `credentials` (`'include'` / `'omit'` - a WebView's cookies
  are the browser's) and a `storage` adapter. If you don't pass a `storage`
  adapter, it uses the Cache API, or IndexedDB where the Cache API is
  missing.

```typescript
import { DecayEvictionPolicy } from 'media-cache';

const cache = await MediaCache.create({
  ios: () => NativeMediaCache.create({ ...shared, evictionPolicy: 'decay', decayHalfLifeMs: 7 * 86_400_000 }),
  android: () => NativeMediaCache.create({ ...shared, evictionPolicy: 'decay', decayHalfLifeMs: 7 * 86_400_000 }),
  web: () => JsMediaCache.create({ ...shared, evictionPolicy: new DecayEvictionPolicy({ decayHalfLifeMs: 7 * 86_400_000 }) }),
});
```

The JS engine also runs on a device - it is plain JavaScript in the WebView.
Give `ios` / `android` a `JsMediaCache` factory to use it there. Its requests
are the WebView's, so browser rules apply to them where the native engine's
are exempt:

- **CORS.** Requests come from the app's origin (`capacitor://localhost` on
  iOS, `https://localhost` on Android). The media host must allow it, and for
  video allow the `Range` header and expose `Content-Range`.
- **Mixed content on Android.** The page is `https://`, so the WebView blocks
  `http://` URLs and the fetch fails with "Failed to fetch". Serve media over
  HTTPS, or set `android: { allowMixedContent: true }` in
  `capacitor.config.ts`.
- **Storage is the WebView's**, with its quota and clearing rules, not the
  app's files.

### Service Worker (web)

In the browser a Service Worker lets `<video src>` stream from the cache
directly. The plugin does not register one for you - register it yourself,
in the browser only, before you create the cache:

```typescript
import { Capacitor } from '@capacitor/core';

if (Capacitor.getPlatform() === 'web') {
  const { registerMediaCacheSW } = await import('media-cache/sw-register');
  await registerMediaCacheSW('/media-cache-sw.js', { waitForControl: true });
}
```

Without one, the JS engine streams through MSE.

### Events

`cache.on(type, listener, options?)` returns a function that unsubscribes. The
subscription is live as soon as `on` returns. `options` sets the progress
cadence (`everyMs` / `deltaPercent` / `deltaBytes` / `leading` /
`trailing`):

```typescript
const off = cache.on('downloadProgress', (e) => console.log(e.cacheKey, e.percent), { everyMs: 250 });
// ...
off();
```

A `Handle` has the same events scoped to its own key, plus `cancel()` and
`setPriority()`:

```typescript
const handle = cache.get(url);
handle.on('downloadProgress', (e) => bar.set(e.percent));
cancelButton.onclick = () => handle.cancel(); // the await resolves to null
const media = await handle;
```

### Video streaming

`cache.stream(url, options?)` opens a streaming session for a player of your
own. It is optional on the interface: the JS engine has it where the WebView
has `MediaSource` (the browser, Android) and not on iOS, so check before you
call it:

```typescript
if (cache.stream) {
  const session = await cache.stream('https://cdn.example.com/hero.mp4', {
    downloadMode: 'progressive',
    fetchAheadSeconds: 10,
  });
  console.log(await session.getBufferedRanges());
  await session.destroy();
}

// Warm the head without keeping a session. A later session or player for
// the same key resumes from the cached head.
await cache.prefetchStream('https://cdn.example.com/feed-1.mp4', {
  cacheKey: 'feed-item-1',         // omit to key on the URL
  prefetchBytes: 1024 * 1024,      // ~1 MB head (or `prefetchSeconds: 3`)
  strategy: 'stale-while-revalidate',
  tags: ['feed'],
});
```

HLS and DASH need hls.js / dash.js on the JS engine. They are the app's
dependency, not the plugin's - hand them over once with `setAdaptiveLibs`
where the JS engine streams:

```typescript
import { setAdaptiveLibs } from 'media-cache-capacitor';

const [{ default: Hls }, dashjs] = await Promise.all([import('hls.js'), import('dashjs')]);
setAdaptiveLibs({ hls: Hls, dash: dashjs });
```

### Video: `<media-cache-player>`

The packaged player is the `<media-cache-player>` web component. What it
plays through depends on the engine behind its `cache`:

- **`NativeMediaCache`** - a native ExoPlayer / AVPlayer view placed at
  the element's exact position and kept there as the page scrolls and
  resizes. It is clipped to the element's clipping ancestors, so it sits
  inline with the rest of the page (under a sticky header, inside a scroll
  area). `player-position` chooses how it layers with the page:
  - `"overlay"` (default) - the view sits above the WebView.
  - `"behind"` - the view sits behind the WebView and shows through a
    transparent cut-out, so page content can be layered over the video.
- **`JsMediaCache`** - an HTML `<video>` inside the element, laid out and
  clipped by CSS like any other content. `player-position` does not apply.

`playback-mode` picks the tier:

| `playback-mode` | Tier | What happens |
|---|---|---|
| `"stream"` (default) | stream-while-cache | Plays while downloading. Native: the cache data source / resource loader feeds the native player. JS: MSE or the Service Worker feeds the `<video>`. |
| `"download"` | download-then-play | `cache.get()` fetches the whole file first, then the player plays the local file with no cache in the playback path, so seeks are instant and exact. |

On iOS the JS engine has no `MediaSource`, so a `"stream"` request for a
progressive file downloads first and then plays; it logs
`configOptionDowngraded` once at info. HLS and DASH cannot play that way
there - the element reports a `player-error` saying to use the native
engine.

Which cache the element reads from is the `cache` **property**, not an
attribute - an instance can't be spelled in HTML. Set it before `play()`:

```html
<!-- streaming (default) -->
<media-cache-player
  url="https://cdn.example.com/hero.mp4"
  style="width: 100%; aspect-ratio: 16/9;"
></media-cache-player>

<!-- download-then-play -->
<media-cache-player
  url="https://cdn.example.com/hero.mp4"
  playback-mode="download"
  style="width: 100%; aspect-ratio: 16/9;"
></media-cache-player>

<!-- native view behind the page, with page content drawn over it -->
<media-cache-player
  url="https://cdn.example.com/hero.mp4"
  player-position="behind"
  style="width: 100%; aspect-ratio: 16/9;"
></media-cache-player>

<!-- the full per-request option bundle (cacheKey/ttl/tags/headers/priority/
     retry/pinned, downloadMode, prefetchBytes, format, bitrate) - makes the
     video a first-class cache entry on either tier. A JSON string. -->
<media-cache-player
  url="https://cdn.example.com/hero.mp4"
  stream-options='{"cacheKey":"hero-v2","ttl":3600,"tags":["feed"]}'
  video-eviction-mode="chunk"
  style="width: 100%; aspect-ratio: 16/9;"
></media-cache-player>
```

```typescript
import type { MediaCachePlayerElement } from 'media-cache-capacitor';

const el = document.querySelector('media-cache-player') as MediaCachePlayerElement;
el.cache = cache;              // required before the first play()
await el.play();               // creates the player on first use
await el.pause();
await el.seek(5000);           // ms
await el.setFullscreen(true);
el.addEventListener('player-update', (e) => console.log(e.detail)); // {currentTime, duration, isPlaying}
el.addEventListener('player-error', (e) => console.error(e.detail.error));
el.addEventListener('player-cache-progress', (e) => console.log(e.detail)); // {cachedBytes, totalSize, percent, ranges}
await el.destroy();
```

`muted`, `loop`, `volume` and `rate` are attributes too, applied live.

#### Native player API

`NativeMediaCache` also exposes the plugin's player calls, for a native
player you manage yourself. The native view gets its frame from a
`<media-cache-player>` bound with `player-id`; a player with no element has
no frame and shows nothing.

```typescript
if (cache instanceof NativeMediaCache) {
  const { playerId } = await cache.createPlayer({
    url: 'https://cdn.example.com/hero.mp4',
    options: { downloadMode: 'progressive', fetchAheadSeconds: 10 },
  });
  el.setAttribute('player-id', playerId);   // the element now sizes and tracks it
  await cache.playerPlay({ playerId });
  await cache.playerSeek({ playerId, positionMs: 5000 });
  await cache.destroyPlayer({ playerId });
}
```

## API Reference

### Creating a cache
- `MediaCache.create({ ios?, android?, web?, default?, platform? })` → `Promise<MediaCache>` - calls the entry for the running platform.
- `NativeMediaCache.create(config?: NativeMediaCacheConfig)` → `Promise<NativeMediaCache>` - rejects in the browser.
- `JsMediaCache.create(config?: JsMediaCacheConfig)` → `Promise<JsMediaCache>`
- `chooseMediaCache(platforms)` - the same picker, untyped by entry; `platforms.platform` overrides the detected platform (for tests).
- `cache.destroy()`

### Cache operations
- `cache.get(url, options?)` → `Handle` - awaitable for `CachedMedia | null` (`null` on a soft miss or a cancel); `on` / `once` / `onChange` / `cancel()` / `setPriority()` while it loads.
- `cache.put(url | null, data, options?)` → `string` (the key). `data` is a base64 string, bytes, or `{ path }` (native only: a file to copy or move in).
- `cache.prefetch(urls | specs, sharedOptions?)`
- `cache.has(urlOrCacheKey)` → `boolean`
- `cache.getEntry(cacheKey)` / `cache.listAll()` / `cache.listChunks(cacheKey)`
- `cache.readRange(cacheKey, fromBytes, toBytes)` → `ArrayBuffer | null`
- `cache.resolveCacheKey(url, options?)` → `string`
- `cache.release(cacheKey)` - free what backs a resolved `src`. On the JS engine
  without a Service Worker, `get()` returns a `blob:` URL that holds the
  payload in memory until revoked, and `release()` revokes every blob URL
  minted for the key. On the native engine (file URLs) it does nothing, so
  call it unconditionally when the consuming element is done - `watchMedia`
  calls it from `destroy()`.
- `cache.invalidate(cacheKey)` / `cache.invalidateMany(cacheKeys)` → `number` / `cache.invalidateByTag(tag)` → `number`
- `cache.pin(cacheKey)` / `cache.unpin(cacheKey)`
- `cache.clear()`
- `cache.cancelDownload(cacheKey)` / `cache.cancelAllDownloads()`
- `cache.flushIndex()` / `cache.sync(options?)`

### Negative cache
- `cache.getFailure(urlOrCacheKey)` → `FailureRecord | null`
- `cache.clearFailure(urlOrCacheKey)` → `boolean` / `cache.clearFailures()` → `number`

### Stats & metrics
- `cache.stats()` → `CacheStats`
- `cache.metrics()` → `CacheMetrics`
- `cache.resetMetrics()`

### Events
- `cache.on(eventType, listener, options?)` → `() => void` (unsubscribe)
- `cache.once(eventType, { timeoutMs?, signal? })` → `Promise<CacheEvent>`

### Composite entries
- `cache.composite(parentCacheKey)` → `CompositeEntry` - `write` / `read` / `has` / `list` / `evict` members, and `writeChunk` / `readChunk` / `ranges` / `evictChunk` for byte ranges.
- `cache.createVideoMemberStore(config?)` → `VideoMemberStore` - HLS / DASH segments as members of one parent entry.

### Streaming
- `cache.stream?(url, options?: StreamingSessionOptions)` → `StreamHandle` (`cacheKey`, `getBufferedRanges()`, `getTotalSize()`, `destroy()`). Present on the native engine, and on the JS engine where the WebView has `MediaSource`. The native handle adds `requestRange()` and `playerIdle()`.
- `cache.prefetchStream(url, options?)` - registers a first-class cache entry and warms just the head. Head size comes from `options.prefetchBytes` (preferred) or `options.prefetchSeconds`.
- `cache.warmVideoSection(url, options?)` → `{ membersWarmed, membersFailed }` - warm an HLS / DASH time window.
- `cache.getBufferedRanges(cacheKey)` → `ByteRange[]` / `cache.getTotalSize(cacheKey)` → `number`
- `cache.setVideoEvictionMode(cacheKey, mode)` → `boolean` - switch an existing video between `'whole'` and `'chunk'` eviction. Resolves `false` when the entry is missing or already stored whole: the layout is settled at the first write and the bytes are never migrated.

`StreamingSessionOptions` extends `GetOptions` (ttl/tags/headers/priority/retry/pinned/strategy → a first-class streamed entry) with the streaming knobs `downloadMode`, `prefetchBytes`, `prefetchSeconds`, `fetchAheadSeconds`, `format`, `bitrate`, `videoStorageMode`, `videoEvictionMode` and `chunkSizeBytes`.

### Video shape

`videoStorageMode` ("how are the bytes laid out?"), `videoEvictionMode` ("what
unit does eviction reclaim?") and `chunkSizeBytes` (default 4 MiB) are available
both on the cache config and per item on `StreamingSessionOptions`, with the
item winning. Both modes take `'whole'` or `'chunk'`.

Leaving them out is not the same as passing `'whole'`. Asking for `'chunk'`
eviction without naming a storage mode promotes storage to `'chunk'` so the
request can be honoured; asking for it against an explicit `videoStorageMode:
'whole'` is refused with a warning and falls back to whole-video eviction.
HLS/DASH parents are always chunk-stored - `videoStorageMode` does not apply to
them - but their eviction mode is still a choice.

### Video player
- `<media-cache-player>` - the `cache` property names the instance. Attributes: `url`, `playback-mode` (`"stream"` | `"download"`), `player-position` (`"overlay"` | `"behind"`, native only), `mime-type`, `cache-strategy`, `stream-options` (JSON), `video-eviction-mode`, `muted`, `loop`, `volume`, `rate`, `player-id` (native: adopt an existing player). Methods `create()`, `play()`, `pause()`, `seek(ms)`, `setFullscreen(bool)`, `setMuted` / `setVolume` / `setRate` / `setLoop`, `destroy()`. Events `player-update`, `player-error`, `player-cache-progress`.
- `NativeMediaCache` only: `createPlayer(...)` → `{ playerId, cacheKey }`, `playerPlay` / `playerPause` / `playerSeek` / `playerSetFullscreen` / `playerSetMuted` / `playerSetVolume` / `playerSetRate` / `playerSetLoop`, `destroyPlayer`, `updatePlayerBounds`, `setPlayerTouchEnabled`.

### Native-only extras
`NativeMediaCache` also has `enqueueDownload`, `markActive`,
`checkStoragePressure`, and `runProactiveSweep` / `runIdleSweep` /
`runBackgroundSweep` for the native core's storage lifecycle.

### Helpers
- `watchMedia(cache, url, options?)` - a `CachedMediaState` watcher for an `<img>` / `<video>` src that follows revalidations and releases on `destroy()`.
- `stampUri(src, version)` / `deriveVersion(entry, result)` - cache-busting a src when an entry is revalidated.
- `setAdaptiveLibs({ hls?, dash? })` - hls.js / dash.js for the JS engine.

## Architecture

```
┌────────────────────────────────────────────────┐
│  Ionic / Capacitor App (TypeScript)            │
│  MediaCache.create({ ios, android, web })      │
└──────────┬──────────────────────┬──────────────┘
           │ JsMediaCache         │ NativeMediaCache
           ▼                      ▼
   ┌──────────────┐     ┌─────────────┬─────────────┐
   │ media-cache  │     │ media-cache-│ MediaCache- │
   │ (npm, in the │     │ android     │ Kit (Swift) │
   │ page/WebView)│     │ (JNI)       │ (C API)     │
   └──────────────┘     └──────┬──────┴──────┬──────┘
                               ▼             ▼
                      ┌──────────────────────────────────┐
                      │   libmediacache (C++ core)       │
                      │   TeeBuffer · RangeStore ·       │
                      │   DownloadManager · BlockingReader│
                      └──────────────────────────────────┘
```

The JS engine does everything in the page: storage, plus MSE or Service
Worker streaming. The native engine bridges to the same C++ core that powers
the standalone Android and iOS SDKs.

## Documentation

- **[Configurator](https://mediacache.dev/)** - pick Ionic / Capacitor and the
  features you need, and get the code for exactly that configuration.
- **[Ionic / Capacitor quick start](https://mediacache.dev/getting-started/quick-start/?platform=ionic)**.
- **[API reference](https://mediacache.dev/api/)**.
- **[Source on GitHub](https://github.com/MediaCacheDev/media-cache)** - the
  full docs are also in the repo's README.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
