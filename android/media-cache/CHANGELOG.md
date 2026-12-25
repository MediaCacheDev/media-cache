# Changelog

All notable changes to `media-cache-android` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-25

### Fixed

- A crash (SIGSEGV) when a `VideoMemberDataSourceFactory` or
  `VideoMemberStore` was closed while ExoPlayer was still loading a segment
  through it, as happens when an HLS or DASH player is released mid-load
  ([media_cache_video_player#1](https://github.com/MediaCacheDev/media_cache_video_player/issues/1)). Closing is now safe from any thread: a fetch already running
  finishes, and later calls fail cleanly (`fetchThrough` throws
  `VideoMemberException`, which the data source reports as an `IOException`).
- `MediaCacheDataSourceFactory`'s full-mode background download could be
  started and retired from different threads at once; both are now serialised.

### Added

- `MediaCacheDataSourceFactory.close()` (the factory is now `Closeable`): stops
  the full-mode background download for good, so a data source still finishing
  on a loader thread can't start it again. Call it when the player is
  released. `destroyBackgroundSession()` keeps its old behaviour.

## [1.0.0] - 2026-12-06

Initial release: the Android SDK of [MediaCache](https://mediacache.dev),
published as `dev.mediacache:media-cache`.

- A Kotlin API over the C++ core, for Android API 24 and later.
- Stream-while-caching through ExoPlayer (Media3), partial and byte-range
  caching, prefetching and HLS/DASH.
- Transparent video through the cache: `registerRangeDataSource()` makes the
  cache a range-source data source for alpha-video and alpha-video-gpu.
- Images, API responses and any other file through the same cache, with
  offline support, caching strategies, TTL, eviction, pinning, tag
  invalidation, negative caching, events and metrics.
- Native libraries for arm64-v8a, armeabi-v7a, x86_64 and x86. The Android
  libraries are 16 KB page aligned, as Google Play requires for Android 15+.

[1.0.1]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.1
[1.0.0]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.0
