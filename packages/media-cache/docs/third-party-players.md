# Third-Party Video Player Integration

MediaCache integrates with any video player via the `StreamingPlayerAdapter` — a bidirectional interface between the player and the cache engine.

## Architecture

Two integration patterns exist depending on who owns MSE (MediaSource Extensions):

| Pattern | MSE owner | When to use |
|---------|-----------|-------------|
| **Built-in MSE** | MediaCache | Raw `<video>` element, no player library |
| **Adapter pattern** | The player library | Video.js, Shaka, hls.js, dash.js, Plyr, etc. |

Most third-party players manage their own `MediaSource` and `SourceBuffer`. They don't want MediaCache creating one — they want byte-range data on demand. The adapter pattern serves this need.

## The Adapter API

```typescript
import { createStreamingAdapter } from "media-cache/video"
import { IndexedDBStorageAdapter } from "media-cache/web"
import { CacheEventEmitter, RangeStore } from "media-cache"

const storage = new IndexedDBStorageAdapter()
const fetcher = fetch.bind(globalThis)
const emitter = new CacheEventEmitter()

const adapter = createStreamingAdapter(
  "movie-key",
  "https://cdn.example.com/movie.mp4",
  storage,
  fetcher,
  emitter,
  {
    prefetchWindowMs: 10_000,     // prefetch 10s ahead of playback
    pauseDownloadOnPause: true,   // stop fetching when player pauses
  }
)
```

### Player → Adapter (lifecycle events)

| Method | When to call |
|--------|-------------|
| `adapter.onPlay(currentTimeMs)` | Player starts or resumes playback |
| `adapter.onPause()` | Player pauses |
| `adapter.onSeek(targetTimeMs)` | Player seeks to a new position |
| `adapter.onBufferRequest({ start, end })` | Player requests a specific byte range |
| `adapter.onPlaybackEnd()` | Playback reached the end |
| `adapter.onError(error)` | Player encountered an error |

### Adapter → Player (state events)

```typescript
adapter.on("bufferProgress", (event) => {
  // event.bufferedRanges: ByteRange[]
  // event.bufferedPercent: number (0-1)
  // event.bufferedTimeline: TimeRange[] (for UI buffer bar)
  // event.totalSize: number
})

adapter.on("seekReady", (event) => {
  // event.timeMs: number — data around seek target is now available
})

adapter.on("streamReady", (event) => {
  // event.uri: string — initial data available, player can start
  // event.initialBufferedPercent: number
})

adapter.on("downloadComplete", (event) => {
  // event.totalSize: number — entire file is cached
})

adapter.on("stalled", (event) => {
  // event.timeMs: number — buffer underrun
  // event.missingRange: ByteRange — the range the player needs
})

adapter.on("error", (event) => {
  // event.error: Error
  // event.recoverable: boolean
})
```

### Query methods

```typescript
adapter.getStreamUri()              // URL or cache key for the player
await adapter.getBufferedRanges()   // ByteRange[] currently cached
await adapter.getBufferedPercent()  // 0-1
await adapter.getBufferedTimeline() // TimeRange[] mapped to video duration
```

---

## Video.js Integration

Video.js manages its own MSE pipeline via `videojs-http-streaming` (VHS). Register a custom source handler that routes byte requests through MediaCache:

```javascript
import videojs from "video.js"
import { createStreamingAdapter } from "media-cache/video"

const adapter = createStreamingAdapter(key, url, storage, fetcher, emitter)

const player = videojs("my-player", {
  sources: [{ src: url, type: "video/mp4" }],
})

player.on("play", () => adapter.onPlay(player.currentTime() * 1000))
player.on("pause", () => adapter.onPause())
player.on("seeking", () => adapter.onSeek(player.currentTime() * 1000))
player.on("ended", () => adapter.onPlaybackEnd())

adapter.on("bufferProgress", (event) => {
  // Update a custom buffer bar overlaying the Video.js progress bar
})

adapter.on("seekReady", () => {
  // Resume playback after seek
})

// Cleanup
player.on("dispose", () => adapter.destroy())
```

For deeper integration where Video.js fetches bytes through MediaCache (replacing its own XHR), override the VHS segment loader:

```javascript
videojs.use("video/mp4", function (player) {
  return {
    setSource: function (srcObj, next) {
      adapter.on("streamReady", () => next(null, srcObj))
      adapter.onPlay(0)
    },
  }
})
```

---

## Plyr Integration

Plyr wraps a `<video>` element. You can use either MediaCache's built-in MSE (`createVideoSession`) on the underlying element, or the adapter pattern:

### Option A: Built-in MSE (simpler)

```javascript
import Plyr from "plyr"
import { createVideoSession } from "media-cache/video"

const video = document.getElementById("player")
const plyr = new Plyr(video)

const session = createVideoSession(url, {
  storage,
  mimeType: 'video/mp4; codecs="avc1.640029,mp4a.40.2"',
})

await session.attachTo(video)
session.startCaching()

video.addEventListener("seeking", () => session.onSeek(video.currentTime * 1000))
video.addEventListener("play", () => session.onPlay())
video.addEventListener("pause", () => session.onPause())
```

### Option B: Adapter (when Plyr manages its own source)

```javascript
const plyr = new Plyr("#player", { sources: [{ src: url, type: "video/mp4" }] })
const adapter = createStreamingAdapter(key, url, storage, fetcher, emitter)

plyr.on("play", () => adapter.onPlay(plyr.currentTime * 1000))
plyr.on("pause", () => adapter.onPause())
plyr.on("seeking", () => adapter.onSeek(plyr.currentTime * 1000))
plyr.on("ended", () => adapter.onPlaybackEnd())
```

---

## Shaka Player Integration

Shaka Player has a pluggable `NetworkingEngine`. Register a custom scheme or request filter:

```javascript
import shaka from "shaka-player"
import { createStreamingAdapter } from "media-cache/video"

const adapter = createStreamingAdapter(key, url, storage, fetcher, emitter)

shaka.net.NetworkingEngine.registerScheme("mediacache", (uri, request) => {
  const range = request.headers["Range"]
  if (range) {
    const [, start, end] = range.match(/bytes=(\d+)-(\d*)/) || []
    return adapter.onBufferRequest({
      start: parseInt(start),
      end: end ? parseInt(end) : Infinity,
    }).then(() => adapter.session.readRange(parseInt(start), end ? parseInt(end) : undefined))
  }
  return fetch(uri, request)
})

const player = new shaka.Player(videoElement)
player.addEventListener("buffering", (e) => {
  if (e.buffering) adapter.onPause()
  else adapter.onPlay(videoElement.currentTime * 1000)
})
```

---

## hls.js Integration

Replace the default fragment loader to route HLS segment requests through MediaCache:

```javascript
import Hls from "hls.js"
import { createStreamingAdapter } from "media-cache/video"

class CacheLoader extends Hls.DefaultConfig.loader {
  constructor(config) {
    super(config)
    this.adapter = config.adapter
  }

  load(context, config, callbacks) {
    const url = context.url
    const adapter = this.adapter

    fetch(url)
      .then(res => res.arrayBuffer())
      .then(data => {
        // Cache the segment
        adapter.session.cacheBytes(url, new Uint8Array(data))
        callbacks.onSuccess({ data, url }, { ...context }, {})
      })
      .catch(err => callbacks.onError({ code: 0, text: err.message }, context, null))
  }
}

const hls = new Hls({
  fLoader: CacheLoader,
  adapter: createStreamingAdapter(key, url, storage, fetcher, emitter),
})

hls.loadSource(url)
hls.attachMedia(videoElement)
```

---

## dash.js Integration

Similar to hls.js — intercept segment requests:

```javascript
import dashjs from "dashjs"
import { createStreamingAdapter } from "media-cache/video"

const adapter = createStreamingAdapter(key, url, storage, fetcher, emitter)
const player = dashjs.MediaPlayer().create()

player.extend("RequestModifier", function () {
  return {
    modifyRequestHeader: function (xhr) {
      // Intercept range requests and route through cache
      return xhr
    },
    modifyRequestURL: function (url) {
      // Could redirect to cache:// scheme if needed
      return url
    },
  }
}, true)

player.initialize(videoElement, url, false)

videoElement.addEventListener("play", () => adapter.onPlay(videoElement.currentTime * 1000))
videoElement.addEventListener("pause", () => adapter.onPause())
videoElement.addEventListener("seeking", () => adapter.onSeek(videoElement.currentTime * 1000))
```

---

## Bidirectional Event Flow

The key insight: the adapter doesn't care what player is on the other end. It speaks in byte ranges, time positions, and buffer state. Any player that can:

1. Report its playback position
2. Report seeks
3. Report play/pause state

...can integrate with MediaCache's caching engine through this adapter.

```
┌──────────────┐                    ┌──────────────────┐
│  Video Player │  onPlay/onSeek    │  StreamingPlayer  │
│  (Video.js,   │ ───────────────>  │  Adapter          │
│   Shaka, etc) │                   │                   │
│               │  bufferProgress   │  ↕ RangeStore     │
│               │ <───────────────  │  ↕ StreamSession  │
│               │  seekReady        │  ↕ Network        │
│               │ <───────────────  │                   │
└──────────────┘                    └──────────────────┘
```
