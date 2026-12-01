<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>

# media_cache

**Native media caching for Flutter - built for video first.**

The Flutter binding of [MediaCache](https://mediacache.dev), running its C++
core on Android and iOS. Cache images, video, audio, API
responses and any other file, with stream-while-caching and partial caching for
video, prefetching, offline support, caching strategies (stale-while-revalidate
and the rest), TTL and cache-header handling, eviction, pinning, tag
invalidation, negative caching, events and metrics.

It wraps the same native SDKs the standalone Android and iOS apps use. Flutter
desktop and Flutter Web are not supported.

For video playback through the cache, add
[`media_cache_video_player`](https://pub.dev/packages/media_cache_video_player).

**Docs:** [mediacache.dev](https://mediacache.dev) · **Source:** [github.com/MediaCacheDev/media-cache](https://github.com/MediaCacheDev/media-cache) (the full docs are also in the repo's README)

## Install

```bash
flutter pub add media_cache path_provider
```

It needs Flutter 3.44 or later, and `minSdk` 24 on Android.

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

final cache = await MediaCache.create(
  CacheConfig(
    location: CacheLocation.cache, // or .files, to survive an OS reclaim
    maxSizeBytes: 500 * 1024 * 1024,
  ),
);

// Any file - `src` is a local path, e.g. for Image.file(File(src))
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

## Documentation

- **[Configurator](https://mediacache.dev/)** - pick Flutter and the features
  you need, and get the install, setup and usage code for exactly that
  configuration.
- **[Flutter quick start](https://mediacache.dev/getting-started/quick-start/?platform=flutter)**.
- **[API reference](https://mediacache.dev/api/)**.
- **[Source on GitHub](https://github.com/MediaCacheDev/media-cache)** - the
  full docs are also in the repo's README.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
