# Changelog

All notable changes to `MediaCacheKit` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - Unreleased

Initial release: the Apple SDK of [MediaCache](https://mediacache.dev).

- A Swift API over the C++ core, for iOS 15 and macOS 12 and later, shipped as
  prebuilt xcframeworks through Swift Package Manager and CocoaPods.
- Stream-while-caching through AVPlayer, partial and byte-range caching,
  prefetching and HLS.
- Transparent video through the cache: `registerRangeDataSource()` makes the
  cache a range-source data source for alpha-video and alpha-video-gpu.
- Images, API responses and any other file through the same cache, with
  offline support, caching strategies, TTL, eviction, pinning, tag
  invalidation, negative caching, events and metrics.

[1.0.0]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.0
