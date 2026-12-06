# Changelog

All notable changes to `media-cache` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-06

Initial release: the JavaScript engine of [MediaCache](https://mediacache.dev).

- Stream-while-caching for `<video>` through MSE or a Service Worker, with
  byte-range and seconds-based partial caching, prefetching, and HLS/DASH via
  hls.js, dash.js or Shaka.
- Transparent video through the cache: `media-cache/range-source` turns a URL
  into a range-source byte source for alpha-video-web and alpha-video-gpu-web,
  and `registerRangeDataSource` registers the cache by name for their React
  Native Web views.
- Images, audio, API responses and any other file through the same cache:
  caching strategies, TTL and cache-header handling, eviction policies,
  pinning, tag invalidation, negative caching, signed-URL resolution, retry,
  events and metrics.
- Storage adapters for the Cache API (default), IndexedDB, OPFS, memory and the
  Node/Electron filesystem, with pluggable index adapters.
- Bindings for React, Vue, Angular, Svelte, Solid and Preact, plus a script-tag
  global build.

[1.0.0]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.0
