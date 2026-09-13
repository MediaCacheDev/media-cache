/// Cache-key derivation, kept byte-for-byte in step with the other
/// implementations of the same rules:
///
///   - C++ core: `native/libmediacache/src/cache_key.cpp`
///   - JS core:  `js/core/src/cache-key.ts`
///
/// Deliberately not exported from `package:media_cache` — callers reach these
/// rules through `MediaCache.cacheKey`.
library;

/// Normalise a URL for use as a cache key.
///
/// Reconstructs `scheme://host/path` (host keeps its port), drops the
/// fragment, and — when the query string is kept — **sorts the `k=v` pairs**.
///
/// The sort is the part that bites. The core treats `?b=2&a=1` and `?a=1&b=2`
/// as one key, so a caller that derives a key locally and compares it against
/// the key on an event (which is what `DownloadHandle.on` does to filter) will
/// match nothing at all if it skips the sort and the URL's params happen to be
/// written out of alphabetical order.
///
/// An unparseable URL comes back unchanged, matching the core's early-out.
String normalizeUrl(String url, {bool includeQueryString = false}) {
  final schemeEnd = url.indexOf('://');
  if (schemeEnd < 0) return url;

  final scheme = url.substring(0, schemeEnd);
  final hostStart = schemeEnd + 3;
  final pathStart = url.indexOf('/', hostStart);

  // Origin-only URL — the core supplies the root path.
  if (pathStart < 0) return '$scheme://${url.substring(hostStart)}/';

  final host = url.substring(hostStart, pathStart);
  final queryStart = url.indexOf('?', pathStart);
  final fragStart = url.indexOf('#', pathStart);

  final String path;
  var query = '';
  if (queryStart >= 0 && (fragStart < 0 || queryStart < fragStart)) {
    path = url.substring(pathStart, queryStart);
    query = url.substring(queryStart + 1, fragStart >= 0 ? fragStart : url.length);
  } else if (fragStart >= 0) {
    path = url.substring(pathStart, fragStart);
  } else {
    path = url.substring(pathStart);
  }

  if (!includeQueryString || query.isEmpty) return '$scheme://$host$path';

  // Sorted as whole `k=v` strings rather than by key, which is what the C++
  // core does, so repeated keys also order deterministically.
  final params = query.split('&')..removeWhere((p) => p.isEmpty);
  params.sort();
  return '$scheme://$host$path?${params.join('&')}';
}
