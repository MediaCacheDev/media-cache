# Changelog

All notable changes to `libmediacache` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-25

### Fixed

- Destroying a video member store (`mc_video_member_destroy`) while another
  thread is still inside a call on it no longer frees the store under that
  call. `mc_video_member_t` is now an opaque handle rather than a pointer: the
  running call finishes and the store is freed when it returns, and calls on a
  destroyed handle do nothing and return their failure value ([media_cache_video_player#1](https://github.com/MediaCacheDev/media_cache_video_player/issues/1)).

### Added

- `mediacache::HandleRegistry`, the thread-safe handle table the C API and the
  platform bindings use to hand native objects to other languages.

## [1.0.0] - 2026-12-06

Initial release: the C++17 core of [MediaCache](https://mediacache.dev).

- Caching, eviction, negative caching, streaming sessions with byte-range
  serving, prefetching, events and metrics, behind a C++ API and a C ABI for
  bindings.
- Streaming sessions of one file share its downloads, whichever players they
  serve: a session that stops reading or ends cancels a download only when no
  other session still reads the file.
- Swappable storage and index backends, registered by type name.
- No bundled HTTP client: inject your own, or use the reference cURL backend
  (`MediaCache::curl_http`).

[1.0.1]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.1
[1.0.0]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.0
