# Changelog

All notable changes to `media_cache_video_player_android` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions track the upstream `video_player_android` release this package is forked from; our
own releases on the same base add `+N`.

## 2.9.5 - Unreleased

First release, forked from `video_player_android` 2.9.5.

- ExoPlayer reads through MediaCache's C++ core, so video plays while it caches
  and replays from disk.
- Builds with the Android Gradle Plugin 9 and its built-in Kotlin. Requires
  Flutter 3.44 or later.
