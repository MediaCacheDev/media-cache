<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>

# media-cache-android

**Native media caching for Android - built for video first.**

The Android SDK of [MediaCache](https://mediacache.dev), a Kotlin API over its
C++ core. Stream-while-caching through ExoPlayer (Media3), partial and
byte-range caching, prefetching and HLS/DASH - plus images, API responses and
any other file through the same cache, with offline support, caching strategies,
TTL, eviction, pinning, tag invalidation, negative caching, events and metrics.

Published to Maven Central as `dev.mediacache:media-cache`. Requires Android
API 24 or later.

**Docs:** [mediacache.dev](https://mediacache.dev) · **Source:** [github.com/MediaCacheDev/media-cache](https://github.com/MediaCacheDev/media-cache) (the full docs are also in the repo's README)

## Install

```kotlin
// app/build.gradle.kts
dependencies {
    implementation("dev.mediacache:media-cache:1.0.0")
}
```

## Usage

```kotlin
import dev.mediacache.*

val cache = MediaCache.create(context)   // cacheDir/mediacache, 500 MB

// Any file - `src` is a local path
lifecycleScope.launch {
    val media = cache.get("https://cdn.example.com/image.jpg").await()
    println(media?.src)
    println(media?.fromCache)   // true on later calls
}

// Video that plays while it caches: every byte ExoPlayer reads goes through
// the cache.
val player = ExoPlayer.Builder(context)
    .setMediaSourceFactory(
        DefaultMediaSourceFactory(cache.dataSourceFactory(VideoDownloadMode.PROGRESSIVE))
    )
    .build()
player.setMediaItem(MediaItem.fromUri(videoUrl))
player.prepare()
player.play()
```

## Documentation

- **[Configurator](https://mediacache.dev/)** - pick Android and the features
  you need, and get the install, setup and usage code for exactly that
  configuration.
- **[Android quick start](https://mediacache.dev/getting-started/quick-start/?platform=android)**.
- **[API reference](https://mediacache.dev/api/)**.
- **[Source on GitHub](https://github.com/MediaCacheDev/media-cache)** - the
  full docs are also in the repo's README.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
