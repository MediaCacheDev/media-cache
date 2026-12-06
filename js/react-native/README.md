<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>
<p align="center">
  <a href="https://mediacache.dev"><strong>mediacache.dev</strong></a>
</p>
<p align="center">
  <a href="https://www.npmjs.com/package/media-cache-react-native"><img src="https://img.shields.io/npm/v/media-cache-react-native" alt="npm version" /></a>
  <a href="https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  <a href="https://mediacache.dev/getting-started/quick-start/?platform=react-native"><img src="https://img.shields.io/badge/docs-mediacache.dev-0a7ea4" alt="Documentation" /></a>
  <a href="https://mediacache.dev/api/media-cache-react-native/"><img src="https://img.shields.io/badge/API-reference-0a7ea4" alt="API reference" /></a>
</p>

# media-cache-react-native

**Native media caching for React Native and Expo, built for video first.**

Instant video playback with **stream-while-caching** through the platform
players, ExoPlayer on Android and AVPlayer on iOS, plus **partial caching** by
byte range or by seconds, **prefetching** that warms the first seconds of a
video, and **HLS** (and DASH on Android and the web, as AVPlayer has
no DASH). Images, audio, API responses and any other file go
through the same cache, so one cache holds all of your app's assets and works
offline. It has everything a serious cache needs: stale-while-revalidate and
the other caching strategies, TTL and cache-header handling, eviction policies
with storage-pressure response and pinning, invalidation by key or tag,
signed-URL resolution for expiring links, negative caching, retry with network
reconnect, events, metrics, and cache plugins. Hooks and a matching `with*` HOC
cover function and class components alike.

This is the native engine of [MediaCache](https://mediacache.dev) for React
Native: its C++ core on iOS and Android, over the same native SDKs as the iOS
and Android libraries. It works on the New Architecture (bridgeless or bridge
mode) and the Old Architecture, on Hermes and JavaScriptCore, with React Native
0.71 or later; the architecture is detected at runtime. The JavaScript engine,
the hooks and React Native Web come from
[`media-cache`](https://www.npmjs.com/package/media-cache), and one
`MediaCache.create` call picks the engine for each platform.

**[Website](https://mediacache.dev/getting-started/quick-start/?platform=react-native)** · **[Full documentation on GitHub](https://github.com/MediaCacheDev/media-cache#readme)** · **[API reference](https://mediacache.dev/api/media-cache-react-native/)**

## Install

```bash
npm install media-cache media-cache-react-native
```

`media-cache-react-native` is the C++ engine and the native video components.
`media-cache` is the JavaScript engine, the hooks, and the web side of the
video components. An app that only targets iOS and Android, and doesn't use the
hooks, can leave `media-cache` out.

On iOS, the native SDK comes from our CocoaPods spec repo rather than CocoaPods
Trunk, so the Podfile needs its `source` line. With Expo, add the config plugin
to `app.json`, and every prebuild writes it:

```json
{ "expo": { "plugins": ["media-cache-react-native"] } }
```

Without Expo, or with an `ios/` folder you commit, run the setup command once,
then install the pods:

```bash
npx media-cache-react-native setup-ios
cd ios && pod install && cd ..
```

Android needs no setup: Gradle fetches the native SDK on the next build.

## Usage

Create one cache at startup. `MediaCache.create` takes a factory for each
platform and calls only the one for the platform the app is running on: the
C++ engine on iOS and Android, the JavaScript engine on the web.

```tsx
import { useEffect, useState } from "react";
import { CacheProvider, MediaCache, JsMediaCache } from "media-cache/react-native";
import { NativeMediaCache } from "media-cache-react-native";

export default function App() {
  const [cache, setCache] = useState<MediaCache | null>(null);

  useEffect(() => {
    MediaCache.create({
      ios: () => NativeMediaCache.create({
        name: "mediacache",
        location: "cache",          // "cache" | "files" | "documents"
        maxSizeBytes: 500 * 1024 * 1024,
      }),
      android: () => NativeMediaCache.create({
        name: "mediacache",
        location: "cache",
        maxSizeBytes: 500 * 1024 * 1024,
      }),
      web: () => {
        // Inside the factory, so browser code never runs on a device
        const { CacheApiStorageAdapter } = require("media-cache/web");
        return JsMediaCache.create({
          name: "mediacache",
          storage: new CacheApiStorageAdapter(),
          maxSizeBytes: 500 * 1024 * 1024,
        });
      },
    }).then(setCache);
  }, []);

  if (!cache) return null; // or a splash screen

  return (
    <CacheProvider value={cache}>
      <Gallery />
    </CacheProvider>
  );
}
```

Below the provider, the hooks find the cache themselves. The video components
render ExoPlayer and AVPlayer on a device and a `<video>` element on the web,
from the same JSX:

```tsx
import { Image } from "react-native";
import { useCachedMedia } from "media-cache/react-native";
import { CachedVideo, StreamingVideo } from "media-cache-react-native";

function Gallery() {
  const { src } = useCachedMedia("https://cdn.example.com/hero.jpg");

  return (
    <>
      <Image source={{ uri: src }} style={{ width: 320, height: 180 }} />

      {/* Starts playing at once and caches while it plays */}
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
  );
}
```

Anything else goes through the same instance: `await cache.get(url)` resolves
to the cached entry, whose `src` is a local file, and whose `json()`, `text()`
and `data()` read the body.

## Documentation

- **[React Native quick start](https://mediacache.dev/getting-started/quick-start/?platform=react-native)**
  on mediacache.dev, which also has guides for every feature, and a
  configurator that writes the install, setup and usage code for the features
  you pick, including Expo Go and React Native Web setups.
- **[API reference](https://mediacache.dev/api/media-cache-react-native/)**.
- **[The full documentation on GitHub](https://github.com/MediaCacheDev/media-cache#readme)**,
  in one README.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
