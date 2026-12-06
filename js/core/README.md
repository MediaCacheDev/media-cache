<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>
<p align="center">
  <a href="https://mediacache.dev"><strong>mediacache.dev</strong></a>
</p>
<p align="center">
  <a href="https://www.npmjs.com/package/media-cache"><img src="https://img.shields.io/npm/v/media-cache" alt="npm version" /></a>
  <a href="https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  <a href="https://mediacache.dev"><img src="https://img.shields.io/badge/docs-mediacache.dev-0a7ea4" alt="Documentation" /></a>
  <a href="https://mediacache.dev/api/media-cache/"><img src="https://img.shields.io/badge/API-reference-0a7ea4" alt="API reference" /></a>
</p>

# media-cache

**The media cache for the web, built for video first, with bindings for React, Angular, Vue, Svelte, Solid and Preact.**

Instant video playback with **stream-while-caching**, **partial caching** by
byte range or by seconds, **prefetching** that warms the first seconds of a
video, and **HLS and DASH** through hls.js, dash.js or Shaka, all played by the
browser's own `<video>` (through MSE, or an optional Service Worker). Video is
the hardest thing it caches, not the only thing: images, audio, API responses
and any other file go through the same cache, so one cache holds all of your
app's assets and works offline. It has everything a serious cache needs:
stale-while-revalidate and the other caching strategies, TTL and cache-header
handling, eviction policies with storage-pressure response and pinning,
invalidation by key or tag, signed-URL resolution for expiring links, negative
caching, retry with network reconnect, events, metrics, cache plugins for
encryption, compression and auditing, and pluggable storage: Cache API,
IndexedDB, OPFS and in-memory in the browser, the filesystem in Node and
Electron, or an adapter of your own.

This is the JavaScript engine of [MediaCache](https://mediacache.dev), the
cache that also runs natively on iOS, Android, React Native, Flutter, Ionic /
Capacitor and desktop C++, with the same API on every platform.

**[Website](https://mediacache.dev)** · **[Full documentation on GitHub](https://github.com/MediaCacheDev/media-cache#readme)** · **[API reference](https://mediacache.dev/api/media-cache/)**

## Every major framework

The framework bindings are subpaths of this one package, so there is nothing
else to install. Each covers images and both kinds of video: streaming
(stream-while-caching) and cached (download-then-play).

| Framework | Import | What you get |
| :-- | :-- | :-- |
| React | `media-cache/react` | `<CacheProvider>`, `useCachedMedia`, `useCachedVideo`, `useVideoStream`, a `with*` HOC for every hook, `<CachedImage>`, `<CachedVideo>`, `<StreamingVideo>` |
| Angular | `media-cache/angular` | `provideMediaCache()` and `MediaCacheService`, with observables for media and video |
| Vue | `media-cache/vue` | `createCachePlugin()`, composables, `<CachedImage>`, `<CachedVideo>`, `<StreamingVideo>`, Pinia and Vuex adapters |
| Svelte | `media-cache/svelte` | stores for media, video and streams, and a `cachedSrc` action |
| Solid | `media-cache/solid` | `createCachedMedia`, `createCachedVideo`, `createVideoStream`, `<CachedImage>`, `<CachedVideo>`, `<StreamingVideo>` |
| Preact | `media-cache/preact` | `<MediaCacheProvider>`, the React hooks for Preact, `<CachedImage>`, `<CachedVideo>`, `<StreamingVideo>` |

The state layer also binds to Redux, Zustand and MobX. Other entry points:
`media-cache/web` (browser storage), `media-cache/node` (Node and Electron),
`media-cache/sw` and `media-cache/sw-register` (the optional Service Worker),
`media-cache/hls`, `/dash` and `/shaka` (adaptive streaming), and
`media-cache/react-native` (the JS engine for React Native, see
[`media-cache-react-native`](https://www.npmjs.com/package/media-cache-react-native)
for the native one).

## Install

```bash
npm install media-cache
```

## Usage

```typescript
import { MediaCache } from "media-cache"
import { CacheApiStorageAdapter } from "media-cache/web"

const cache = MediaCache.create({
  storage: new CacheApiStorageAdapter({ cacheName: "my-cache" }),
  maxSizeBytes: 500 * 1024 * 1024,
  strategy: "cache-first",
})

// An image, or any file. Without a Service Worker, `src` is a blob: URL that
// holds the bytes in memory until you release it.
const handle = cache.get("https://cdn.example.com/hero.jpg")
await handle
img.src = handle.src!
handle.release() // when the element is done with it

// A video that starts playing at once and caches while it plays
const stream = cache.stream("https://cdn.example.com/movie.mp4", {
  prefetchSeconds: 3,     // before playback: warm the first 3 seconds
  fetchAheadSeconds: 10,  // during playback: stay ~10 seconds ahead
})
await stream.ready
video.src = stream.src

// A JSON API response, served from the cache and refreshed behind it
const config = await (await cache.get("https://api.example.com/config.json", {
  strategy: "stale-while-revalidate",
})).json()
```

In React, the same cache goes in a provider, and the hooks and components
release what they use when they unmount:

```tsx
import { CacheProvider, useCachedMedia, StreamingVideo, CachedVideo } from "media-cache/react"

const App = () => (
  <CacheProvider value={cache}>
    <Gallery />
  </CacheProvider>
)

function Gallery() {
  const { src } = useCachedMedia("https://cdn.example.com/hero.jpg")
  return (
    <>
      <img src={src} />
      <StreamingVideo source={{ uri: "https://cdn.example.com/movie.webm" }} options={{ mimeType: 'video/webm; codecs="vp9"' }} controls />
      <CachedVideo source={{ uri: "https://cdn.example.com/clip.mp4" }} controls />
    </>
  )
}
```

## Documentation

- **[mediacache.dev](https://mediacache.dev)**: guides for every feature, and a
  configurator that writes the install, setup and usage code for your
  framework and the features you pick.
- **[Quick start](https://mediacache.dev/getting-started/quick-start/?platform=vanilla)**
  for vanilla JS and each framework.
- **[API reference](https://mediacache.dev/api/media-cache/)**.
- **[The full documentation on GitHub](https://github.com/MediaCacheDev/media-cache#readme)**,
  in one README.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
