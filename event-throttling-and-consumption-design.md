# Design: event throttling & payload-driven consumption

**Status:** proposed · **Scope:** C++ core, JS/web, native Android, native iOS,
React Native, Flutter, Ionic/Capacitor · **Related:**
[media-cache-design.md](./media-cache-design.md),
[video-max-bitrate-design.md](./video-max-bitrate-design.md).

> **Prerelease, no back-compat.** Field names and subscription signatures below
> **replace** the current ones. We normalise the throttle option shape across
> every client (today it is inconsistent: `every` vs `everyMs`) and delete the
> old spellings. No deprecated aliases.

This doc covers three intertwined problems in the event system and their fixes:

1. **High-frequency events aren't uniformly throttled.** `cacheProgress` is
   coalesced at the C++ source; `downloadProgress` is **not** — it fires per HTTP
   chunk. (§§3.1, 4.1)
2. **Throttle options are handle-only.** `SubscribeOptions{every, deltaPercent,
   deltaBytes}` exists on the per-download `Handle.on(...)` on every platform, but
   **not** on the cache-level subscription (`cache.on` / `eventStream` /
   `addListener`). Consumers watching the whole cache can't ask for throttling.
   (§§3.2, 4.2)
3. **Tester apps re-pull full snapshots on every event.** The Events/Downloads
   tabs call `stats()` / `metrics()` / `list()` on *every* event instead of
   patching list rows from the event payload. (§§3.4, 4.4)

---

## 1. Problem & motivation

The event pipeline itself is well-built: a single C++ `EventEmitter`, per-type +
per-key listener tiers, a producer-side `hasListenersFor()` gate that skips
payload allocation when nobody is subscribed, and one marshalling hop per event
into each host runtime. The weaknesses are all at the **edges** — what gets
throttled, who can ask for throttling, and how consumers turn an event into a UI
update.

Two event families dominate volume:

- **`downloadProgress`** — emitted per HTTP chunk as bytes arrive
  (`download_manager.cpp:475`). On a fast connection this is *hundreds* of events
  per file. Gated on listeners but **never coalesced**.
- **`cacheProgress`** — emitted as streamed bytes land in the cache. Coalesced at
  the source by `progressIntervalMs` (default 100 ms) **and** `progressMinBytes`
  (default 0 = off), with a terminal flush (`media_cache.cpp:1118`).

So we already have the coalescer machinery — it just only runs for one of the two
hot events, and its knobs aren't reachable from any binding.

---

## 2. Current architecture (one pass, all layers)

### 2.1 C++ core — the source of truth

`EventEmitter` fans out to cache-level and per-key listener sets and gates on
`hasListenersFor(type, key)` before building a payload.

- **`downloadProgress`** — `download_manager.cpp:475`: per chunk, listener-gated,
  **no interval/byte coalescing**.

```475:484:libmediacache/src/download_manager.cpp
            if (emitter && emitter->hasListenersFor(EventType::DownloadProgress, entry.request.key)) {
                const int64_t received = totalReceived.load();
                const int64_t total = contentLength.load();
                CacheEvent ev{};
                ev.type = EventType::DownloadProgress;
                ev.key = entry.request.key;
                ev.bytesReceived = received;
                ev.totalBytes = total;
                ev.percent = total > 0 ? static_cast<double>(received) / static_cast<double>(total) : 0;
                emitter->emit(ev);
```

- **`cacheProgress`** — `media_cache.cpp:1118` `maybeEmitCacheProgress()`:
  listener-gated, then coalesced by interval **and** min-bytes, terminal always
  flushes.

```1140:1149:libmediacache/src/media_cache.cpp
        if (!terminal) {
            bool intervalOk = (config_.progressIntervalMs <= 0) ||
                              (nowMs - st.lastEmitMs >= config_.progressIntervalMs);
            bool bytesOk = (config_.progressMinBytes <= 0) ||
                           (cachedBytes - st.lastEmitBytes >= config_.progressMinBytes);
            if (!(intervalOk && bytesOk)) return;
        }
```

- Config knobs live on the C++ struct with sane defaults:

```114:115:libmediacache/include/mediacache/media_cache.h
    int progressIntervalMs = 100;
    int64_t progressMinBytes = 0;
```

### 2.2 Per-platform subscription & throttle surface

| Layer | Cache-level subscribe | Throttle on cache-level? | Per-handle throttle | Throttle field name |
|---|---|---|---|---|
| **JS/web core** | `cache.on(type, cb)` / `once` (`media-cache.ts:1416`) | **No** | `handle.on(type, cb, opts)` via private `makeThrottled` (`download-handle.ts:343`) | `every` |
| **JS store/hooks** | event-driven `CacheSnapshot` (`state-store.ts`) | download hooks only, via `subscribeKeyThrottled` | `useCacheDownload(..., opts)` | `everyMs` |
| **React Native** | `MediaCache.on(type, cb)` (native filter + `NativeEventEmitter`) | **No** | `Handle.on(type, cb, opts)` JS-side (`Handle.ts:368`) | `every` |
| **Capacitor** | `plugin.on({cacheId,eventType})` + `addListener('MediaCacheEvent')` | **No** | `getLive().on(type, cb, opts)` JS-side (`Handle.ts:337`) | `every` |
| **Flutter** | `cache.eventStream()` broadcast (`EventChannel`/FFI) | **No** | `DownloadHandle.on(type, cb, opts)` via `_makeThrottled` | `every` |
| **Native Android** | `MediaCache.on(Int, EventCallback): Int` (`MediaCache.kt:1339`) | **No** | `Handle.on(eventType, SubscribeOptions, listener)` (`Handle.kt:315`) | `everyMs` |
| **Native iOS** | `MediaCache.on(EventType, handler): Cancellable` (`MediaCache.swift:1292`) | **No** | `Handle.on(eventType, options:, handler:)` (`Handle.swift:266`) | `everyMs` |

**Key observations:**

- Every platform has *identical intent* for `SubscribeOptions{every/everyMs,
  deltaPercent, deltaBytes, leading, trailing}` — but the **spelling differs**
  (`every` in JS/RN/Capacitor/Flutter, `everyMs` in native + JS store). Cross-core
  drift we should fix while prerelease.
- Throttling is **exclusively per-handle** everywhere. A consumer that subscribes
  to the whole cache (`cache.on('downloadProgress', …)`, `eventStream()`,
  `addListener('MediaCacheEvent')`) gets the full unthrottled firehose.
- `progressIntervalMs` / `progressMinBytes` are **absent from every binding's
  config** and are **not** forwarded to the native create call
  (RN `serializeConfig` MediaCache.ts:384; Android `initNative` JSON
  MediaCache.kt:1894; iOS `MCNativeCache.mm:452`; Capacitor config; Flutter
  `CacheConfig`). Only the hardcoded C++ 100 ms/0 defaults are ever used.

### 2.3 `cacheProgress` is a separate channel (correct, keep it)

`cacheProgress` deliberately does **not** ride the `MediaCache.on()` /
`MediaCacheEvent` bus on RN/Capacitor/native. It's a per-key push consumed by the
video components:

- RN: component `onCacheProgress` prop, backed by native `mc.onCacheProgress(key)`
  (`CachedVideoView.kt:371`) / `onForKey(CacheProgress,…)` (`CachedVideoView.mm:292`).
- Capacitor: `videoCacheProgress` plugin channel (`MediaCachePlugin.kt:1584`).
- Native: `MediaCache.onCacheProgress(key) { … }` (`MediaCache.kt:1158`,
  `MediaCache.swift:1635`).

This split is fine. One thing to note: native `onCacheProgress` does an extra
`bufferedRanges(key)` native round-trip **per event** to enrich ranges
(`MediaCache.kt:1176`, `MediaCache.swift:1652`). We remove that round-trip in §4.7.

### 2.4 `downloadProgress` vs `cacheProgress` — what each measures

These are **different signals from different layers**, not two names for one thing:

| | `downloadProgress` | `cacheProgress` |
|---|---|---|
| **Measures** | Bytes pulled **from the network** for a fetch | How much of a key's **cached byte-range coverage** has grown |
| **Emitted by** | `DownloadManager`, per HTTP chunk (`download_manager.cpp:475`) | `maybeEmitCacheProgress` on streamed range writes (`media_cache.cpp:370`, `:1114`) |
| **Shape** | `bytesReceived / totalBytes / percent` — linear, single stream | `cachedBytes / totalSize / percent` **+ `rangeStart/rangeLength`** — range-aware, can be non-contiguous |
| **Source-coalesced?** | No (today; fixed in §4.1) | Yes (interval + min-bytes) |
| **Delivery** | Main event bus (`cache.on`) | Separate per-key push (`onCacheProgress` / `videoCacheProgress`) |

- **`downloadProgress`** = "pulling this resource off origin, N of M bytes." The
  network-download signal for a discrete fetch.
- **`cacheProgress`** = "the cached entry for this key now covers these byte
  ranges." Range-aware because streaming/seeking fills the cache **out of order**
  (you can have `[0–2MB]` + `[10–12MB]` cached with a gap) — hence the range
  payload, so a buffer bar can be drawn.

**Is `cacheProgress` only for videos?** Effectively yes — not because it's typed
to "video", but because it only fires on the **streamed / range-write path**
(`cache.stream()`, progressive MSE/RangeStore, HLS/DASH composite), which is what
produces partial out-of-order writes. A plain **download-then-play** full-blob
fetch emits only `downloadProgress`, never `cacheProgress` — which is why RN's
`CachedVideo.native` *synthesizes* a `cacheProgress`-shaped update (single
contiguous range `[0, cachedBytes]`) from `downloadProgress` (`CachedVideo.native.tsx:268`).

---

## 3. Findings

### 3.1 `downloadProgress` is not coalesced at the source

Unlike `cacheProgress`, `downloadProgress` emits on every chunk with no interval
or byte-delta gate. On fast links this is the single loudest event in the system,
and it's the one most likely to be consumed at the cache level (Downloads tab).
Every subscriber — JS, native, and every bridge hop — pays for each chunk.

The `hasListenersFor` gate helps only in the *zero-listener* case; the moment one
Downloads tab is open, the firehose is on.

### 3.2 Throttle options are unreachable at the cache level

`SubscribeOptions` (the `{every, deltaPercent, deltaBytes, leading, trailing}`
shape the user described) exists on **every** platform's per-handle `on()` and
nowhere else. The common consumer pattern — "watch all downloads in a list" —
uses the *cache-level* subscription, which has no throttle parameter. So the one
place that most needs throttling can't ask for it.

The JS reactive store is the sole exception: `subscribeKeyThrottled` +
`useCacheDownload(opts)` throttle per-key download subscriptions
(`state-store.ts:88`) — but that's web-only and still per-key, not a general
cache-level knob.

### 3.3 Naming drift across cores

`every` (JS/RN/Capacitor/Flutter handles) vs `everyMs` (native Android/iOS, JS
store). Same semantics, two names. We should pick one — `everyMs` is clearer
about units — and apply it everywhere while we can still break the API.

### 3.4 Tester apps re-pull full snapshots on every event

Across all apps, the Events/Downloads/BasicCache tabs subscribe to events and then
call back into the SDK for a *full* snapshot on each one:

- RN `DownloadsScreen`: event → `list()` + `stats()` (coalesced 100 ms).
- Ionic `DownloadsPage`: event → `list()` + `stats()`.
- Flutter `downloads_screen` / `events_screen`: event → `metrics()` / `listAll()`.
- Native Android/iOS Downloads: event → `metrics()` / `list()`.

The event payload already carries what the list row needs:
`key, bytesReceived, totalBytes, percent` (and `sizeBytes` for stored/evicted).
Re-pulling `list()`/`metrics()` per event means N method-channel/JNI round-trips
for data we were just handed. This is wasteful and (on mobile) adds main-thread
work and bridge traffic proportional to event volume — exactly during the
`downloadProgress` burst.

The right shape: **patch the in-memory row from the payload**; call the full
`list()`/`metrics()` snapshot only on structural changes (add/remove/evict/clear)
or on first mount.

---

## 4. Proposed improvements

> **The web/JS core is a first-class target for every item below.** It is a
> *separate* implementation with no C++ underneath, so changes to the C++ core do
> **not** reach it transitively — each improvement (source-side `downloadProgress`
> coalescing, the two config-knob pairs, cache-level `SubscribeOptions`, the
> `everyMs` rename, and the `includeRanges` gate) has an explicit web-core
> counterpart called out in its section.

### 4.1 Coalesce `downloadProgress` at the C++ source (I1)

Give `downloadProgress` the same treatment `cacheProgress` already has: a per-key
interval + byte-delta coalescer with a terminal flush. **Decision (Q1): the two
progress events get *separate* knobs** — download and streamed-cache progress have
different cadences and use cases, so they must be tunable independently:

- `downloadProgressIntervalMs` / `downloadProgressMinBytes` → governs `downloadProgress`
- `cacheProgressIntervalMs` / `cacheProgressMinBytes` → governs `cacheProgress`
  (this **renames** the existing `progressIntervalMs` / `progressMinBytes`; we're
  prerelease, so no alias — the old names are deleted).

Both default to 100 ms / 0 (unchanged behaviour for `cacheProgress`; new coalescing
for `downloadProgress`).

Sketch, mirroring `maybeEmitCacheProgress`:

```cpp
// download_manager.cpp — before emitting DownloadProgress
if (emitter && emitter->hasListenersFor(EventType::DownloadProgress, key)) {
    const bool terminal = (total > 0 && received >= total);
    if (!terminal && !downloadProgressGate_.shouldEmit(key, received, nowMs,
                                                cfg.downloadProgressIntervalMs,
                                                cfg.downloadProgressMinBytes)) {
        // skip; a later chunk (or the terminal flush) will emit
    } else {
        // build + emit, record lastEmit{Ms,Bytes}, erase on terminal
    }
}
```

Extract the coalescer bookkeeping currently inlined in `maybeEmitCacheProgress`
(`media_cache.cpp:1132–1150`) into a small reusable `ProgressGate` so both call
sites share it. Terminal (`downloadCompleted`/100%) must always flush so the final
byte count is never dropped.

**Why source-side (not per-binding):** doing it once in C++ fixes every platform
at the cheapest layer, *before* the JNI/ObjC++/EventChannel marshalling hop, so we
also cut bridge traffic — not just UI churn.

**Web/JS core (separate implementation — must mirror this):** the JS core has no
C++ underneath; it emits `downloadProgress` per chunk in `strategies.ts`
(`makeProgressForwarder` / `readBodyWithProgress`, `strategies.ts:53`, `:136`)
with no coalescing. Apply the **same** interval + min-bytes gate there, with the
**same** `downloadProgressIntervalMs` / `downloadProgressMinBytes` config and
terminal-flush semantics, so web behaves identically to the native cores. A shared
`makeThrottled`-style helper already exists (`download-handle.ts:84`); factor a
source-side variant keyed per download.

### 4.2 Add `SubscribeOptions` to cache-level subscription everywhere (I2)

Thread the existing throttle shape through the cache-level `on()` on every client.

**Decision (Q2): enforce the throttle on the native side.** The options travel
with the subscription down to the native/C++ layer, and `makeThrottled` /
`ProgressGate` is applied *before* the JNI/ObjC++/EventChannel marshalling hop — so
a throttled cache-level subscriber costs **one bridge crossing per allowed emit**,
not per chunk. This is the whole point on mobile: dropping events *after* they've
crossed the bridge saves UI work but not the (dominant) marshalling cost.

Implications for the shared `MediaCacheEvent` / broadcast bridges (RN, Capacitor):
throttle state must be tracked **per (subscription, key)** on the native side,
since one native callback may fan out to multiple JS listeners with different
options. Practically: register a distinct native filter per `on(..., options)`
call (each with its own `ProgressGate`) rather than sharing a single refcounted
callback when options differ. The web/JS core (no bridge) applies the same
`makeThrottled` in-process — there "native side" and "JS side" are the same layer.

Target signatures (normalised on `everyMs`, see §4.3):

```ts
// JS/web core
cache.on(type, listener, opts?: SubscribeOptions): () => void;
```
```ts
// React Native
MediaCache.on(eventType, cb, opts?: SubscribeOptions): () => void;
```
```ts
// Capacitor — options travel with the native filter registration
plugin.on({ cacheId, eventType, options?: SubscribeOptions });
```
```dart
// Flutter
Stream<CacheEvent> cache.eventStream({ SubscribeOptions? throttle });
```
```kotlin
// Native Android
fun on(eventType: Int, options: SubscribeOptions = SubscribeOptions(), callback: EventCallback): Int
```
```swift
// Native iOS
func on(_ type: EventType, options: SubscribeOptions = .init(), handler: @escaping @Sendable (CacheEvent) -> Void) -> Cancellable
```

`deltaPercent` / `deltaBytes` are per-key comparisons, so cache-level throttling
by delta must track last-emit state **per key** (a small map), while `everyMs`
can be applied globally or per key — recommend per key for consistency with the
handle path.

### 4.3 Normalise the throttle option shape (I3)

One canonical struct, everywhere:

```
SubscribeOptions {
  everyMs:      number   // min ms between deliveries (0 = off)   [was `every` on web/RN/Cap/Flutter]
  deltaPercent: number   // min percent advance (0 = off)
  deltaBytes:   number   // min byte advance (0 = off)
  leading:      bool     // deliver first event immediately (default true)
  trailing:     bool     // always deliver terminal event (default true)
}
```

Rules stay OR-combined with terminal bypass (as today). Rename `every → everyMs`
on JS core, RN, Capacitor, Flutter handles; the JS store already uses `everyMs`.

### 4.4 Surface the source-coalescing knobs in every config (I4)

Per Q1, expose **two independent pairs** and forward them to the native create
call:

- `downloadProgressIntervalMs` / `downloadProgressMinBytes` (new)
- `cacheProgressIntervalMs` / `cacheProgressMinBytes` (renamed from
  `progressIntervalMs` / `progressMinBytes`)

Wiring per layer:

- C++ `MediaCacheConfig` (`media_cache.h:114`) → split the one pair into two.
- JS core `MediaCacheConfig` → expose + wire **both** pairs. The existing stream
  `cacheInterval` (`types.ts:967`, MSE default 100 ms) is the web `cacheProgress`
  interval — **rename it to `cacheProgressIntervalMs`** for cross-core parity (add
  `cacheProgressMinBytes`), and add the new `downloadProgress*` pair used by §4.1's
  web coalescer.
- RN `MediaCacheConfig` + `serializeConfig()` (`MediaCache.ts:384`).
- Capacitor `CacheConfigBase` + native plugin create.
- Flutter `CacheConfig` + platform channel create args.
- Android `CacheConfig` + `initNative` JSON (`MediaCache.kt:1894`) + shared
  `config_json.cpp` parser.
- iOS `CacheConfig` + `MCNativeCache.mm:452` cfg build + C ABI `mc_config_t`.

All four default to 100 ms / 0 so `cacheProgress` behaviour is unchanged and
`downloadProgress` coalescing is opt-in-tunable (but on by default at 100 ms).

### 4.5 Payload-driven consumption in the tester apps (I5)

Rework the Events/Downloads/BasicCache tabs so the event **payload** drives the
list, and full snapshots are pulled only when structure changes:

| Event | List action (from payload, no re-pull) |
|---|---|
| `downloadStarted` | upsert row `{key, url, status: downloading, bytesReceived:0}` |
| `downloadProgress` | patch row `bytesReceived/totalBytes/percent` by `key` |
| `downloadCompleted` | mark row complete; set final bytes |
| `downloadFailed` / `downloadCancelled` | mark row terminal state |
| `cacheStored` | patch/insert size from payload `sizeBytes` |
| `cacheEvicted` / `cacheExpired` / `cacheInvalidated` | remove row by `key` |
| `cacheCleared` | clear list |

Full `list()` / `metrics()` / `stats()` calls become: **once on mount**, and
optionally a debounced *reconcile* on structural events (evict/clear/sync) to
catch anything not represented by a single payload. This turns "N round-trips per
event" into "1 snapshot + O(1) local patches", and pairs naturally with the
throttled cache-level subscription from §4.2.

For BasicCache stats totals that aren't in a single payload (e.g. aggregate cache
size), keep a lightweight `stats()` call but debounce it and trigger only on
size-changing events (`cacheStored`/`cacheEvicted`/`cacheCleared`), not on
`downloadProgress`.

### 4.7 Carry `cacheProgress` ranges in the payload — no round-trip (I7)

**Decision (Q3): fix it — no per-event round-trip.** Today every native
`onCacheProgress` callback calls `bufferedRanges(key)` back into the core to
enrich the event with the full range set (`MediaCache.kt:1176`,
`MediaCache.swift:1652`). That's an extra native round-trip per emit for data the
core already has in hand at emit time — `maybeEmitCacheProgress` runs *inside* the
component that owns the range map.

Fix: **the core attaches the full merged range set to the `cacheProgress` payload**
so bindings read it directly. Because emission is already listener-gated **and**
coalesced (≤ once per `cacheProgressIntervalMs`), building the range list happens
at most a few times per second — bounded cost, not per-chunk.

Mechanics:

- Extend the `cacheProgress` push payload with `ranges: [{start,end}, …]` (the
  merged buffered set for the key), alongside the existing scalar fields and the
  single `rangeStart/rangeLength` delta. The core reads the range map it just
  updated — the same source `bufferedRanges()` reads — with zero extra locking
  round-trips from the binding.
- This rides the **dedicated `cacheProgress` / `CacheProgress` push path** (the
  richer `onForKey`-backed callback), *not* the generic scalar `CacheEvent` bus —
  so we only extend the marshalling on the one path that needs ranges
  (`CachedVideoView.kt` / `.mm`, `videoCacheProgress` plugin channel, Flutter
  cache-progress stream), not every event.
- Each binding's `onCacheProgress` then maps `payload.ranges` straight through and
  **deletes** its `bufferedRanges(key)` call.

Net: `cacheProgress` becomes fully self-describing (scalars + delta + merged
ranges), the per-event native round-trip disappears, and the buffer bar is drawn
purely from the pushed payload.

**Web/JS core:** there's no round-trip to remove — the `StreamHandle`
`cacheProgress` event already carries `ranges` (built in `emitCacheProgress`,
`mse-session.ts:1063`, and the warm path `stream.ts:150`). So §4.7 is already
satisfied on web; what web *does* need is the opt-in gate below (§4.7.1), since it
currently builds the ranges array unconditionally on every emit.

#### 4.7.1 Ranges are opt-in — `includeRanges`

The scalar stats (`cachedBytes / totalSize / percent`) are fixed-size and cheap;
**the merged range array is the only variable-cost part** of the payload. Its cost
is proportional to range count — 1 for contiguous playback, but dozens-to-100+
under heavy seeking / sparse HLS-DASH coverage — and it's rebuilt and re-marshalled
across the bridge on *every* coalesced emit. For a consumer that only wants "how
full is the cache?" that's pure waste.

So gate ranges the same way we gate everything else — pay for what you use:

- Add **`includeRanges?: bool` (default `false`)** to the cacheProgress
  subscription (`onCacheProgress` / component prop / Flutter stream config).
  Stats-only consumers get a lean, fixed-size payload; the video components
  (buffer bar) pass `includeRanges: true`.
- **Gate at the C++ build, not just the binding.** Track a per-key "wants-ranges"
  count alongside the existing `(CacheProgress, key)` listener gate; if it's zero,
  skip *both* constructing and marshalling the merged set. Only the scalars +
  `rangeStart/rangeLength` delta cross the bridge.
- Keep the **`rangeStart/rangeLength` delta always present** (2 scalars, free): a
  consumer that wants ranges but not the full-set marshalling cost can accumulate
  them client-side from deltas.
- Because emission is native-gated + coalesced, `includeRanges` is effectively a
  **per-key** property: if *any* subscriber for a key wants ranges, they're built
  for that key's emit. Degrades gracefully to "built only while a bar for that key
  is on screen."

**Web/JS core:** the same flag and gate apply. Add `includeRanges` to
`StreamOptions` (`types.ts:967`) / the `stream()` cacheProgress subscription and to
`useVideoStream`'s progress opt-in (`react/use-video-stream.ts:187`), defaulting to
`false`. Gate the ranges construction inside `emitCacheProgress` (`mse-session.ts:1063`)
and the warm path (`stream.ts:150`) so the array is built only when a subscriber
asked for it — the in-process equivalent of the native per-key "wants-ranges" gate.
The scalar `cachedBytes/totalSize/percent` and the changed-range delta stay
always-on.

### 4.6 Unify emission gating via `emitLazy` (I6 — deferred, not in current scope)

> **Status: deferred.** This is an optimisation to revisit *after* I1–I5 land. It
> changes no behaviour and is not required for the throttling/consumption work
> above. Captured here so we don't re-derive it later.

**Question that motivated this:** should we gate *every* event type on listeners,
the same way progress events are gated (`hasListenersFor` → skip payload build)?

**Answer: no — not a blanket gate.** Two reasons the current *selective* gating is
correct:

1. **`emit()` is already cheap when nobody listens.** On an empty type it's one
   mutex lock + two hash lookups, and the snapshot vector doesn't heap-allocate
   (empty buckets are torn down on last unsubscribe). `hasListenersFor()` costs
   about the *same* (lock + lookups). So the gate only nets out positive when it
   avoids **payload construction that's heavier than a mutex+lookup** — i.e. the
   progress events (`getCachedBytes()` + `index_->get()` + range walk + coalescer
   at `media_cache.cpp:1123`). For a plain `cacheHit`/`downloadStarted`/`cacheStored`
   the payload is a small struct fill + one string copy — cheaper than the gate
   itself, and when a listener *is* present you'd pay the lookup twice (gate +
   emit = double lock).

2. **Six event types always have an internal listener.** `MetricsCollector`
   subscribes at construction to `CacheHit`, `CacheMiss`, `DownloadStarted`,
   `DownloadCompleted`, `DownloadFailed`, `Error` (`metrics_collector.cpp:17–53`).
   For those, `hasListenersFor()` is *always* true — a gate can never trip (pure
   overhead), and an "external-only" gate would silently break metrics.

So the existing rule is principled: gate only where payload prep is expensive
**and** there's no always-on internal consumer (`DownloadProgress`,
`CacheProgress`, `CacheEvicted`, `DownloadCancelled`).

**If we ever want the "don't build a payload nobody wants" property uniformly**,
the clean way is a factory overload on the emitter rather than more scattered
`hasListenersFor` calls:

```cpp
template <class MakeEvent>
void EventEmitter::emitLazy(EventType type, const std::string& key, MakeEvent&& make) {
    std::vector<EventListener> snapshot;
    { std::lock_guard<std::mutex> lock(mutex_); /* gather (type) + (type,key) once */ }
    if (snapshot.empty()) return;   // single lock, no double lookup
    CacheEvent ev = make();          // build ONLY when someone listens
    for (auto& fn : snapshot) { try { fn(ev); } catch (...) {} }
}
```

Why this is strictly better than a blanket gate:

- **Single lock.** It also removes the *existing* double-lock on the progress path
  (today: `hasListenersFor()` then `emit()` = two acquisitions).
- Cheap events pass a trivial lambda → effectively free; expensive events get lazy
  construction automatically.
- Still fires for the metrics-backed types (correct — metrics is a real listener).
- Coalescer side-effects (the `progressCoalescers_` bookkeeping) stay *before* the
  factory, never inside it.

Scope when picked up: add `emitLazy` to `EventEmitter`, migrate the existing
gated call sites (progress, evicted, cancelled) to it, and optionally the heavier
non-gated sites; leave trivial-payload sites as plain `emit()`. Pure refactor,
covered by existing event/metrics tests plus a "no payload built when no
listeners" unit test.

---

## 5. Target parity table (after this work)

| Capability | JS core | RN | Capacitor | Flutter | Android | iOS |
|---|---|---|---|---|---|---|
| Cache-level `on(..., opts)`, throttle enforced native-side | ● | ● | ● | ● | ● | ● |
| Source-coalesced `downloadProgress` | ● (core) | ● | ● | ● | ● | ● |
| Source-coalesced `cacheProgress` | ● (exists) | ● | ● | ● | ● | ● |
| `everyMs` naming | ● | ● | ● | ● | ● (exists) | ● (exists) |
| Separate download/cache progress config knobs | ● | ● | ● | ● | ● | ● |
| `cacheProgress` ranges self-describing + `includeRanges` gate | ● (already in payload) | ● | ● | ● | ● | ● |
| Payload-driven tester tabs | ● | ● | ● | ● | ● | ● |

(● = to be true after the change; "exists" = already true.)

---

## 6. Work breakdown

1. **C++ core (I1, foundation):** extract `ProgressGate`; apply to
   `downloadProgress`; unit-test coalescing + terminal flush. *(largest single
   lever — fixes all platforms below the bridge.)*
2. **Config plumbing (I4):** split into two knob pairs
   (`downloadProgress*` + `cacheProgress*`, renaming the old `progress*`); thread
   through `config_json.cpp` + every binding's config + create call.
3. **Cache-level throttle (I2/I3):** add normalised `SubscribeOptions` to
   `cache.on` / `eventStream` / `plugin.on` / native `on`; enforce **native-side**
   (per subscription+key on the shared bridges); rename `every → everyMs`.
4. **`cacheProgress` ranges in payload (I7):** attach merged ranges to the
   coalesced push payload; delete per-event `bufferedRanges()` in every binding.
5. **Tester apps (I5):** payload-driven list patching in Downloads/Events tabs
   across all five apps; snapshot only on mount + structural reconcile.
6. **Docs:** update README event section + per-platform guides with the new
   throttle knobs and the recommended payload-driven consumption pattern.

## 7. Testing

- **Core unit tests:** `downloadProgress` coalescing honours
  `downloadProgressIntervalMs` + `downloadProgressMinBytes`, always flushes
  terminal, zero-work when no listeners; the two knob pairs are independent.
- **Binding tests:** cache-level `on(..., {everyMs})` reduces delivered event
  count under a synthetic burst *at the native layer* (assert the bridge crossing
  count, not just JS deliveries); terminal still delivered.
- **`cacheProgress` payload:** with `includeRanges: true`, ranges in the pushed
  payload match a direct `bufferedRanges(key)` read; with the default
  (`false`) no range array is built or marshalled (assert scalars-only + delta);
  no binding calls `bufferedRanges` on the hot path.
- **E2E:** existing Downloads/Events tab flows still show correct final state with
  far fewer SDK round-trips (assert via instrumented call counts where feasible).
- **Parity:** extend the event-type parity test to also assert the
  `SubscribeOptions` field set matches across bindings.

## 8. Resolved decisions

- **Q1 → SEPARATE.** `downloadProgress` and `cacheProgress` get independent
  coalescing knobs: `downloadProgressIntervalMs` / `downloadProgressMinBytes` and
  `cacheProgressIntervalMs` / `cacheProgressMinBytes` (the latter renamed from the
  existing `progressIntervalMs` / `progressMinBytes`). See §4.1, §4.4.
- **Q2 → ENFORCE NATIVE-SIDE.** Cache-level throttle options travel to the
  native/C++ layer and are applied *before* the bridge marshalling hop, so a
  throttled subscriber costs one crossing per allowed emit. Shared broadcast
  bridges (RN/Capacitor) track throttle state per (subscription, key) and register
  a distinct native filter when options differ. See §4.2.
- **Q3 → FIX IT, NO ROUND-TRIP.** The core attaches the full merged range set to
  the coalesced `cacheProgress` payload; bindings read `payload.ranges` and delete
  their per-event `bufferedRanges(key)` call. See §4.7.

---

## 9. Per-event throttle defaults & the `every` → `everyMs` audit (addendum)

**Status:** proposed · **Trigger:** review question — *"throttling can be applied
to **any** event type (e.g. `cacheStored`); it should be OFF by default for most
events and only the high-frequency ones (`downloadProgress` / `cacheProgress`)
should default to ~100 ms — but all events must stay throttleable if a consumer
opts in."*

### 9.1 Clarified requirement

- **Default `downloadProgress` / `cacheProgress` → ~100 ms** coalescing.
- **Default every other event → 0 ms** (unthrottled → *every* occurrence is
  delivered; a consumer counting `cacheStored` sees all N, never N−k).
- **All events remain throttleable** — a consumer may still pass
  `SubscribeOptions{everyMs,…}` for *any* type; it's opt-in, never forced.

This is a **defaults** requirement, not a capability restriction. We are **not**
making `cacheStored` (or any discrete event) non-throttleable.

### 9.2 Audit: the requirement is already met by the source-coalescing layer

There are two independent throttle layers. Mapping them to the requirement:

| Layer | Where | Default | Scope |
|---|---|---|---|
| **L1 — source-side coalescing** | C++ emitter / download path (`ProgressGate`); web `strategies.ts` + MSE `cacheInterval` | `downloadProgressIntervalMs = 100`, `cacheProgressIntervalMs = 100`, `*MinBytes = 0` | **Only** `downloadProgress` + `cacheProgress`. All other event types are emitted immediately, uncoalesced. Terminal (100 %) always flushed. |
| **L2 — per-subscription `SubscribeOptions`** | `handle.on(...)` / `cache.on(...)` on every binding (`makeThrottled` / `makeThrottledListener`) | `everyMs = 0` (⇒ fast-path returns the listener unwrapped) | Whatever event type the subscription targets; opt-in only; terminal events bypass. |

**Conclusion:** the desired behaviour is **already implemented** —

- Progress events get their ~100 ms default from **L1** (verified: C++
  `media_cache.h:115,125`; web `strategies.ts:469/538/688/853` + `mse-session.ts`
  `cacheInterval = 100`).
- Every other event defaults to **0** at both layers, so `cacheStored`,
  `cacheEvicted`, … are delivered on every occurrence by default.
- Any event can still be throttled by explicitly passing `SubscribeOptions`.

**No behavioural/default change is required.** We deliberately keep the L2
per-subscription default at `0` for progress events too (rather than also
defaulting L2 to 100 ms) so we never *double-gate*: L1 already provides the
100 ms floor for all consumers (cache-level and per-handle alike, before the
bridge hop). Documenting this two-layer model is the actionable output.

### 9.3 The real defect this surfaced — stale `every` (renamed to `everyMs`)

§4.3 renamed the throttle field `every → everyMs` in every **core**
(`download-handle.ts`, RN `Handle.ts`, Flutter `SubscribeOptions`; native
Android/iOS already used `everyMs`). But several **call sites** were not updated
and still pass `every`, which:

- in **TS/JS** compiles (optional excess property) but sets `everyMs = 0` ⇒ the
  throttle is a **silent no-op** — every event passes through;
- in **Dart** is a **compile error** (`SubscribeOptions` has no `every`).

This is exactly why the RN e2e `handle.on throttle: every:200 ms is respected`
**fails**: the harness passes `{ every: 200 }` → `everyMs = 0` → unthrottled →
two source-emitted `downloadProgress` ticks (leading + terminal 100 % flush)
arrive ~2 ms apart → `allGapsRespectThrottle: false`.

**Stale call sites to fix (rename `every` → `everyMs`):**

| File | Line(s) | Effect of the bug |
|---|---|---|
| `test-app-rn/src/screens/TestRunnerScreen.tsx` | 4262 | **Failing RN e2e** — throttle no-op |
| `test-app-ionic/src/pages/TestRunnerPage.tsx` | 2600 | Ionic e2e throttle no-op |
| `packages/media-cache/e2e/handle-events.spec.ts` | 297, 333, 340 | Web e2e throttle no-op |
| `test-app-flutter/integration_test/handle_test.dart` | 305 | Dart **compile error** (test not runnable) |
| `packages/demo-site/src/pages/Configurator.tsx` | 2020, 2075, 2180 | Wrong copy-paste snippets shown to users |
| `README.md` | 2145, 2183, 2206, 3258 | Docs show the dead field name |

(The `TEST_MATRIX.md` / `PRE_RELEASE_AUDIT.md` mentions of `every:200` are prose
describing test names — update for accuracy, not correctness.)

### 9.4 Test implications — the opt-in `cacheStored` throttle tests stay

Under the clarified model (*all events throttleable via opt-in*), the existing
tests that throttle `cacheStored` **explicitly** remain **valid** and should
**not** be flipped:

- `MediaCacheTests.swift` — `testEveryMsThrottle_coalescesRapidEvents` (1555),
  `testCacheLevelEveryMsThrottle_coalescesRapidEvents` (1582): they pass
  `SubscribeOptions(everyMs: 100)` on purpose and assert collapse — that's the
  opt-in path, still correct.
- Android `HandleThrottleInstrumentedTest` — the `cacheStored` regression case
  (explicit `everyMs = 60_000`) likewise stays.

So the only test work is fixing the stale-`every` call sites in §9.3 (which makes
the RN e2e pass and lets the Flutter integration test compile).

### 9.5 Open question — guard the discrete-event footgun?

Throttling a *discrete* event is lossy (drops intermediate occurrences). It's a
legitimate opt-in, but easy to reach for by mistake. Options (pick one):

- **A — leave as-is**, document clearly that throttle on non-progress events is
  lossy (recommended: least surprise, no API change).
- **B — dev-mode `console.warn` / log once** when `SubscribeOptions` with a
  non-zero gate is attached to a non-progress event type.
- **C — no opinion / revisit later.**

### 9.6 Proposed work (pending approval, no code changed yet)

1. Rename `every → everyMs` at every stale call site in §9.3; re-run the RN +
   Ionic + web e2e throttle specs and the Flutter integration test.
2. Add a short "Throttle defaults & layers" note to the README event section
   documenting the L1/L2 model from §9.2 (progress→100 ms, everything→0, all
   opt-in-throttleable).
3. Resolve §9.5 and apply if B is chosen.

---

## 10. Subscription-driven native cadence — retuning the producer from `handle.on` / `cache.on` (addendum)

**Status:** proposed · **Decision:** implement **Depth 2** (§10.4), RN-first ·
**Trigger:** follow-up questions —
*(a) "if I set `downloadProgressIntervalMs: 100` at cache level and `everyMs: 50`
in `handle.on`, does the 50 win — is it passed to native, or does it only filter
the listener while events still emit at 100 ms?"*
*(b) "can we override the cadence per-item… at the native level, not just JS?"*
*(c) "instead of `GetOptions`, could we set it at subscribe time (`handle.on` /
`cache.on`)? that makes more sense."*

### 10.1 Answer to (a): today the subscriber can only go *coarser*

The two layers of §9.2 are asymmetric in reach:

- **L1** (`downloadProgressIntervalMs`, cache-level) is the **producer** cadence
  and **is** passed to native (`mc_config_t.download_progress_interval_ms`). It
  is the floor — the fastest anyone can receive.
- **L2** (`handle.on(…, { everyMs })`) is a **consumer** filter applied in JS by
  `makeThrottled` (`download-handle.ts:84,357`) — it is **not** sent to native.
  It can only *drop* already-emitted events, never synthesise ones that don't
  exist.

So `everyMs: 50` on top of a 100 ms producer is a **no-op** (you still get
~100 ms); the effective cadence is `max(producerInterval, subscriptionEveryMs)`.
`everyMs: 500` on top of 100 ms *does* win (it downsamples further). To actually
get 50 ms today you must lower the cache-wide L1 default — which makes **every**
download chattier (and, on RN, crosses the bridge that often).

### 10.2 The pivot (c): subscribe-time knobs, not `GetOptions`

We first considered a per-item override on `CacheRequestOptions`
(`downloadProgressIntervalMs` / `downloadProgressMinBytes`) plumbed to native.
Rejected in favour of putting the knob where the *consumer* already is —
`handle.on` / `cache.on` `SubscribeOptions` — because:

- Cadence is a **consumer** concern; `get()` shouldn't decide how often an
  unrelated observer samples progress.
- It reuses the existing `everyMs` / `minBytes` — one knob, no new API surface.
- It **auto-relaxes**: when the fast observer unsubscribes the producer slows
  down; when the last observer leaves it stops. `GetOptions` (set once at
  download start) can't do that.

`everyMs` therefore does **double duty**: (1) it registers this subscriber's
desired producer cadence, and (2) it still filters this subscriber's own view
(unchanged `makeThrottled`).

### 10.3 The crux: producer is per-key/shared, subscribers are many

The gate is **per-key** (one running download ⇒ one cadence) but subscriptions
are **per-listener**, and N listeners can watch one key at different rates. The
only coherent rule:

> **The native producer emits at the *minimum* (finest) interval — and the
> minimum `minBytes` — requested across all live subscribers of that key. Each
> subscriber then JS-filters down to its own rate on top.**

`cache.on("downloadProgress")` has no key ⇒ it contributes a **global floor**
applied to every key. Effective per-key interval = `min(keyMin, globalMin)`.
Terminal events (100 %) always flush regardless (unchanged).

### 10.4 Two depths

| | What | Native work | When enough |
|---|---|---|---|
| **Depth 1** | `everyMs` filters in JS only; producer stays at the cache-level default | none (≈ already exists) | Most apps, *if* the cache default ≤ the finest rate any listener needs |
| **Depth 2** | Subscriptions retune the **native** per-key producer via ref-counted min-aggregation | JS↔native signaling + per-key gate interval | High-concurrency RN: fine-grain one key without making *all* downloads chatty / flooding the bridge |

**Decision: implement Depth 2** (per user), RN-first.

### 10.5 Current wiring (verified — what Depth 2 must add)

- **Native emits one broadcast stream** (`MediaCacheEvent`) gated only by a
  **global** "any JS listener?" boolean — `_hasListeners`
  (`MediaCacheModule.mm:419,505-514,1471,2007`). It carries **no** per-key or
  per-rate intent.
- **`addListener` / `removeListeners` are no-op `NativeEventEmitter` stubs**
  (`MediaCacheModule.kt:1846,1851`) — subscribing tells native nothing about
  rate. JS subscribes to the whole stream (`MediaCache.ts:1216-1217`) and
  `handle.on` / `cache.on` filter in JS.
- **C++ is already close:** `shouldEmit(key, received, intervalMs, minBytes,
  terminal)` takes the interval **per call** and the gate is **per-key**
  (`download_manager.cpp:482`); only the value fed in is the cache-wide member
  `downloadProgressIntervalMs_` (`:868`). `DownloadRequest`
  (`download_manager.h:25`) already carries per-request overrides (priority,
  retry) — a natural place for a resolved per-key interval, though see §10.6 for
  why the registry lives on the manager, not the request.
- **Web/JS-core** builds the `ProgressGate` **per download** in `strategies.ts`
  (`:469/538/688/853`) with a fixed value — it must instead read a *dynamic* min
  from the emitter.

### 10.6 Depth 2 design

**Ownership: JS owns the ref-count & min; native stays dumb.** The JS emitter
already sees every `handle.on` / `cache.on` (sub/unsub) via `makeThrottled`
registration, so it is the natural aggregator. Native just stores a
`key → interval` (and a global default) and feeds it to the gate.

1. **JS emitter — cadence registry.** Track, per key, the multiset of live
   subscriber `{everyMs, minBytes}` (plus the global set from keyless
   `cache.on`). Expose `resolvedCadenceFor(key) → { intervalMs, minBytes }`
   returning the min of (key subscribers ∪ global ∪ cache-config default). Update
   on every sub/unsub.
2. **Web/JS-core.** `makeProgressForwarder` reads `resolvedCadenceFor(key)` on
   each tick instead of a captured constant ⇒ cadence tracks subscribers live,
   no per-download rebuild.
3. **RN bridge (new upstream call).** On sub/unsub, when a key's (or the global)
   resolved cadence changes, JS calls a new native method
   `setProgressCadence(instanceId, key | "*", intervalMs, minBytes)` (and a clear
   on the last unsub). Debounce/coalesce so a burst of subscriptions is one call.
4. **C++ core (two gates, one registry shape).** A `(kind, key) →
   {intervalMs, minBytes}` registry + per-kind global default, guarded by a mutex,
   with `setProgressCadence(kind, key, …)` / `clearProgressCadence(kind, key)`.
   - `kind = download` → consulted at `downloadProgressGate_.shouldEmit`
     (`download_manager.cpp:482`), resolving
     `min(keyEntry, global, downloadProgressIntervalMs_)`.
   - `kind = cache` → consulted at `cacheProgressGate_.shouldEmit` inside
     `MediaCache::maybeEmitCacheProgress` (`media_cache.cpp:1136`), resolving
     `min(keyEntry, global, cacheProgressIntervalMs_)`.
   Registry lives on the owning object (manager / cache), **not** on
   `DownloadRequest`, so a *late* subscriber retunes an **already in-flight**
   download/stream — the whole point of subscribe-time.
5. **C-ABI.** One entry-point pair carrying the kind:
   `mc_set_progress_cadence(handle, kind, key, interval_ms, min_bytes)` /
   `mc_clear_progress_cadence(handle, kind, key)` (`kind`: 0 = download,
   1 = cache; `key = "*"` / NULL = global floor).
6. **`minBytes`** aggregates the same way (min). **Clamp:** an explicit `0` means
   "every chunk"; the resolved min is only `0` if a subscriber explicitly asked
   for it, so a coarse cache default is never silently overridden to `0`.
7. **Unchanged:** the per-subscriber JS `makeThrottled` filter stays — a 500 ms
   subscriber sharing a key with a 50 ms one still sees 500 ms while native emits
   at 50 ms. Terminal events always flush.

### 10.7 Scope / phasing

- **Phase 1 (this work): RN-first, both progress events.** JS emitter registry +
  web/JS-core dynamic read (2), RN bridge signaling (3), C++ registry (4), C-ABI
  (5), RN iOS/Android deserialize — for **`downloadProgress` and
  `cacheProgress`**. The two gates are identical in shape
  (`downloadProgressGate_` in `DownloadManager:482`; `cacheProgressGate_` in
  `MediaCache::maybeEmitCacheProgress:1136`), so the registry is one map keyed by
  `(kind, key)` and the C-ABI call carries a `kind` (download|cache). Subscription
  surfaces hooked: `handle.on` + `cache.on` (`downloadProgress`) and
  `StreamHandle.on` + per-key `cache.on` (`cacheProgress`). Tests: JS-core
  (dynamic min, auto-relax, both kinds), RN unit (`backend`/`MediaCache` sends
  `setProgressCadence(kind,…)` on sub/unsub with correct min), and an e2e that a
  50 ms subscriber observes ~50 ms while the cache default is 1 s.
- **Fast-follow:** Swift + Kotlin native facades landed (Phase 2, §10.10);
  Capacitor + Flutter facades, the web `cacheProgress` producer, and the
  adaptive `everyMs` passthrough all landed (Phase 3, §10.10). Only
  `README`/`TEST_MATRIX` copy remains.

### 10.8 Open sub-questions

- **A — global `cache.on` cost.** A global `everyMs` floor retunes *every* active
  key. Acceptable (it's what the subscriber asked for), but worth a note that a
  fast global subscriber makes all downloads chatty — the per-key form is
  preferred where possible.
- **B — floor clamp.** Do we enforce a minimum interval (e.g. ≥ 16 ms) to guard a
  pathological `everyMs: 1`? Proposed: **no** hard floor; `0` = every chunk is a
  documented, deliberate choice.
- **C — the `GetOptions` idea is dropped** (superseded by this section). If a
  *download-scoped* (not observer-scoped) cadence is ever wanted, it can be added
  later as a distinct knob without conflicting with this model.

### 10.9 Event-type scope — native retuning is progress-only

Depth 2's **native** producer retuning applies **only to the producer-gated
high-frequency events** — `downloadProgress` and `cacheProgress` (both in
Phase 1). Every other event type keeps **L2 JS-side throttling** exactly as
today.

| Event class | Native retuning (Depth 2) | Per-subscription `everyMs` (L2 JS filter) |
|---|---|---|
| `downloadProgress`, `cacheProgress` | **Yes** — subscription drives the per-key `ProgressGate` via min-aggregation | Still applies on top (coarser-only view) |
| All discrete events (`cacheStored`, `cacheEvicted`, `entryRevalidated`, `downloadCompleted`, …) | **No** — no source-side gate exists to retune | Yes, opt-in, unchanged (lossy — see §9.5) |

Rationale (consistent with §9.1's invariant *"all events throttleable; counting
consumers of discrete events must see all N by default"*):

- **No gate to retune.** Only progress events flow through a `ProgressGate`
  (`download_manager.cpp:482`); discrete events emit one-per-occurrence.
- **Native-dropping discrete events would be harmful** — it drops occurrences
  *before* the bridge, worse than a JS filter and unsafe for counting consumers.
- **Bridge-flood is a high-frequency-only problem** — the motivation for Depth 2
  simply doesn't exist for low-frequency discrete events.

Implementation consequence: the JS emitter cadence registry (§10.6-1) only issues
`setProgressCadence` for progress event types; `handle.on("cacheStored", …,
{ everyMs })` takes the unchanged JS-filter path and makes **no** native call.

### 10.10 Implemented — Depth 2 Phase 1 (RN-first)

Landed. What shipped, per layer, and the two refinements the implementation
settled on versus the sketch above:

**Refinement A — the subscription knob is `everyMs` only.** The producer cadence
is retuned by the *time interval* (`everyMs`) alone. `deltaPercent` / `deltaBytes`
stay **pure L2 JS filters** (consumer view), never pushed to native. So the
registry aggregates one number per `(kind, key)` — the min positive `everyMs` —
and the producer's `minBytes` stays at the cache-configured default. (The C ABI
still carries a `min_bytes` arg for generality; the SDKs pass `-1` = inherit.)
This sidesteps the mixed-`minBytes` AND-gate conflict §10.6-6 hand-waved and
matches the actual `SubscribeOptions` surface.

**Refinement B — `cacheProgress` retuning is wired where `cacheProgress` is
actually subscribable.** On the JS event buses `cacheProgress` is **not** a
`CacheEventType` (web `CacheEventEmitter`) nor an RN `EventType` — it's a
`StreamHandle` / `<StreamingVideo>` event (see
`media-cache-react-native/.../event-type-parity.test.ts`). So the
`cache.on`/`handle.on` cadence wiring drives **`downloadProgress`**; the native
core supports **both** kinds and the `cacheProgress` (kind 1) producer is
retunable via the same C ABI, reserved for the streaming path.

| Layer | File(s) | What |
|---|---|---|
| **C++ core** | `progress_gate.h` (`ProgressCadence`), `download_manager.{h,cpp}`, `media_cache.{h,cpp}` | `(key→interval/minBytes)` registry + `"*"` global; `setProgressCadence(kind,…)` / `clearProgressCadence`; both gates `resolve()` per emit. Tests: `test_download_progress.cpp`, `test_capi_events.cpp`. |
| **C ABI** | `mediacache.h`, `mediacache_capi.cpp` | `mc_set_progress_cadence(cache, kind, key, interval_ms, min_bytes)` / `mc_clear_progress_cadence`. |
| **Web / JS-core** | `event-emitter.ts` (`registerProgressCadence`/`minProgressInterval`), `download-handle.ts`, `media-cache.ts`, `strategies.ts` | Emitter cadence registry (min across per-key + global); `handle.on`/`cache.on` register on sub/unsub; `makeProgressGate` reads the resolved interval per tick. `downloadProgress` only (see B). Tests: `event-emitter.test.ts`. |
| **RN JS** | `MediaCache.ts` (`NativeProgressCadence`), `Handle.ts`, `NativeMediaCache.ts`, `types.ts` | JS ref-count + min + diff-push to `nm.setProgressCadence`/`clearProgressCadence` (optional → old builds degrade). Tests: `progress-cadence.test.ts`. |
| **RN iOS** | `ios/MediaCacheModule.mm` | `setProgressCadence` / `clearProgressCadence` → `cache->setProgressCadence(...)`. |
| **RN Android** | `NativeBridge.kt`, `jni_bridge.cpp`, Kotlin `MediaCache.kt`, `MediaCacheModule.kt`, oldarch spec | JNI + `@ReactMethod` → `cache->setProgressCadence(...)`. |

Per §10.8-C, **no** cadence fields were added to `CacheRequestOptions`.

**Phase 2 — native Swift + Kotlin `Handle.on`/`cache.on` facades (landed).**
The two first-party native SDKs now self-wire cadence, so a plain
`handle.on(.downloadProgress, options: .init(everyMs: 50)) { … }` retunes the
producer without the host touching the C ABI. Each SDK owns its own
`ProgressCadence` aggregator (a straight port of the RN JS `NativeProgressCadence`
— per-`(kind, key)` min + `"*"` global floor, diff-only pushes), shared across all
handles + `cache.on`. Because the native enums expose **both** `downloadProgress`
*and* `cacheProgress` as first-class per-key events (unlike the JS bus, refinement
B), these facades retune **both** kinds.

| Layer | File(s) | What |
|---|---|---|
| **Swift (`MediaCacheKit`)** | `ProgressCadence.swift`, `MediaCache.swift` (`registerProgressCadence` + `cache.on`), `Handle.swift` (`handle.on`), `MCNativeCache.{h,mm}` | Aggregator → `MCNativeCache.setProgressCadence/clear` → `cache->setProgressCadence(...)`. `everyMs`-only (min_bytes `-1`). Tests: `ProgressCadenceTests.swift` (11, parity with RN/Kotlin). |
| **Kotlin (`media-cache-android`)** | `ProgressCadence.kt`, `MediaCache.kt` (`registerProgressCadence` + `cache.on`), `Handle.kt` (`handle.on`, cadence disposers cleared on `cancel`) | Aggregator → `MediaCache.setProgressCadence/clear` → `NativeBridge` JNI. Tests: `ProgressCadenceTest.kt`. |

**Phase 3 — Capacitor + Flutter facades and the web `cacheProgress` producer (landed).**
The two remaining bridge SDKs now self-wire cadence exactly like RN, and the web
`cacheProgress` producer — which has no C ABI to push to — gets an equivalent
*in-process* retuning at the stream layer.

- **Capacitor.** A per-`cacheId` `NativeProgressCadence` (verbatim port of the RN
  aggregator) sits in the JS proxy; `handle.on(…, { everyMs })` registers through
  `HandleInit.registerCadence`, diff-pushes to new optional plugin methods
  `setProgressCadence` / `clearProgressCadence`. iOS routes to a new **public**
  `MediaCacheKit.MediaCache.setProgressCadence(kind:key:intervalMs:minBytes:)`
  (added for the bridge; wraps `MCNativeCache`); Android calls the existing
  public `dev.mediacache.MediaCache.setProgressCadence(...)`. `downloadProgress`
  only (kind 0) — `cacheProgress` is stream-only here, same as RN.
  - **Web parity.** The same aggregator/`Handle` wiring runs unchanged on web;
    the difference is only the boundary. `MediaCacheWeb.setProgressCadence` /
    `clearProgressCadence` forward the resolved interval into the JS core
    emitter (`_emitter.registerProgressCadence`), holding one live registration
    per `(kind, key)` (replace-on-repush, `"*"` → the emitter's `null` global
    bucket) and disposing them on `destroy`. Since the JS download producer
    resolves its emit rate from `min(configDefault, minProgressInterval)`
    (`strategies.ts`), a fine `everyMs` sibling genuinely retunes the *source* on
    web too — real producer parity, not just a consumer throttle. The web
    `create` config now also forwards `downloadProgress*`/`cacheProgress*`
    interval/min-bytes so an app's coarse default is honoured there as on native.
- **Flutter.** A pure-Dart `ProgressCadence` aggregator on `MediaCache`;
  `DownloadHandle.on(…, everyMs: …)` registers via `registerProgressCadence`.
  The push/clear callbacks dispatch on the hybrid bridge — MethodChannel on
  Android/iOS, direct FFI on desktop. New C-ABI bindings
  (`mc_set_progress_cadence` / `mc_clear_progress_cadence`, nullable/lazy so old
  embedded libs degrade), new channel methods, and native handlers
  (`FlutterMediaCachePlugin.kt` → `NativeBridge`, `.mm` → `cache->…`). Retunes
  **both** kinds (the Dart `EventType` enum has both, like the native SDKs).
- **Web `cacheProgress` (MSE/stream).** `cacheProgress` never crosses the JS cache
  bus, so there is no `setProgressCadence` — instead `createStream()` owns a
  stream-scoped cadence: a `(everyMs multiset + unthrottled-count)` across live
  `StreamHandle.on("cacheProgress", …, { everyMs })` subscribers. Both producers
  gate on the resolved finest interval (`0` while any unthrottled observer lives,
  else the min): the warm head-fill `emitProgress` and the attached MSE
  `emitCacheProgress` (via a `getCacheProgressGateMs` provider), so a coarse
  buffer-bar consumer stops the source walking buffered ranges every tick. Each
  subscription *also* gets a per-listener consumer throttle
  (`makeCacheProgressThrottle`, leading + terminal-100% always pass), mirroring
  `makeThrottled` on `DownloadHandle.on`.

| Layer | File(s) | What |
|---|---|---|
| **Capacitor** | `src/progress-cadence.ts`, `src/index.ts` (per-`cacheId` aggregator + `destroy` cleanup + `getLive` wiring), `src/Handle.ts` (`registerCadence`), `src/definitions.ts`, `ios/Plugin/MediaCachePlugin.swift`, `android/.../MediaCachePlugin.kt`; plus public `MediaCacheKit.MediaCache.setProgressCadence/clear`. **Web:** `src/web.ts` (`setProgressCadence`/`clearProgressCadence` → JS-core `_emitter.registerProgressCadence`; config forwards `*ProgressIntervalMs`/`*MinBytes`). `downloadProgress` only. Tests: `src/__tests__/progress-cadence.test.ts` (10), `src/__tests__/web-cadence.test.ts` (8); e2e `test-app-ionic/e2e/web-runtime.spec.ts` (`handle-cadence-retune`, now runs on web). |
| **Flutter** | `lib/src/progress_cadence.dart`, `lib/src/media_cache_io.dart` (`registerProgressCadence` + `DownloadHandle.on`), `lib/src/bindings.dart` (FFI), `lib/src/media_cache_channel.dart`, `android/.../FlutterMediaCachePlugin.kt`, `ios/Classes/FlutterMediaCachePlugin.mm`. Both kinds. Tests: `test/progress_cadence_test.dart` (11). |
| **Web (`media-cache`) — progressive/MSE** | `types.ts` (`StreamSubscribeOptions.everyMs`), `video/cache-progress-cadence.ts` (shared `makeCacheProgressThrottle`), `video/stream.ts` (stream-scoped cadence + warm gate + provider), `video/mse-session.ts` (`getCacheProgressGateMs` + `emitCacheProgress` gate). Tests: `video/__tests__/stream.test.ts`, `video/__tests__/mse-session.test.ts`, `video/__tests__/cache-progress-cadence.test.ts`. |
| **Web (`media-cache`) — adaptive (HLS/DASH)** | `video/adaptive-stream-handle.ts` (forwards `StreamSubscribeOptions` to the producer and re-applies them on delivery), `video/adaptive-player.ts` (producer: composite coverage as members land, gated on the shared cadence), `video/video-member-store.ts` (`onMemberWritten`), threaded through `hls/hls-cache-loader.ts` and `dash/dash-cache-interceptor.ts`. `everyMs` + `includeRanges` gate the coverage read, not just the payload. `totalSize` / `percent` are 0 by contract — a manifest carries no byte lengths, same as the C++ core for a composite parent. Tests: `video/__tests__/adaptive-cache-progress.test.ts`, `video/__tests__/video-member-coverage.test.ts`, `video/__tests__/cache-progress-cadence.test.ts`; e2e `video-hls-cache-progress` on both web suites. |

**Deferred (not yet done):** `TEST_MATRIX` copy.

Adaptive byte-level `cacheProgress` production was deferred here as a separate
feature rather than a cadence gap, and has since been built — not as the
loader/interceptor byte tally sketched above, but off composite coverage, which
is already maintained and is what the native core reports for the same case. It
also turned the two cadence gates into one shared tracker
(`createCacheProgressCadence`), since a second hand-rolled copy of "the finest
rate any live subscriber asked for" is how the two producers would have drifted.
