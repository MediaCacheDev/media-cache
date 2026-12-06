<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>
<p align="center">
  <a href="https://mediacache.dev"><strong>mediacache.dev</strong></a>
</p>
<p align="center">
  <a href="https://pub.dev/packages/media_cache"><img src="https://img.shields.io/pub/v/media_cache" alt="pub.dev version" /></a>
  <a href="https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  <a href="https://mediacache.dev/getting-started/quick-start/?platform=flutter"><img src="https://img.shields.io/badge/docs-mediacache.dev-0a7ea4" alt="Documentation" /></a>
  <a href="https://mediacache.dev/api/dart/index.html"><img src="https://img.shields.io/badge/API-reference-0a7ea4" alt="API reference" /></a>
</p>

# media_cache

**Native media caching for Flutter on Android and iOS, built for video first.**

Instant video playback with **stream-while-caching**, plus **partial caching**
by byte range or by seconds, **prefetching** that warms the first seconds of a
video, and **HLS** (and DASH on Android), played through Flutter's own `video_player` with
[`media_cache_video_player`](https://pub.dev/packages/media_cache_video_player).
Images, audio, API responses and any other file go through the same cache, so
one cache holds all of your app's assets and works offline. It has everything a
serious cache needs: stale-while-revalidate and the other caching strategies,
TTL and cache-header handling, eviction policies with storage-pressure response
and pinning, invalidation by key or tag, signed-URL resolution for expiring
links, negative caching, retry with network reconnect, events, metrics, and
cache plugins.

This is the Flutter package of [MediaCache](https://mediacache.dev). It runs
MediaCache's C++ core on Android and iOS, through the same native SDKs as the
Android and iOS libraries. Flutter desktop and Flutter Web are not supported.

**[Website](https://mediacache.dev/getting-started/quick-start/?platform=flutter)** · **[Full documentation on GitHub](https://github.com/MediaCacheDev/media-cache#readme)** · **[API reference](https://mediacache.dev/api/dart/index.html)**

## Install

```bash
flutter pub add media_cache path_provider
```

It needs Flutter 3.44 or later. Android needs no further setup beyond the
`minSdk` 24 that `flutter create` writes.

On iOS, set the app's minimum deployment target to 15.0 (Runner target →
General → Minimum Deployments; `flutter create` writes 13.0). Flutter fetches
the native SDK through Swift Package Manager.

If you have turned Swift Package Manager off, add our CocoaPods spec repo, with
the CDN, at the top of `ios/Podfile` (the native SDK isn't on CocoaPods Trunk),
and raise the platform there:

```ruby
source 'https://cdn.cocoapods.org/'
source 'https://github.com/MediaCacheDev/podspecs.git'

platform :ios, '15.0'
```

## Usage

```dart
import 'package:media_cache/media_cache.dart';

// The config is optional: `await MediaCache.create()` gives you the defaults.
final cache = await MediaCache.create(
  CacheConfig(
    location: CacheLocation.cache, // or .files, to survive an OS reclaim
    maxSizeBytes: 500 * 1024 * 1024,
  ),
);

// An image, or any file: `src` is a local path, e.g. for Image.file(File(src))
final image = await cache.get('https://cdn.example.com/image.jpg');
print(image?.src);
print(image?.fromCache); // true on later calls

// A JSON API response, served from the cache and refreshed behind it
final api = await cache.get(
  'https://api.example.com/config.json',
  options: const GetOptions(strategy: CacheStrategy.staleWhileRevalidate),
);
final Map<String, dynamic> config = await api!.json();
```

To play videos through the cache, add
[`media_cache_video_player`](https://pub.dev/packages/media_cache_video_player):
its `CachedVideoPlayerController` is a `VideoPlayerController`, so it works with
`VideoPlayer`, `chewie` and anything else built on `video_player`.

## Documentation

- **[Flutter quick start](https://mediacache.dev/getting-started/quick-start/?platform=flutter)**
  on mediacache.dev, which also has guides for every feature, and a
  configurator that writes the install, setup and usage code for the features
  you pick.
- **[API reference](https://mediacache.dev/api/dart/index.html)**.
- **[The full documentation on GitHub](https://github.com/MediaCacheDev/media-cache#readme)**,
  in one README.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
