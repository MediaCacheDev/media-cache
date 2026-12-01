/// Cache-key derivation, kept step for step with the other implementations
/// of the same rules:
///
///   - C++ core: `cpp/libmediacache/src/cache_key.cpp`
///   - JS core:  `js/core/src/cache-key.ts`
///
/// `conformance/cache-keys.json` at the repo root holds the cases all three
/// must agree on.
///
/// Deliberately not exported from `package:media_cache` - callers reach these
/// rules through `MediaCache.cacheKey`.
library;

import 'dart:convert';

/// Normalise a URL for use as a cache key.
///
/// The key is the URL as a browser would send it - scheme and host
/// lowercased, default port and userinfo dropped, dot segments resolved, and
/// only the characters the URL standard encodes percent-encoded - with the
/// query pieces (when kept) sorted by name and otherwise left alone.
///
/// The sort is the part that bites. The core treats `?b=2&a=1` and `?a=1&b=2`
/// as one key, so a caller that derives a key locally and compares it against
/// the key on an event (which is what `Handle.on` does to filter) will
/// match nothing at all if it skips the sort and the URL's params happen to be
/// written out of alphabetical order.
///
/// Anything that isn't `scheme://...`, or that the URL standard rejects, comes
/// back unchanged. Non-ASCII and `%`-escaped hosts are kept as written, bar
/// ASCII case: only the JS core runs those through a full host parser.
String normalizeUrl(String url, {bool includeQueryString = false}) {
  final input = url
      .replaceAll(RegExp('[\t\n\r]'), '')
      .replaceAll(RegExp('^[\u0000-\u0020]+|[\u0000-\u0020]+\$'), '');
  final schemeMatch = RegExp(
    r'^([A-Za-z][A-Za-z0-9+.\-]*)://',
  ).firstMatch(input);
  if (schemeMatch == null) return url;
  final scheme = _asciiLower(schemeMatch.group(1)!);
  final special = _specialSchemePorts.containsKey(scheme);

  var start = schemeMatch.end;
  if (special && scheme != 'file') {
    while (start < input.length &&
        (input[start] == '/' || input[start] == r'\')) {
      start++;
    }
  }
  var end = start;
  while (end < input.length && !_endsAuthority(input[end], special)) {
    end++;
  }
  final authority = _parseAuthority(
    input.substring(start, end),
    scheme,
    special,
  );
  if (authority == null) return url;

  var rest = input.substring(end);
  final hashAt = rest.indexOf('#');
  if (hashAt >= 0) rest = rest.substring(0, hashAt);
  final queryAt = rest.indexOf('?');
  var rawPath = queryAt >= 0 ? rest.substring(0, queryAt) : rest;
  if (special) rawPath = rawPath.replaceAll(r'\', '/');

  final base = '$scheme://$authority${_normalizePath(rawPath, special)}';
  if (!includeQueryString || queryAt < 0) return base;
  final query = _normalizeQuery(rest.substring(queryAt + 1), special);
  return query.isEmpty ? base : '$base?$query';
}

/// Schemes the URL standard calls "special", with their default ports.
const _specialSchemePorts = {
  'http': '80',
  'https': '443',
  'ws': '80',
  'wss': '443',
  'ftp': '21',
  'file': '',
};

// The URL standard's percent-encode sets, less the C0 controls and non-ASCII
// that every set encodes.
const _pathEncodeSet = ' "#<>?`{}';
const _queryEncodeSet = ' "#<>';
const _specialQueryEncodeSet = ' "#<>\'';

bool _endsAuthority(String ch, bool special) =>
    ch == '/' || ch == '?' || ch == '#' || (special && ch == r'\');

String _asciiLower(String s) =>
    s.replaceAllMapped(RegExp('[A-Z]+'), (m) => m[0]!.toLowerCase());

/// `host[:port]` for the key, or `null` where the URL standard fails the parse.
String? _parseAuthority(String authority, String scheme, bool special) {
  final at = authority.lastIndexOf('@');
  if (at >= 0 && scheme == 'file') return null;
  final hostPort = at >= 0 ? authority.substring(at + 1) : authority;

  String rawHost;
  String? rawPort;
  if (hostPort.startsWith('[')) {
    final close = hostPort.indexOf(']');
    if (close < 0) return null;
    rawHost = hostPort.substring(0, close + 1);
    final after = hostPort.substring(close + 1);
    if (after.isNotEmpty && !after.startsWith(':')) return null;
    rawPort = after.isNotEmpty ? after.substring(1) : null;
  } else {
    final colon = hostPort.indexOf(':');
    rawHost = colon >= 0 ? hostPort.substring(0, colon) : hostPort;
    rawPort = colon >= 0 ? hostPort.substring(colon + 1) : null;
  }

  var port = '';
  if (rawPort != null && rawPort.isNotEmpty) {
    if (!RegExp(r'^[0-9]+$').hasMatch(rawPort) || scheme == 'file') return null;
    final n = BigInt.parse(rawPort);
    if (n > BigInt.from(65535)) return null;
    port = n.toString();
    if (special && _specialSchemePorts[scheme] == port) port = '';
  }

  final bracketed = rawHost.startsWith('[');
  String host;
  if (special) {
    if (!bracketed &&
        RegExp('[\u0000-\u0020<>\\[\\]^|\u007f]').hasMatch(rawHost)) {
      return null;
    }
    host = _asciiLower(rawHost);
    if (scheme == 'file' && host == 'localhost') host = '';
  } else {
    if (!bracketed && RegExp('[\u0000 <>\\[\\]^|]').hasMatch(rawHost)) {
      return null;
    }
    host = _percentEncode(rawHost, '');
  }

  if (host.isEmpty && (port.isNotEmpty || (special && scheme != 'file'))) {
    return null;
  }
  return port.isEmpty ? host : '$host:$port';
}

String _normalizePath(String path, bool special) {
  if (path.isEmpty) return special ? '/' : '';
  final segments = path.substring(1).split('/');
  final out = <String>[];
  for (var i = 0; i < segments.length; i++) {
    final last = i == segments.length - 1;
    final lower = _asciiLower(segments[i]);
    if (lower == '..' ||
        lower == '.%2e' ||
        lower == '%2e.' ||
        lower == '%2e%2e') {
      if (out.isNotEmpty) out.removeLast();
      if (last) out.add('');
    } else if (lower == '.' || lower == '%2e') {
      if (last) out.add('');
    } else {
      out.add(_percentEncode(segments[i], _pathEncodeSet));
    }
  }
  return '/${out.join('/')}';
}

/// Pieces sorted by name - the bytes before the first `=` - stably, so
/// repeated names keep their order.
String _normalizeQuery(String query, bool special) {
  final pieces = _percentEncode(
    query,
    special ? _specialQueryEncodeSet : _queryEncodeSet,
  ).split('&').where((p) => p.isNotEmpty).toList();
  String nameOf(String piece) {
    final eq = piece.indexOf('=');
    return eq >= 0 ? piece.substring(0, eq) : piece;
  }

  // List.sort isn't stable; the index breaks ties.
  final indexed = List.generate(pieces.length, (i) => (i, pieces[i]));
  indexed.sort((a, b) {
    final byName = nameOf(a.$2).compareTo(nameOf(b.$2));
    return byName != 0 ? byName : a.$1.compareTo(b.$1);
  });
  return indexed.map((e) => e.$2).join('&');
}

/// Encodes C0 controls, non-ASCII (as UTF-8), and [set]; existing `%XX`
/// escapes are left alone.
String _percentEncode(String s, String set) {
  final out = StringBuffer();
  for (final rune in s.runes) {
    final ch = String.fromCharCode(rune);
    if (rune < 0x20 || rune > 0x7e) {
      for (final byte in utf8.encode(ch)) {
        out.write('%${byte.toRadixString(16).toUpperCase().padLeft(2, '0')}');
      }
    } else if (set.contains(ch)) {
      out.write('%${rune.toRadixString(16).toUpperCase().padLeft(2, '0')}');
    } else {
      out.write(ch);
    }
  }
  return out.toString();
}
