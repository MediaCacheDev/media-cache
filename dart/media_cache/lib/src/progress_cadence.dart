// Subscription-driven native producer-cadence aggregator (design §10.6).
//
// A straight port of the React Native `NativeProgressCadence` and the Swift /
// Kotlin `ProgressCadence` aggregators, so every binding behaves identically.
// It collapses many `handle.on(…, everyMs: …)` subscriptions into a single
// resolved interval per `(kind, key)` - the finest (min) across that key's
// subscribers combined with the global floor - and pushes only the *diffs* to
// native, so a burst of subscribe/unsubscribe churns at most one native call
// per key whose resolved value actually moved. The native side stays dumb: it
// stores the pushed value and feeds it to the coalescer. Each subscriber still
// filters its own view via the client-side throttle on top; this only governs
// how often the *source* emits.

/// Push a resolved interval for `(kind, key)` to native. `cacheKey` is a cache key
/// or `"*"` for a global floor.
typedef ProgressCadencePush =
    void Function(int kind, String cacheKey, int intervalMs);

/// Relax a `(kind, key)` cadence override back to the configured default.
typedef ProgressCadenceClear = void Function(int kind, String cacheKey);

int? _minOf(List<int>? arr) {
  if (arr == null || arr.isEmpty) return null;
  var m = arr[0];
  for (final v in arr) {
    if (v < m) m = v;
  }
  return m;
}

/// Ref-count + min aggregator that retunes the native producer cadence.
/// `kind` mirrors the C ABI `ProgressKind`: `0` = downloadProgress,
/// `1` = cacheProgress.
class ProgressCadence {
  ProgressCadence(this._push, this._clear);

  final ProgressCadencePush _push;
  final ProgressCadenceClear _clear;

  // kind -> global everyMs multiset
  final Map<int, List<int>> _global = {};
  // kind -> key -> everyMs multiset
  final Map<int, Map<String, List<int>>> _perCacheKey = {};
  // kind -> (key|"*") -> last value pushed to native (diff suppression)
  final Map<int, Map<String, int>> _lastPushed = {};

  /// Register a subscriber's requested [everyMs] for `(kind, key)`. `key == null`
  /// registers a global (keyless) floor. No-op (inert disposer) for a
  /// non-positive [everyMs]. The returned disposer removes exactly this request
  /// and relaxes the producer if it was the finest.
  void Function() register(int kind, String? cacheKey, int everyMs) {
    if (everyMs <= 0) return () {};
    final arr = cacheKey == null
        ? _globalBucket(kind)
        : _perCacheKeyBucket(kind, cacheKey);
    arr.add(everyMs);
    _recompute(kind);
    var disposed = false;
    return () {
      if (disposed) return;
      disposed = true;
      arr.remove(everyMs);
      if (cacheKey != null && arr.isEmpty) _perCacheKey[kind]?.remove(cacheKey);
      _recompute(kind);
    };
  }

  List<int> _globalBucket(int kind) => _global.putIfAbsent(kind, () => <int>[]);

  List<int> _perCacheKeyBucket(int kind, String cacheKey) => _perCacheKey
      .putIfAbsent(kind, () => {})
      .putIfAbsent(cacheKey, () => <int>[]);

  /// Recompute the desired per-key resolved intervals for [kind] and push only
  /// the diffs. A per-key interval is the min of that key's own subscribers and
  /// the global floor; the `"*"` entry carries the global floor alone (native
  /// uses it for any key without a per-key override).
  void _recompute(int kind) {
    final globalMin = _minOf(_global[kind]);
    final desired = <String, int>{};
    if (globalMin != null) desired['*'] = globalMin;
    final byCacheKey = _perCacheKey[kind];
    if (byCacheKey != null) {
      byCacheKey.forEach((cacheKey, arr) {
        final cacheKeyMin = _minOf(arr);
        if (cacheKeyMin == null && globalMin == null) return;
        final int m;
        if (globalMin == null) {
          m = cacheKeyMin!;
        } else if (cacheKeyMin == null) {
          m = globalMin;
        } else {
          m = globalMin < cacheKeyMin ? globalMin : cacheKeyMin;
        }
        desired[cacheKey] = m;
      });
    }
    final last = _lastPushed.putIfAbsent(kind, () => {});
    desired.forEach((cacheKey, val) {
      if (last[cacheKey] != val) {
        _push(kind, cacheKey, val);
        last[cacheKey] = val;
      }
    });
    for (final cacheKey in last.keys.toList()) {
      if (!desired.containsKey(cacheKey)) {
        _clear(kind, cacheKey);
        last.remove(cacheKey);
      }
    }
  }
}
