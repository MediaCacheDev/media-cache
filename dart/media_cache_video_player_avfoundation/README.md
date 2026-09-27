<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>

# media_cache_video_player_avfoundation

The iOS implementation of
[`media_cache_video_player`](https://pub.dev/packages/media_cache_video_player):
AVPlayer reading through [MediaCache](https://mediacache.dev)'s C++ core, so
video plays while it caches and replays from disk.

A fork of
[`video_player_avfoundation`](https://pub.dev/packages/video_player_avfoundation)
2.9.4. The version tracks the upstream release it is based on; our own releases
on that base add `+N`. macOS is not supported.

**Docs:** [mediacache.dev](https://mediacache.dev) · **Source:** [github.com/MediaCacheDev/media-cache](https://github.com/MediaCacheDev/media-cache) (the full docs are also in the repo's README)

## Usage

This package is
[endorsed](https://docs.flutter.dev/packages-and-plugins/developing-packages#endorsed-federated-plugin),
so you don't depend on it directly. Add `media_cache_video_player` and it is
included automatically:

```bash
flutter pub add media_cache media_cache_video_player
```

Full documentation is on **[mediacache.dev](https://mediacache.dev)** - start
with the [Flutter quick start](https://mediacache.dev/getting-started/quick-start/?platform=flutter),
or use the [configurator](https://mediacache.dev/) to get the code for exactly
the configuration you need. The same docs are also in the README of the
[source repo](https://github.com/MediaCacheDev/media-cache).

## License

BSD 3-Clause, the same as `video_player_avfoundation` - see
[LICENSE](https://github.com/MediaCacheDev/media-cache/blob/main/dart/media_cache_video_player_avfoundation/LICENSE).
