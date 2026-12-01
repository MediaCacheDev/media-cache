# Changelog

All notable changes to `media_cache_video_player` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions track the upstream `video_player` release this package is forked from; our
own releases on the same base add `+N`.

## 2.11.1 - Unreleased

First release, forked from `video_player` 2.11.1.

- `VideoPlayerController.cached`: stream-while-caching through a `media_cache`
  cache on Android (ExoPlayer) and iOS (AVPlayer).
- `VideoPlayerController.cachedDownload`: download the whole file, then play it
  locally.
- Everything else is `video_player`'s API, unchanged.
- Requires Flutter 3.44 or later.
