<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>

# media-cache

**A media cache for the web - built for video first.**

Stream-while-caching with instant playback, byte-range and seconds-based partial
caching, prefetching, and HLS/DASH through the platform's own `<video>`. Video
is the hardest thing it does, not the only thing: images, audio, API responses
and any other file go through the same cache, with offline support, caching
strategies (stale-while-revalidate and the rest), TTL and cache-header handling,
eviction, pinning, tag invalidation, negative caching, signed-URL resolution,
events and metrics.

This is the JavaScript engine of [MediaCache](https://mediacache.dev). It runs
in the browser (Cache API, IndexedDB, OPFS or in-memory storage, with an
optional Service Worker), in Node and Electron (filesystem storage), and under
React Native as the JS engine.

**Docs:** [mediacache.dev](https://mediacache.dev) · **Source:** [github.com/MediaCacheDev/media-cache](https://github.com/MediaCacheDev/media-cache) (the full docs are also in the repo's README)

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
  defaultStrategy: "cache-first",
})

// An image (or any file)
const image = cache.get("https://cdn.example.com/hero.jpg")
await image
img.src = image.src!

// A video that starts playing immediately and caches while it plays
const stream = cache.stream("https://cdn.example.com/movie.mp4", { prefetchSeconds: 3 })
await stream.ready
video.src = stream.src

// A JSON API response
const config = await (await cache.get("https://api.example.com/config.json", {
  strategy: "stale-while-revalidate",
})).json()
```

Framework bindings are subpaths of this one package - nothing else to install:

| Import | For |
|---|---|
| `media-cache/react` | React hooks and components (`useCachedMedia`, `<CachedImage>`, `<StreamingVideo>`, ...) |
| `media-cache/vue`, `/angular`, `/svelte`, `/solid`, `/preact` | The same for each framework |
| `media-cache/web` | Browser storage adapters |
| `media-cache/node` | Filesystem storage for Node and the Electron main process |
| `media-cache/sw`, `/sw-register` | The optional Service Worker |
| `media-cache/hls`, `/dash`, `/shaka` | Adaptive streaming integrations |
| `media-cache/react-native` | The JS engine and hooks for React Native |

## Documentation

- **[Configurator](https://mediacache.dev/)** - pick your framework and the
  features you need, and get the install, setup and usage code for exactly
  that configuration.
- **[Quick start](https://mediacache.dev/getting-started/quick-start/?platform=react)**
  for each framework.
- **[API reference](https://mediacache.dev/api/)**.
- **[Source on GitHub](https://github.com/MediaCacheDev/media-cache)** - the
  full docs are also in the repo's README.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
