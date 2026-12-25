# Changelog

All notable changes to `media_cache` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-25

### Fixed

- Closing a `VideoMemberStore` while a `fetchThrough` or `warmVideoSection`
  call on it is still running no longer crashes the app, on Android or iOS
  ([media_cache_video_player#1](https://github.com/MediaCacheDev/media_cache_video_player/issues/1)). The running call finishes, and later calls on the closed store
  fail cleanly.
- Requires media-cache-android and MediaCacheKit 1.0.1.

## [1.0.0] - 2026-12-06

Initial release: the Flutter binding of [MediaCache](https://mediacache.dev).

- The C++ core on Android and iOS, through the native SDKs. Flutter desktop and
  Flutter Web are not supported.
- Requires Flutter 3.44 or later. On iOS, Swift Package Manager (Flutter's
  default) or CocoaPods, with a minimum deployment target of 15.0. On Android,
  the Android Gradle Plugin 9 with its built-in Kotlin, and `minSdk` 24.
- Images, video, audio, API responses and any other file, with streaming
  sessions and partial caching for video, prefetching, offline support,
  caching strategies, TTL, eviction, pinning, tag invalidation, negative
  caching, events and metrics.
- Pair with `media_cache_video_player` for playback through the cache.

[1.0.1]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.1
[1.0.0]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.0
