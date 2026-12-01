// Reactive `MediaCache.watch()` core.
//
// Extracted from `MediaCache` so the Stream contract - initial loading
// snapshot → resolved snapshot → re-emit on every `entryRevalidated` for
// the matching key - can be unit-tested with fake [CachedMedia] /
// [CacheEntry] / [CacheEvent] producers, no FFI or MethodChannel required.

import 'dart:async';

import 'log_vocabulary.dart';
import 'logging.dart';
import 'types.dart';

/// Build the [Stream] backing [MediaCache.watch]. Public for testing only.
///
/// * [getFn] - resolves the entry. Called once with [initialOpts] on listen,
///   then on every matching `entryRevalidated` event with `cacheOnly`.
/// * [getEntryFn] - fetches metadata for version derivation; tolerated to
///   throw or return null.
/// * [eventStreamFn] - supplies the platform's [CacheEvent] stream;
///   filtered to `entryRevalidated` for the observed key.
///
/// The version stamp is `${cachedBytes}:${lastAccessedAt}` when entry
/// metadata is available, falling back to `${sizeBytes}:0`. Both fields
/// flip on SWR mutations (200 changes `cachedBytes`; 304 bumps
/// `lastAccessedAt`), so `ValueKey(state.version)` is sufficient to force
/// a `Image.file` / `VideoPlayerController.file` rebuild.
Stream<CachedMediaState> buildWatchStream({
  required String url,
  required GetOptions initialOpts,
  required Future<CachedMedia?> Function(String url, GetOptions opts) getFn,
  required Future<CacheEntry?> Function(String cacheKey) getEntryFn,
  required Stream<CacheEvent> Function() eventStreamFn,
  Log log = Log.silent,
}) {
  late StreamController<CachedMediaState> controller;
  StreamSubscription<CacheEvent>? eventSub;
  String? observedCacheKey;
  String? lastSrc;
  String? lastVersion;
  CachedMedia? lastEntry;
  var cancelled = false;
  var emitting = false;

  Future<void> emitInitial() async {
    if (cancelled || controller.isClosed) return;
    if (emitting) return;
    emitting = true;
    try {
      final result = await getFn(url, initialOpts);
      if (cancelled || controller.isClosed) return;

      if (result == null) {
        controller.add(
          const CachedMediaState(loading: false, status: HandleStatus.idle),
        );
        return;
      }

      observedCacheKey = result.cacheKey;
      lastSrc = rawSrcOf(result);

      // Pull mutable metadata so the version reflects entry-level state.
      // Tolerated to throw/return null - we still emit a src-only snapshot
      // so consumers never get stuck loading.
      CacheEntry? entry;
      try {
        entry = await getEntryFn(result.cacheKey);
      } catch (e) {
        // Tolerated, but it downgrades the version stamp to size-only, which
        // makes a later revalidation look like "nothing changed".
        log.debug(
          LogEvents.indexRefreshFailed,
          () => {LogFields.cacheKey: result.cacheKey, LogFields.error: e},
        );
        entry = null;
      }
      final version = entry != null
          ? '${entry.cachedBytes}:${entry.lastAccessedAt}'
          : '${result.sizeBytes}:0';

      if (cancelled || controller.isClosed) return;
      lastVersion = version;
      lastEntry = result;
      controller.add(
        CachedMediaState(
          src: rawSrcOf(result),
          version: version,
          loading: false,
          status: HandleStatus.cached,
          entry: result,
        ),
      );
    } catch (e) {
      if (cancelled || controller.isClosed) return;
      controller.add(
        CachedMediaState(
          loading: false,
          status: HandleStatus.error,
          error: e.toString(),
        ),
      );
    } finally {
      emitting = false;
    }
  }

  // Metadata-only re-emit triggered by `entryRevalidated`. We deliberately
  // *do not* re-issue `getFn` here:
  //   * `cacheOnly` would refuse `max-age=0` entries (the common SWR case)
  //   * `cacheFirst`/`networkFirst` would loop on 200 swaps
  //   * `staleWhileRevalidate` would fire another bg revalidation → infinite
  //     ping-pong with servers that flip bytes per ETag.
  // The on-disk src is stable across revalidation (same key → same file),
  // so re-reading the entry metadata is sufficient to emit a fresh
  // `(src, version)` pair and let widgets reload via `ValueKey(version)`.
  Future<void> emitRevalidated() async {
    if (cancelled || controller.isClosed) return;
    if (emitting) return;
    if (observedCacheKey == null) return;
    emitting = true;
    try {
      // Surface the "in flight" phase so consumers can render a subtle
      // indicator (e.g. spinner overlay) without losing the previously
      // resolved bytes. The previously resolved [entry] stays attached
      // - its `src` is stable across revalidation (same key → same
      // file), so `entry.data()` / `entry.text()` will read whatever
      // bytes are currently on disk. Mirrors the web `Handle`
      // contract.
      controller.add(
        CachedMediaState(
          src: lastSrc,
          version: lastVersion,
          loading: true,
          status: HandleStatus.revalidating,
          entry: lastEntry,
        ),
      );

      CacheEntry? entry;
      try {
        entry = await getEntryFn(observedCacheKey!);
      } catch (e) {
        // Here the cost is higher than above: a null entry is reported to the
        // consumer as "gone", so a metadata read that merely failed presents as
        // an invalidation.
        log.warn(
          LogEvents.indexRefreshFailed,
          () => {LogFields.cacheKey: observedCacheKey, LogFields.error: e},
        );
        entry = null;
      }
      if (cancelled || controller.isClosed) return;

      // No entry means it was invalidated mid-flight - surface a "gone"
      // snapshot rather than a stale `(src, version)` pair.
      if (entry == null) {
        lastVersion = null;
        lastEntry = null;
        controller.add(
          const CachedMediaState(loading: false, status: HandleStatus.idle),
        );
        return;
      }

      final newVersion = '${entry.cachedBytes}:${entry.lastAccessedAt}';
      // Distinguish a 200 byte swap from a 304 TTL refresh: a fresh
      // version stamp means new bytes landed (`revalidated`), an
      // unchanged stamp means only `lastAccessedAt` was bumped - fall
      // back to `cached` so consumers can ignore no-op revalidations.
      final fresh = newVersion != lastVersion;
      lastVersion = newVersion;
      // Reconstruct the `CachedMedia` snapshot with fresh sizeBytes from
      // the metadata read so callers reading `state.entry!.sizeBytes`
      // (or `state.sizeBytes`) see the post-revalidation byte count.
      // `entry.data()` / `entry.text()` read straight from `lastSrc!` - or
      // through the cache when there is no file - so body methods always see
      // whatever bytes are currently stored.
      final previous = lastEntry;
      lastEntry = CachedMedia(
        src: lastSrc!,
        fromCache: true,
        sizeBytes: entry.cachedBytes,
        cacheKey: observedCacheKey!,
        readStored: previous == null ? null : storedBodyReaderOf(previous),
      );
      controller.add(
        CachedMediaState(
          src: lastSrc,
          version: newVersion,
          loading: false,
          status: fresh ? HandleStatus.revalidated : HandleStatus.cached,
          entry: lastEntry,
        ),
      );
    } finally {
      emitting = false;
    }
  }

  controller = StreamController<CachedMediaState>(
    onListen: () {
      controller.add(
        const CachedMediaState(loading: true, status: HandleStatus.downloading),
      );
      // Kick off resolution + subscribe to revalidation events. The
      // subscribe happens after the initial fetch resolves so observedKey
      // is populated before any event filtering runs.
      emitInitial().then((_) {
        if (cancelled || controller.isClosed) return;
        eventSub = eventStreamFn()
            .where(
              (e) =>
                  e.type == EventType.entryRevalidated &&
                  observedCacheKey != null &&
                  e.cacheKey == observedCacheKey,
            )
            .listen((_) {
              emitRevalidated();
            });
      });
    },
    onCancel: () async {
      cancelled = true;
      await eventSub?.cancel();
      eventSub = null;
    },
  );

  return controller.stream;
}
