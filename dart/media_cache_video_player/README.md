<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>

# media_cache_video_player

**Flutter's `video_player`, playing through [MediaCache](https://mediacache.dev).**

A fork of [`video_player`](https://pub.dev/packages/video_player) 2.11.1 with
two extra constructors that route playback through a
[`media_cache`](https://pub.dev/packages/media_cache) cache, on Android
(ExoPlayer) and iOS (AVPlayer):

- `VideoPlayerController.cached` - **stream-while-caching**. Playback starts
  immediately, and the native player reads through the cache while it fills
  behind the playhead. The next play is served from disk.
- `VideoPlayerController.cachedDownload` - **download-then-play**. The whole
  file is cached first, then played as a local file. Best for short clips.

Everything else is `video_player`'s own API, unchanged: the `VideoPlayer`
widget, `VideoPlayerValue`, closed captions, and the `networkUrl` / `file` /
`asset` constructors. Use this package **instead of** `video_player`, not
alongside it - the two register the same native classes, so packages that
depend on `video_player` themselves (`chewie`, for example) can't be used in
the same app.

The version tracks the upstream release it is based on; our own releases on
that base add `+N`. Web and desktop are not supported.

**Docs:** [mediacache.dev](https://mediacache.dev) · **Source:** [github.com/MediaCacheDev/media-cache](https://github.com/MediaCacheDev/media-cache) (the full docs are also in the repo's README)

## Install

```bash
flutter pub add media_cache media_cache_video_player path_provider
```

It needs Flutter 3.44 or later, and on iOS a minimum deployment target of 15.0;
see [`media_cache`](https://pub.dev/packages/media_cache) for the iOS setup.

## Usage

```dart
import 'package:media_cache/media_cache.dart';
import 'package:media_cache_video_player/media_cache_video_player.dart';

final cache = await MediaCache.create();

final controller = VideoPlayerController.cached(
  cache,
  Uri.parse('https://cdn.example.com/movie.mp4'),
  downloadMode: VideoDownloadMode.progressive,
);
await controller.initialize();
await controller.play();

// In your widget tree:
AspectRatio(
  aspectRatio: controller.value.aspectRatio,
  child: VideoPlayer(controller),
);
```

## Documentation

- **[Configurator](https://mediacache.dev/)** - pick Flutter and the features
  you need, and get the install, setup and usage code for exactly that
  configuration.
- **[Flutter quick start](https://mediacache.dev/getting-started/quick-start/?platform=flutter)**.
- **[Video streaming](https://mediacache.dev/video/video-streaming/?platform=flutter)** -
  download modes, prefetching, HLS/DASH and eviction.
- **[Source on GitHub](https://github.com/MediaCacheDev/media-cache)** - the
  full docs are also in the repo's README.

## License

BSD 3-Clause, the same as `video_player` - see
[LICENSE](https://github.com/MediaCacheDev/media-cache/blob/main/dart/media_cache_video_player/LICENSE).
