# Changelog

All notable changes to `media-cache-capacitor` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-25

### Fixed

- Android: a crash when an HLS or DASH player was destroyed while a segment
  was still loading ([media_cache_video_player#1](https://github.com/MediaCacheDev/media_cache_video_player/issues/1)), fixed by media-cache-android 1.0.1.
- Android: destroying a progressive player in full download mode now stops its
  background download instead of leaving it running.

## [1.0.0] - 2026-12-06

Initial release: the Capacitor / Ionic plugin for [MediaCache](https://mediacache.dev).

- One TypeScript API over the C++ core on Android and iOS and the JavaScript
  engine on the web.
- The `<media-cache-player>` web component: a native AVPlayer / ExoPlayer
  overlay that streams while caching or plays a fully downloaded file.
- Streaming sessions, `prefetchStream` and `warmVideoSection` for feeding and
  warming video without playing it.
- The full cache on every platform: caching strategies, TTL, eviction,
  pinning, tag invalidation, negative caching, retry, events and metrics.
- Capacitor 6, 7 and 8. On iOS, Swift Package Manager (Capacitor 8's default)
  or CocoaPods.
- `npx media-cache-capacitor setup-ios` adds our CocoaPods spec repo to the
  app's Podfile; an app on Swift Package Manager needs no setup.

[1.0.1]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.1
[1.0.0]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.0
