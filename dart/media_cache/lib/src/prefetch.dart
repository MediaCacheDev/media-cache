import 'types.dart';

/// Merge a batch's [shared] options with one item's [item] options for
/// [MediaCache.prefetch]: item wins per field, `tags` are UNIONED, `cacheKey`
/// is taken ONLY from the item (a shared cacheKey would collide across the
/// batch, so it is dropped), and `priority` defaults to [DownloadPriority.low]
/// when neither layer set a non-default one. Mirrors the JS/C++ core merge.
///
/// Top-level (not private) so it is unit-testable in isolation without needing
/// the native library.
GetOptions mergePrefetchOptions(GetOptions? shared, GetOptions? item) {
  final s = shared ?? const GetOptions();
  final i = item;
  final tags = <String>[
    ...s.tags,
    for (final t in (i?.tags ?? const <String>[]))
      if (!s.tags.contains(t)) t,
  ];
  final strategy = i?.strategy ?? s.strategy;
  var priority = (i != null && i.priority != DownloadPriority.normal)
      ? i.priority
      : s.priority;
  if (priority == DownloadPriority.normal) priority = DownloadPriority.low;
  return GetOptions(
    strategy: strategy,
    ttl: i?.ttl ?? s.ttl,
    cacheKey: i?.cacheKey, // item-only (shared cacheKey dropped)
    ignoreServerHeaders:
        (i?.ignoreServerHeaders ?? false) || s.ignoreServerHeaders,
    tags: tags,
    headers: {...s.headers, ...(i?.headers ?? const {})},
    includeQueryString: i?.includeQueryString ?? s.includeQueryString,
    resolveSignedUrl: i?.resolveSignedUrl ?? s.resolveSignedUrl,
    retry: i?.retry ?? s.retry,
    timeouts: i?.timeouts?.over(s.timeouts) ?? s.timeouts,
    negativeCache: i?.negativeCache ?? s.negativeCache,
    maxInMemoryBodyBytes: i?.maxInMemoryBodyBytes ?? s.maxInMemoryBodyBytes,
    pinned: (i?.pinned ?? false) || s.pinned,
    priority: priority,
    range: i?.range ?? s.range,
    rangeSeconds: i?.rangeSeconds ?? s.rangeSeconds,
    version: i?.version ?? s.version,
  );
}
