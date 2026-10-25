# Changelog

All notable changes to `libmediacache` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - Unreleased

Initial release: the C++17 core of [MediaCache](https://mediacache.dev).

- Caching, eviction, negative caching, streaming sessions with byte-range
  serving, prefetching, events and metrics, behind a C++ API and a C ABI for
  bindings.
- Swappable storage and index backends, registered by type name.
- No bundled HTTP client: inject your own, or use the reference cURL backend
  (`MediaCache::curl_http`).

[1.0.0]: https://github.com/MediaCacheDev/media-cache/releases/tag/v1.0.0
