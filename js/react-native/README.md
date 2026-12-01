<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>

# media-cache-react-native

**Native media caching for React Native - built for video first.**

The C++ engine of [MediaCache](https://mediacache.dev) for iOS and Android.
Stream-while-caching through the platform players (AVPlayer and ExoPlayer),
partial and byte-range caching, prefetching, and HLS/DASH - plus images, API
responses and any other file through the same cache, with offline support,
caching strategies, TTL, eviction, pinning, tag invalidation, negative caching,
events and metrics.

- React Native 0.71 or later, on the New Architecture (bridgeless or bridge
  mode) and the Old Architecture, with Hermes or JavaScriptCore. The
  architecture is detected at runtime; there is nothing to configure.
- On React Native Web the same imports resolve to the JavaScript engine in
  [`media-cache`](https://www.npmjs.com/package/media-cache), so one codebase
  covers device and browser.

**Docs:** [mediacache.dev](https://mediacache.dev) · **Source:** [github.com/MediaCacheDev/media-cache](https://github.com/MediaCacheDev/media-cache) (the full docs are also in the repo's README)

## Install

```bash
npm install media-cache-react-native
```

On iOS, the native SDK comes from our CocoaPods spec repo rather than CocoaPods
Trunk, so the Podfile needs its `source` line. With Expo, add the config plugin
to `app.json` and every prebuild writes it:

```json
{ "expo": { "plugins": ["media-cache-react-native"] } }
```

Without Expo, run the setup command once, then install the pods:

```bash
npx media-cache-react-native setup-ios
cd ios && pod install && cd ..
```

Add [`media-cache`](https://www.npmjs.com/package/media-cache) as well if you
want the reactive hooks (`useCachedMedia` and friends) or React Native Web.

## Usage

```tsx
import { useEffect, useState } from "react"
import {
  NativeMediaCache,
  CacheProvider,
  StreamingVideo,
  CachedVideo,
} from "media-cache-react-native"

export default function App() {
  const [cache, setCache] = useState<NativeMediaCache | null>(null)

  useEffect(() => {
    NativeMediaCache.create({ name: "mediacache", maxSizeBytes: 500 * 1024 * 1024 }).then(setCache)
  }, [])

  if (!cache) return null

  return (
    <CacheProvider value={cache}>
      <Player />
    </CacheProvider>
  )
}

function Player() {
  return (
    <>
      {/* Starts playing immediately and caches while it plays */}
      <StreamingVideo
        source={{ cacheKey: "movie", url: "https://cdn.example.com/movie.mp4", downloadMode: "progressive" }}
        style={{ width: "100%", aspectRatio: 16 / 9 }}
        controls
      />

      {/* Caches the whole file first, then plays it from disk */}
      <CachedVideo
        source={{ cacheKey: "clip", url: "https://cdn.example.com/clip.mp4" }}
        style={{ width: "100%", aspectRatio: 16 / 9 }}
        controls
      />
    </>
  )
}
```

Anything else goes through the same instance - `await cache.get(url)` resolves
to the cached entry, whose `src` is a local file path.

## Documentation

- **[Configurator](https://mediacache.dev/)** - pick React Native and the
  features you need, and get the install, setup and usage code for exactly
  that configuration, including the JS-engine and React Native Web variants.
- **[React Native quick start](https://mediacache.dev/getting-started/quick-start/?platform=react-native)**.
- **[API reference](https://mediacache.dev/api/)**.
- **[Source on GitHub](https://github.com/MediaCacheDev/media-cache)** - the
  full docs are also in the repo's README.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
