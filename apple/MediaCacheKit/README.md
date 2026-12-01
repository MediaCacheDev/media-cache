<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>

# MediaCacheKit

**Native media caching for iOS - built for video first.**

The Apple SDK of [MediaCache](https://mediacache.dev), a Swift API over its C++
core. Stream-while-caching through AVPlayer, partial and byte-range caching,
prefetching and HLS - plus images, API responses and any other file through the
same cache, with offline support, caching strategies, TTL, eviction, pinning,
tag invalidation, negative caching, events and metrics.

Ships as prebuilt xcframeworks: `MediaCacheKit` (the Swift API) and
`CMediaCache` (the C++ core), which comes along transitively.

**Docs:** [mediacache.dev](https://mediacache.dev) · **Source:** [github.com/MediaCacheDev/media-cache](https://github.com/MediaCacheDev/media-cache) (the full docs are also in the repo's README)

## Install

**Swift Package Manager** - in Xcode, File → Add Package Dependencies →
`https://github.com/MediaCacheDev/media-cache`, or in `Package.swift`:

```swift
.package(url: "https://github.com/MediaCacheDev/media-cache", from: "1.0.0")
```

**CocoaPods**, from our spec repo (CocoaPods Trunk no longer accepts new pods):

```ruby
source 'https://cdn.cocoapods.org/'
source 'https://github.com/MediaCacheDev/podspecs.git'

pod 'MediaCacheKit', '~> 1.0'
```

## Usage

```swift
import AVFoundation
import MediaCacheKit

let cache = MediaCache.create(CacheConfig(maxSizeBytes: 500_000_000))

// Any file - `src` is a local path
let media = try await cache.get("https://cdn.example.com/image.jpg").value
print(media?.src)
print(media?.fromCache)   // true on later calls

// Video that plays while it caches: AVPlayer's byte-range requests are served
// by the cache while it fills behind the playhead.
let item = cache.playerItem(for: videoURL, downloadMode: .progressive)
let player = AVPlayer(playerItem: item)
player.play()
```

## Documentation

- **[Configurator](https://mediacache.dev/)** - pick iOS and the features you
  need, and get the install, setup and usage code for exactly that
  configuration.
- **[iOS quick start](https://mediacache.dev/getting-started/quick-start/?platform=ios)**.
- **[API reference](https://mediacache.dev/api/)**.
- **[Source on GitHub](https://github.com/MediaCacheDev/media-cache)** - the
  full docs are also in the repo's README.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
