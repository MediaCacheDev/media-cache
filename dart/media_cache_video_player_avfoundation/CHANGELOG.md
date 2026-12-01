# Changelog

All notable changes to `media_cache_video_player_avfoundation` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions track the upstream `video_player_avfoundation` release this package is forked from; our
own releases on the same base add `+N`.

## 2.9.4 - Unreleased

First release, forked from `video_player_avfoundation` 2.9.4.

- AVPlayer reads through MediaCache's C++ core, so video plays while it caches
  and replays from disk. iOS only; macOS is not supported.
- Swift Package Manager support (`Package.swift`), depending on the `MediaCacheKit`
  product of the media-cache Swift package. CocoaPods still works. Requires
  iOS 15 and Flutter 3.44 or later.
