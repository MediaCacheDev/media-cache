<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>
<p align="center">
  <a href="https://mediacache.dev"><strong>mediacache.dev</strong></a>
</p>
<p align="center">
  <a href="https://www.npmjs.com/package/media-cache-capacitor"><img src="https://img.shields.io/npm/v/media-cache-capacitor" alt="npm version" /></a>
  <a href="https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  <a href="https://mediacache.dev/getting-started/quick-start/?platform=ionic"><img src="https://img.shields.io/badge/docs-mediacache.dev-0a7ea4" alt="Documentation" /></a>
  <a href="https://mediacache.dev/api/media-cache-capacitor/"><img src="https://img.shields.io/badge/API-reference-0a7ea4" alt="API reference" /></a>
</p>

# media-cache-capacitor

**Native media caching for Ionic and Capacitor apps, built for video first.**

Instant video playback with **stream-while-caching** through a real native
player, ExoPlayer on Android and AVPlayer on iOS, laid out inline with your
page, plus **partial caching** by byte range or by seconds, **prefetching**
that warms the first seconds of a video, and **HLS** (and DASH on Android and
the web, as AVPlayer has no DASH). Images, audio,
API responses and any other file go through the same cache, so one cache holds
all of your app's assets and works offline. It has everything a serious cache
needs: stale-while-revalidate and the other caching strategies, TTL and
cache-header handling, eviction policies with storage-pressure response and
pinning, invalidation by key or tag, signed-URL resolution for expiring links,
negative caching, retry with network reconnect, events, metrics, and cache
plugins. It works with Angular, React, Vue or no framework at all.

This is the Capacitor plugin of [MediaCache](https://mediacache.dev). One
TypeScript interface, `MediaCache`, has two engines behind it, and
`MediaCache.create` picks one per platform:

| Engine | Runs on | What it is |
| :-- | :-- | :-- |
| `NativeMediaCache` | iOS, Android | MediaCache's C++ core, through the same native SDKs as the iOS and Android libraries |
| `JsMediaCache` | the web, or the WebView on a device | the [`media-cache`](https://www.npmjs.com/package/media-cache) JavaScript engine, streaming video through MSE or a Service Worker |

**[Website](https://mediacache.dev/getting-started/quick-start/?platform=ionic)** · **[Full documentation on GitHub](https://github.com/MediaCacheDev/media-cache#readme)** · **[API reference](https://mediacache.dev/api/media-cache-capacitor/)**

## Install

```bash
npm install media-cache media-cache-capacitor
npx media-cache-capacitor setup-ios   # CocoaPods apps only; harmless with SPM
npx cap sync
```

The plugin supports Capacitor 6, 7 and 8, on iOS 15 or later and Android API 24
or later. Capacitor 8 apps already start there; on Capacitor 6 and 7, raise the
iOS deployment target to 15.0 (and `platform :ios, '15.0'` in a CocoaPods
Podfile) and `minSdkVersion` to 24 in `android/variables.gradle` before
syncing.

On iOS it works with either package manager. With Swift Package Manager, the
default for Capacitor 8 apps, `npx cap sync` is all it needs. With CocoaPods,
the native SDK comes from our own spec repo rather than CocoaPods Trunk, and
`setup-ios` adds its `source` line to `ios/App/Podfile`.

## Usage

```typescript
import { MediaCache, NativeMediaCache, JsMediaCache } from 'media-cache-capacitor';

// Create the cache once at startup. Only the factory for the running
// platform is called.
const shared = { name: 'mediacache', maxSizeBytes: 500 * 1024 * 1024, strategy: 'cache-first' } as const;
const cache = await MediaCache.create({
  ios: () => NativeMediaCache.create(shared),
  android: () => NativeMediaCache.create(shared),
  web: () => JsMediaCache.create(shared),
});

// An image, or any file: `src` goes straight into <img src>
const image = await cache.get('https://cdn.example.com/hero.jpg');
console.log(image?.src, image?.fromCache);

// A JSON API response, served from the cache and refreshed behind it
const api = await cache.get('https://api.example.com/config.json', { strategy: 'stale-while-revalidate' });
const config = await api?.json();
```

Video plays through the `<media-cache-player>` element that ships with the
plugin: a native AVPlayer or ExoPlayer view that follows the element's position
on the native engine, and a `<video>` element on the JS engine, both reading
through the cache. Streaming is the default, so playback starts at once and the
cache fills behind it; `playback-mode="download"` caches the whole file first.

```html
<media-cache-player
  url="https://cdn.example.com/movie.mp4"
  style="width: 100%; aspect-ratio: 16/9;"
></media-cache-player>
```

```typescript
import type { MediaCachePlayerElement } from 'media-cache-capacitor';

const player = document.querySelector('media-cache-player') as MediaCachePlayerElement;
player.cache = cache; // a property, not an attribute: set it before play()
await player.play();
```

## Documentation

- **[Ionic / Capacitor quick start](https://mediacache.dev/getting-started/quick-start/?platform=ionic)**
  on mediacache.dev, which also has guides for every feature, and a
  configurator that writes the install, setup and usage code for the features
  you pick.
- **[API reference](https://mediacache.dev/api/media-cache-capacitor/)**.
- **[The full documentation on GitHub](https://github.com/MediaCacheDev/media-cache#readme)**,
  in one README, including the player element's attributes, events and
  layering, the per-engine configs, and running the JS engine on a device.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
