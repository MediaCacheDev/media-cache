# Changelog

All notable changes to `media-cache-react-native` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-25

### Fixed

- Android: a crash when a `CachedVideoView` playing HLS or DASH was unmounted
  while a segment was still loading ([media_cache_video_player#1](https://github.com/MediaCacheDev/media_cache_video_player/issues/1)), fixed by media-cache-android
  1.0.1.
- Android: unmounting a `CachedVideoView` in full download mode now stops its
  background download instead of leaving it running.
- iOS: `destroyVideoMemberStore` no longer frees a store while a
  `fetchThrough`, `signUrl` or `warmVideoSection` call on it is still running.

## [1.0.0] - 2026-12-06

Initial release: the C++ engine of [MediaCache](https://mediacache.dev) for React Native.

- Native caching on iOS and Android through the same SDKs as the standalone
  apps, on the New and Old Architectures, with Hermes or JavaScriptCore.
- iOS setup for our CocoaPods spec repo: an Expo config plugin that writes its
  `source` line on prebuild, and `npx media-cache-react-native setup-ios` for
  apps without Expo.
- `<StreamingVideo>` (stream-while-caching through AVPlayer / ExoPlayer) and
  `<CachedVideo>` (download-then-play). The reactive hooks (`useCachedMedia`
  and friends) come from `media-cache/react-native`.
- Caching strategies, TTL, eviction, pinning, tag invalidation, negative
  caching, retry, events and metrics.
- Transparent video through the cache: `cache.registerRangeDataSource()`
  registers it as the range-source data source `mediacache`, so
  `<AlphaVideoView source={{ uri, dataSource: 'mediacache' }} />` from
  react-native-alpha-video and react-native-alpha-video-gpu streams through it
  on Android, iOS and React Native Web.
- The same imports resolve to the JavaScript engine on React Native Web.
- The Android libraries are 16 KB page aligned, as Google Play requires for
  Android 15+: the JSI library built inside your app as well as the Android SDK.

[1.0.1]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.1
[1.0.0]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.0
