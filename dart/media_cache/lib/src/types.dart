import 'dart:typed_data';

import 'extensions.dart';
import 'log_vocabulary.dart';
import 'logging.dart';

/// How a request chooses between the cache and the network, named by [type].
///
/// The built-ins are the static members; `CacheStrategy('my-type', {...})`
/// selects a strategy an app registered from its own C++ with
/// `registerCacheStrategyFactory()`. Options travel with the value and are
/// never persisted: an entry stores only its [type], and a later request for
/// that entry gets the instance [CacheConfig.strategies] configured.
///
/// ```dart
/// CacheConfig(strategy: const NetworkFirst(fallbackAfterMs: 3000))
/// cache.get(url, strategy: const CacheStrategy('wifi-only', {'cellularMaxBytes': 5000000}))
/// ```
class CacheStrategy {
  /// `'cache-first'`, `'network-first'`, `'stale-while-revalidate'`,
  /// `'cache-only'`, `'network-only'`, or a registered custom type.
  final String type;

  final Map<String, Object> _config;

  const CacheStrategy(this.type, [Map<String, Object> config = const {}])
      : _config = config;

  /// Options handed to the strategy's factory: `int`, `double`, `String` or
  /// `bool` values.
  Map<String, Object> get config => _config;

  static const cacheFirst = CacheStrategy('cache-first');
  static const networkFirst = NetworkFirst();
  static const staleWhileRevalidate = CacheStrategy('stale-while-revalidate');
  static const cacheOnly = CacheStrategy('cache-only');
  static const networkOnly = CacheStrategy('network-only');

  static const _builtIns = [
    cacheFirst,
    networkFirst,
    staleWhileRevalidate,
    cacheOnly,
    networkOnly,
  ];

  /// The built-in named [type] when [config] holds only options it models,
  /// else a plain [CacheStrategy] carrying [config] as given.
  static CacheStrategy fromType(String type,
      [Map<String, Object> config = const {}]) {
    if (type == networkFirst.type &&
        config.keys.every((k) => k == 'fallbackAfterMs')) {
      final ms = config['fallbackAfterMs'];
      return ms is num ? NetworkFirst(fallbackAfterMs: ms.toInt()) : networkFirst;
    }
    if (config.isNotEmpty) return CacheStrategy(type, config);
    for (final s in _builtIns) {
      if (s.type == type) return s;
    }
    return CacheStrategy(type);
  }

  @override
  bool operator ==(Object other) =>
      other is CacheStrategy &&
      other.type == type &&
      other.config.length == config.length &&
      config.entries.every((e) => other.config[e.key] == e.value);

  @override
  int get hashCode => Object.hash(
      type,
      Object.hashAllUnordered(
          config.entries.map((e) => Object.hash(e.key, e.value))));

  @override
  String toString() =>
      config.isEmpty ? 'CacheStrategy($type)' : 'CacheStrategy($type, $config)';
}

/// Fetch; fall back to the cache when the network fails. With
/// [fallbackAfterMs], also answer from the cache once the network has gone
/// that long without answering. The download keeps going and refreshes the
/// cache; with nothing cached, the request waits for it.
class NetworkFirst extends CacheStrategy {
  final int? fallbackAfterMs;

  const NetworkFirst({this.fallbackAfterMs}) : super('network-first');

  @override
  Map<String, Object> get config => fallbackAfterMs == null
      ? const {}
      : {'fallbackAfterMs': fallbackAfterMs!};
}

/// Storage backend for the web (Flutter web / JS) platform.
///
/// On native platforms this is ignored - the C++ core uses the filesystem.
enum WebStorageType {
  /// IndexedDB via `IndexedDBStorageAdapter`.
  indexeddb,

  /// Cache API via `CacheApiStorageAdapter` (default).
  /// Pairs with a Service Worker for zero-blob-URL image serving.
  cacheApi,

  /// Origin Private File System via `OPFSStorageAdapter`.
  /// Best for large files and video range serving through the SW.
  opfs,
}

enum DownloadPriority {
  high(0),
  normal(1),
  low(2),
  background(3);

  final int value;
  const DownloadPriority(this.value);
}

enum VideoDownloadMode {
  progressive(0),
  full(1);

  final int value;
  const VideoDownloadMode(this.value);
}

enum RetryBackoff {
  fixed('fixed'),
  exponential('exponential'),
  linear('linear');

  /// JSON string value for this backoff kind ("fixed" | "exponential" | "linear").
  final String jsonValue;
  const RetryBackoff(this.jsonValue);
}

/// `null` for an absent or unrecognised curve, so a policy written by a newer
/// core still decodes its other fields.
RetryBackoff? _backoffFromJson(Object? raw) {
  if (raw is! String) return null;
  for (final b in RetryBackoff.values) {
    if (b.jsonValue == raw) return b;
  }
  return null;
}

/// Per-HTTP-status-code retry override (HTTP lane only). Used via
/// [HttpRetryConfig.perStatusCode].
///
/// Sparse override that lets you change the **retry decision**, the
/// **base backoff delay**, and the **retry cap** for a specific HTTP
/// status code (e.g. opt `429` into the retry lane while keeping the
/// cache-level `maxRetries: 0` default for everything else). Anything
/// left `null` inherits from the parent [HttpRetryConfig].
///
/// Only HTTP-lane fields exist here - the transport lane fires when
/// `httpStatus == 0` so per-status-code overrides for transport
/// fields are conceptually meaningless and the C++ engine doesn't
/// honour them.
///
/// Aligned with `StatusCodeRetryConfig` on every binding and with the
/// 3-field `StatusCodeRetryPolicy` in
/// `libmediacache/include/mediacache/retry_policy.h`. Wire JSON keys
/// are `{ retry, backoffMs, maxRetries }`.
class StatusCodeRetryConfig {
  /// Whether to retry on this status code. When `false`, fail immediately.
  final bool? retry;

  /// Override the base backoff delay for this status code (ms).
  final int? backoffMs;

  /// Override the HTTP-lane `maxRetries` for this status code.
  final int? maxRetries;

  const StatusCodeRetryConfig({
    this.retry,
    this.backoffMs,
    this.maxRetries,
  });

  Map<String, dynamic> toJson() {
    final m = <String, dynamic>{};
    if (retry != null) m['retry'] = retry;
    if (backoffMs != null) m['backoffMs'] = backoffMs;
    if (maxRetries != null) m['maxRetries'] = maxRetries;
    return m;
  }

  factory StatusCodeRetryConfig.fromJson(Map<String, dynamic> m) =>
      StatusCodeRetryConfig(
        retry: m['retry'] as bool?,
        backoffMs: (m['backoffMs'] as num?)?.toInt(),
        maxRetries: (m['maxRetries'] as num?)?.toInt(),
      );
}

/// HTTP-lane retry policy - retries for requests that **completed** but
/// came back with a retryable HTTP error status (5xx / 408 / 429 by
/// default, per-code overrides via [perStatusCode]).
///
/// **Disabled by default** - the engine never blindly retries HTTP error
/// codes unless you opt in with `enabled: true`.
class HttpRetryConfig {
  /// Lane switch. Default `false`.
  final bool? enabled;

  /// Max retries once the lane is enabled. Default `3`.
  final int? maxRetries;

  /// Backoff curve. Default [RetryBackoff.exponential].
  final RetryBackoff? backoff;

  /// Base backoff in ms. Default `1000`.
  final int? backoffDelayMs;

  /// Upper bound on any single backoff delay, in ms. Default `60000`.
  final int? maxBackoffDelayMs;

  /// ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%).
  /// Default `0.2`.
  final double? backoffJitter;

  /// Per-HTTP-status-code overrides keyed by status code (e.g. `503`).
  /// Only consulted when the lane is enabled.
  final Map<int, StatusCodeRetryConfig>? perStatusCode;

  const HttpRetryConfig({
    this.enabled,
    this.maxRetries,
    this.backoff,
    this.backoffDelayMs,
    this.maxBackoffDelayMs,
    this.backoffJitter,
    this.perStatusCode,
  });

  Map<String, dynamic> toJson() {
    final m = <String, dynamic>{};
    if (enabled != null) m['enabled'] = enabled;
    if (maxRetries != null) m['maxRetries'] = maxRetries;
    if (backoff != null) m['backoff'] = backoff!.jsonValue;
    if (backoffDelayMs != null) m['backoffDelayMs'] = backoffDelayMs;
    if (maxBackoffDelayMs != null) m['maxBackoffDelayMs'] = maxBackoffDelayMs;
    if (backoffJitter != null) m['backoffJitter'] = backoffJitter;
    if (perStatusCode != null && perStatusCode!.isNotEmpty) {
      m['perStatusCode'] = perStatusCode!.map(
        (code, cfg) => MapEntry(code.toString(), cfg.toJson()),
      );
    }
    return m;
  }

  factory HttpRetryConfig.fromJson(Map<String, dynamic> m) {
    Map<int, StatusCodeRetryConfig>? perStatus;
    final raw = m['perStatusCode'];
    if (raw is Map) {
      final parsed = <int, StatusCodeRetryConfig>{};
      raw.forEach((k, v) {
        final code = int.tryParse('$k');
        if (code != null && v is Map) {
          parsed[code] =
              StatusCodeRetryConfig.fromJson(Map<String, dynamic>.from(v));
        }
      });
      if (parsed.isNotEmpty) perStatus = parsed;
    }
    return HttpRetryConfig(
      enabled: m['enabled'] as bool?,
      maxRetries: (m['maxRetries'] as num?)?.toInt(),
      backoff: _backoffFromJson(m['backoff']),
      backoffDelayMs: (m['backoffDelayMs'] as num?)?.toInt(),
      maxBackoffDelayMs: (m['maxBackoffDelayMs'] as num?)?.toInt(),
      backoffJitter: (m['backoffJitter'] as num?)?.toDouble(),
      perStatusCode: perStatus,
    );
  }
}

/// Transport-lane retry policy - retries for requests that **never
/// completed** (offline, DNS, TCP reset, timeout).
///
/// **Enabled by default** with `waitForReconnect: true`, so a download
/// automatically resumes when connectivity returns, while `maxRetries: 3`
/// keeps a persistently failing transport from spinning forever.
class TransportRetryConfig {
  /// Lane switch. Default `true`.
  final bool? enabled;

  /// Total cap on transport-lane retry attempts. Default `3`; `-1` =
  /// unlimited; `0` = no transport retries.
  final int? maxRetries;

  /// When `true` (default), transport failures wait for an `online` event
  /// between retries (bounded by [reconnectWaitMs]). When `false`, retries
  /// just sleep the backoff curve.
  final bool? waitForReconnect;

  /// Milliseconds to wait for an `online` event before giving up on one
  /// reconnect cycle. `-1` (default) means wait indefinitely.
  final int? reconnectWaitMs;

  /// Backoff curve. Default [RetryBackoff.exponential].
  final RetryBackoff? backoff;

  /// Base backoff in ms. Default `1000`.
  final int? backoffDelayMs;

  /// Upper bound on any single backoff delay, in ms. Default `60000`.
  final int? maxBackoffDelayMs;

  /// ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%).
  /// Default `0.2`.
  final double? backoffJitter;

  const TransportRetryConfig({
    this.enabled,
    this.maxRetries,
    this.waitForReconnect,
    this.reconnectWaitMs,
    this.backoff,
    this.backoffDelayMs,
    this.maxBackoffDelayMs,
    this.backoffJitter,
  });

  Map<String, dynamic> toJson() {
    final m = <String, dynamic>{};
    if (enabled != null) m['enabled'] = enabled;
    if (maxRetries != null) m['maxRetries'] = maxRetries;
    if (waitForReconnect != null) m['waitForReconnect'] = waitForReconnect;
    if (reconnectWaitMs != null) m['reconnectWaitMs'] = reconnectWaitMs;
    if (backoff != null) m['backoff'] = backoff!.jsonValue;
    if (backoffDelayMs != null) m['backoffDelayMs'] = backoffDelayMs;
    if (maxBackoffDelayMs != null) m['maxBackoffDelayMs'] = maxBackoffDelayMs;
    if (backoffJitter != null) m['backoffJitter'] = backoffJitter;
    return m;
  }

  factory TransportRetryConfig.fromJson(Map<String, dynamic> m) =>
      TransportRetryConfig(
        enabled: m['enabled'] as bool?,
        maxRetries: (m['maxRetries'] as num?)?.toInt(),
        waitForReconnect: m['waitForReconnect'] as bool?,
        reconnectWaitMs: (m['reconnectWaitMs'] as num?)?.toInt(),
        backoff: _backoffFromJson(m['backoff']),
        backoffDelayMs: (m['backoffDelayMs'] as num?)?.toInt(),
        maxBackoffDelayMs: (m['maxBackoffDelayMs'] as num?)?.toInt(),
        backoffJitter: (m['backoffJitter'] as num?)?.toDouble(),
      );
}

/// Two-lane retry policy.
///
/// The lanes are fully independent - each has its own `enabled` switch,
/// retry cap, and backoff curve:
///
/// * [transport] - connectivity failures (offline / DNS / timeout) with
///   optional wait-for-online. **On by default.**
/// * [http] - retryable HTTP error statuses (5xx / 408 / 429).
///   **Off by default.**
///
/// Serialised to JSON and forwarded to the C++ core unchanged. Omitted
/// fields keep their native defaults (or, for per-request overrides, the
/// cache-level value - merges are sparse and per-lane).
class RetryConfig {
  final TransportRetryConfig? transport;
  final HttpRetryConfig? http;

  const RetryConfig({this.transport, this.http});

  Map<String, dynamic> toJson() {
    final m = <String, dynamic>{};
    final t = transport?.toJson();
    if (t != null && t.isNotEmpty) m['transport'] = t;
    final h = http?.toJson();
    if (h != null && h.isNotEmpty) m['http'] = h;
    return m;
  }

  /// Inverse of [toJson], for a policy read back off a [CacheEntry].
  ///
  /// The native index has persisted this all along and the C ABI hands it to
  /// every platform as `retry_config_json`; there was no way to decode it, so
  /// `RequestDefaults.retry` was declared and always null.
  factory RetryConfig.fromJson(Map<String, dynamic> m) {
    final t = m['transport'];
    final h = m['http'];
    return RetryConfig(
      transport: t is Map
          ? TransportRetryConfig.fromJson(Map<String, dynamic>.from(t))
          : null,
      http: h is Map
          ? HttpRetryConfig.fromJson(Map<String, dynamic>.from(h))
          : null,
    );
  }
}

/// How long a single download attempt may go without progress before it is
/// abandoned. Either field left `null` inherits: a per-request value falls
/// back to [CacheConfig.timeouts], which falls back to the native defaults
/// (15 s connect, 30 s stall).
///
/// A timed-out attempt is a transport failure, so [RetryConfig.transport]
/// decides whether it is tried again. There is no total-duration limit: a
/// long transfer that keeps receiving bytes is never cut off.
///
/// iOS and macOS have no connect timeout separate from the stall one, so
/// [connectMs] is ignored there and [stallMs] covers both.
class TransportTimeouts {
  /// TCP + TLS handshake, in milliseconds.
  final int? connectMs;

  /// The longest gap between received bytes, in milliseconds.
  final int? stallMs;

  const TransportTimeouts({this.connectMs, this.stallMs});

  Map<String, dynamic> toJson() => {
        if (connectMs != null) 'connectMs': connectMs,
        if (stallMs != null) 'stallMs': stallMs,
      };

  /// This value with any unset field taken from [base].
  TransportTimeouts over(TransportTimeouts? base) => TransportTimeouts(
        connectMs: connectMs ?? base?.connectMs,
        stallMs: stallMs ?? base?.stallMs,
      );
}

/// Per-status-code negative-cache behaviour. See [NegativeCacheConfig].
class StatusNegativeCacheConfig {
  /// Whether this status is remembered at all.
  final bool? remember;

  /// Consecutive terminal failures before suppression starts.
  final int? after;

  /// Base suppression window, in seconds.
  final int? ttlSeconds;

  /// Ceiling on the window as it doubles.
  final int? maxTtlSeconds;

  const StatusNegativeCacheConfig({
    this.remember,
    this.after,
    this.ttlSeconds,
    this.maxTtlSeconds,
  });

  Map<String, dynamic> toJson() {
    final m = <String, dynamic>{};
    if (remember != null) m['remember'] = remember;
    if (after != null) m['after'] = after;
    if (ttlSeconds != null) m['ttlSeconds'] = ttlSeconds;
    if (maxTtlSeconds != null) m['maxTtlSeconds'] = maxTtlSeconds;
    return m;
  }
}

/// Negative caching - remembering that a fetch *failed*, so a permanently
/// broken asset stops being re-requested on every rebuild.
///
/// Distinct from [RetryConfig], and composed with it in series rather than
/// competing: retry decides how hard to try *within* one request (in memory,
/// with timers), while this decides when the asset may be tried *again*
/// (persisted on the entry, compared against the clock at read time). A
/// suppressed request never reaches the retry machinery, because no request is
/// made.
///
/// **Off by default** - [enabled] must be set explicitly. Suppression swallows
/// errors, and in development you want to see them; this is a damage-control
/// feature for production traffic. Everything else has a recommended default,
/// so `NegativeCacheConfig(enabled: true)` is the whole opt-in:
///
/// ```dart
/// CacheConfig(
///   negativeCache: NegativeCacheConfig(enabled: kReleaseMode),
/// )
/// ```
///
/// The recommended policy is deliberately conservative - it remembers failures
/// that are statements about the *asset* (404, 410, and the other deterministic
/// 4xx) on the first failure, gives transient failures (429, 5xx) three chances
/// and a short window, and never remembers 401/403 or transport failures at
/// all. The last of those matters most: a transport failure describes the
/// device's network, not the asset, so remembering one would let a tunnel
/// poison the whole cache.
class NegativeCacheConfig {
  /// Master switch. Default `false`.
  final bool? enabled;

  /// Read existing records, i.e. actually suppress. Default `true`.
  ///
  /// `NegativeCacheConfig(enabled: true, consult: false)` is the rollout mode:
  /// records and logs every failure, suppresses nothing, so you can see what
  /// *would* have been suppressed before letting it.
  final bool? consult;

  /// Write new records. Default `true`.
  final bool? remember;

  /// Consecutive terminal failures before suppressing. Default: per status.
  final int? after;

  /// Base suppression window in seconds. Default: per status.
  final int? ttlSeconds;

  /// Ceiling on any single window as it doubles. Default: per status.
  final int? maxTtlSeconds;

  /// Growth curve between [ttlSeconds] and [maxTtlSeconds].
  /// Default [RetryBackoff.exponential].
  final RetryBackoff? backoff;

  /// Honour `Retry-After` and `Cache-Control` on the *error* response.
  /// Default `true` (unless `ignoreServerHeaders` is set). RFC 9111 already
  /// makes 404 and 410 cacheable, so an origin with an opinion about its own
  /// errors should win over any default here. `no-store` on an error means
  /// "do not remember this".
  final bool? honorServerHeaders;

  /// Remember transport failures (offline, DNS, connection reset) too.
  /// Default `false` - see the note on this class.
  final bool? transport;

  /// Per-status overrides, keyed by status code. Same key space as
  /// [HttpRetryConfig.perStatusCode], different question: that map asks "is
  /// this worth re-attempting now", this one asks "how long is it remembered".
  final Map<int, StatusNegativeCacheConfig>? perStatusCode;

  /// Ceiling on remembered failures per cache, evicted least-recent-first.
  /// Default 2048 (~400 KB of index). Bounds an app that walks thousands of
  /// dead URLs.
  final int? maxEntries;

  /// How long a record outlives its own window before being swept, in seconds.
  /// Default 3600. Non-zero because dropping the record also drops
  /// `consecutive`, which resets the escalation and hands a chronically dead
  /// asset its full request budget back.
  final int? retainAfterExpirySeconds;

  const NegativeCacheConfig({
    this.enabled,
    this.consult,
    this.remember,
    this.after,
    this.ttlSeconds,
    this.maxTtlSeconds,
    this.backoff,
    this.honorServerHeaders,
    this.transport,
    this.perStatusCode,
    this.maxEntries,
    this.retainAfterExpirySeconds,
  });

  Map<String, dynamic> toJson() {
    final m = <String, dynamic>{};
    if (enabled != null) m['enabled'] = enabled;
    if (consult != null) m['consult'] = consult;
    if (remember != null) m['remember'] = remember;
    if (after != null) m['after'] = after;
    if (ttlSeconds != null) m['ttlSeconds'] = ttlSeconds;
    if (maxTtlSeconds != null) m['maxTtlSeconds'] = maxTtlSeconds;
    if (backoff != null) m['backoff'] = backoff!.jsonValue;
    if (honorServerHeaders != null) {
      m['honorServerHeaders'] = honorServerHeaders;
    }
    if (transport != null) m['transport'] = transport;
    if (perStatusCode != null && perStatusCode!.isNotEmpty) {
      m['perStatusCode'] = perStatusCode!.map(
        (code, cfg) => MapEntry(code.toString(), cfg.toJson()),
      );
    }
    if (maxEntries != null) m['maxEntries'] = maxEntries;
    if (retainAfterExpirySeconds != null) {
      m['retainAfterExpirySeconds'] = retainAfterExpirySeconds;
    }
    return m;
  }
}

/// What is known about an asset's failures - the record [MediaCache.getFailure]
/// returns. An annotation on the entry rather than an entry of its own, so an
/// asset can have *both* bytes and a failure: a cached image whose revalidation
/// now 500s keeps serving under `staleIfError` while the origin is still spared.
class FailureRecord {
  /// HTTP status, or `0` for a transport failure.
  final int status;

  /// Stable code from the log vocabulary, e.g. `HTTP_ERROR`, `NETWORK_TIMEOUT`.
  final String errorCode;

  /// Short human-facing discriminant, for logs and devtools.
  final String reason;

  final int firstFailedAt;
  final int lastFailedAt;

  /// Terminal failures in a row. Reset to 0 by any success.
  final int consecutive;

  /// Wall-clock ms until which requests are answered from this record. `0`
  /// means the failure is being *counted* but not yet suppressed - the status
  /// has an `after` threshold that has not been reached.
  final int suppressUntil;

  /// How many requests this record has answered. Diagnostics only.
  final int suppressedHits;

  const FailureRecord({
    required this.status,
    required this.errorCode,
    required this.reason,
    required this.firstFailedAt,
    required this.lastFailedAt,
    required this.consecutive,
    required this.suppressUntil,
    required this.suppressedHits,
  });

  /// True while requests for this key are being answered from the record.
  bool isSuppressedAt(DateTime now) =>
      suppressUntil > now.millisecondsSinceEpoch;

  factory FailureRecord.fromJson(Map<String, dynamic> json) => FailureRecord(
        status: (json['status'] as num?)?.toInt() ?? 0,
        errorCode: json['errorCode'] as String? ?? '',
        reason: json['reason'] as String? ?? '',
        firstFailedAt: (json['firstFailedAt'] as num?)?.toInt() ?? 0,
        lastFailedAt: (json['lastFailedAt'] as num?)?.toInt() ?? 0,
        consecutive: (json['consecutive'] as num?)?.toInt() ?? 0,
        suppressUntil: (json['suppressUntil'] as num?)?.toInt() ?? 0,
        suppressedHits: (json['suppressedHits'] as num?)?.toInt() ?? 0,
      );
}

enum EvictionPolicyType {
  lru('lru'),
  lfu('lfu'),
  decay('decay');

  final String value;
  const EvictionPolicyType(this.value);
}

/// Eviction policy with config parameters (for custom C++ policies).
///
/// [type] is **required** - it must match the factory name registered
/// in C++ via `registerEvictionPolicyFactory()`. Config values may be
/// `int`, `double`, `String`, or `bool`.
///
/// ```dart
/// CacheConfig(
///   evictionPolicy: EvictionPolicyWithConfig('priority', {
///     'threshold': 0.5,
///     'maxAge': 86400000,
///     'mode': 'strict',
///     'verbose': true,
///   }),
/// )
/// ```
class EvictionPolicyWithConfig {
  /// Required. The C++ factory name registered via `registerEvictionPolicyFactory()`.
  final String type;
  /// Config values: int, double, String, or bool.
  final Map<String, Object> config;

  const EvictionPolicyWithConfig(this.type, [this.config = const {}]);
}

/// Reference to a native C++ cache plugin registered via
/// `registerCachePluginFactory()` in your app's native code (iOS:
/// MediaCacheKit, Android: media-cache-android).
///
/// Plugin hook execution (encryption / hashing / signing / compression / …)
/// runs entirely in C++ - **no cache data ever crosses the Flutter method
/// channel** for plugin invocations. Only the [type] name and scalar
/// [config] map cross the channel once during [MediaCache.create].
///
/// Example:
/// ```dart
/// CachePluginConfig('my-encrypt', {'key': 42, 'mode': 'xor'})
/// ```
class CachePluginConfig {
  /// Required. The name registered via `registerCachePluginFactory()` (C++)
  /// or `mc_register_cache_plugin()` (C).
  final String type;
  /// Scalar config values: `int`, `double`, `String`, or `bool`.
  final Map<String, Object> config;

  const CachePluginConfig(this.type, [this.config = const {}]);
}

enum EventType {
  mediaRequested(0),
  downloadStarted(1),
  downloadProgress(2),
  downloadCompleted(3),
  downloadFailed(4),
  downloadCancelled(5),
  cacheHit(6),
  cacheMiss(7),
  cacheStored(8),
  cacheEvicted(9),
  cacheExpired(10),
  cacheInvalidated(11),
  cacheCleared(12),
  cacheSyncOrphaned(13),
  cacheSyncCompleted(14),
  error(15),
  entryRevalidated(16),

  /// 17 - streamed bytes/ranges grew for a key. Emitted by the core, gated on a
  /// listener and coalesced per key by `progressIntervalMs`/`progressMinBytes`
  /// (no polling). Payload: `bytesReceived` = cachedBytes, `totalBytes` = totalSize.
  cacheProgress(17),

  /// 18 - a request was answered from a remembered failure and **no request
  /// was made**. Payload: `reason` = the failure's discriminant, `httpStatus`,
  /// `suppressUntil`.
  fetchSuppressed(18),

  /// 19 - a terminal failure was recorded. `suppressUntil` is 0 while the
  /// failure is still only being counted toward its `after` threshold.
  failureRemembered(19),

  /// 20 - a failure record was dropped, by a success, a revalidation, an
  /// explicit clear, or the retention sweep.
  failureCleared(20);

  final int value;
  const EventType(this.value);
}

class ProactiveSweepConfig {
  final bool enabled;
  final double targetPercent;
  final double intervalHours;

  const ProactiveSweepConfig({
    this.enabled = false,
    this.targetPercent = 50.0,
    this.intervalHours = 24.0,
  });
}

class IdleCacheDecayConfig {
  final bool enabled;
  final double halfLifeDays;
  final int minBudgetBytes;
  final double sweepIntervalHours;

  const IdleCacheDecayConfig({
    this.enabled = false,
    this.halfLifeDays = 7.0,
    this.minBudgetBytes = 0,
    this.sweepIntervalHours = 12.0,
  });
}

/// The directory name a cache takes when the app does not choose one.
///
/// Declared once for the same reason the location mapping is: it used to be
/// written out at every call site, and the copies drifted. The Swift SDK said
/// `MediaCache` while its own React Native and Capacitor bridges said
/// `mediacache`, so one app reached two directories depending on which binding
/// it went through. Dart, Android (`CacheLocation.DEFAULT_NAME`) and Apple
/// (`MCDefaultCacheName`) now spell this same word.
const String defaultCacheName = 'mediacache';

/// Where on the device the cache keeps its bytes.
///
/// |  | Android | iOS |
/// | --- | --- | --- |
/// | [cache] | `cacheDir` | `Library/Caches` |
/// | [files] | `noBackupFilesDir` | `Library/Application Support` |
/// | [documents] | app-specific external Documents | `Documents` |
///
/// The same three names mean the same three things in the React Native and
/// Capacitor bindings, because all three resolve through one implementation per
/// platform in the native SDK.
///
/// Android and iOS only. On desktop the cache runs over FFI with no platform
/// plugin to resolve a name, so [CacheConfig.basePath] is required there.
enum CacheLocation {
  /// The default, and the honest place for a cache: both systems reclaim it
  /// under storage pressure, which is right for content that can be re-fetched.
  ///
  /// Choose another when re-fetching is expensive enough to justify holding
  /// space the system wants back - not merely because losing it is annoying.
  cache('cache'),

  /// Persistent, and survives storage pressure.
  ///
  /// Excluded from backup, so cached media does not spend the user's iCloud or
  /// Drive quota on bytes the app can fetch again. Apple asks for that
  /// explicitly on re-downloadable content; Android's no-backup directory gives
  /// it without the app having to merge backup rules into its manifest.
  files('files'),

  /// Persistent, and visible to the user in the iOS Files app when the app sets
  /// `UIFileSharingEnabled` - usually the reason to choose it.
  ///
  /// Excluded from backup, as [files] is. The one name whose two platforms are
  /// not quite equivalent: on Android it lands on app-specific external
  /// storage, which may be a removable volume.
  documents('documents');

  /// Value carried across the method channel.
  final String wireValue;
  const CacheLocation(this.wireValue);

  /// [cache] for null, empty, or an unrecognised value - the same fallback the
  /// native side applies, so a mismatch degrades identically at both ends.
  static CacheLocation fromWire(String? value) => switch (value) {
        'files' => CacheLocation.files,
        'documents' => CacheLocation.documents,
        _ => CacheLocation.cache,
      };
}

/// The two-valued vocabulary shared by [CacheConfig.videoStorageMode] and
/// [CacheConfig.videoEvictionMode], at both cache and item level.
enum VideoShape {
  /// One growable file; the video is a single eviction candidate.
  whole('whole'),

  /// Fixed-size pieces; each piece is separately reclaimable.
  chunk('chunk');

  /// Value carried across the method channel / FFI (`'whole'` | `'chunk'`).
  final String wireValue;
  const VideoShape(this.wireValue);

  /// `null` for null, empty, or an unrecognised value - "unset", which the
  /// core acts on differently from an explicit [whole].
  static VideoShape? fromWire(String? value) => switch (value) {
        'whole' => VideoShape.whole,
        'chunk' => VideoShape.chunk,
        _ => null,
      };
}

/// Cache-level default streaming behaviour for video sessions, applied when the
/// matching [StreamingSessionOptions] field is left unset. Mirrors the web
/// `MediaCacheConfig.videoPrefetch` and the native `mc_config_t` prefetch fields.
class VideoPrefetchConfig {
  /// Default sequential head-first ([VideoDownloadMode.progressive]) vs
  /// whole-file ([VideoDownloadMode.full]).
  final VideoDownloadMode downloadMode;

  /// One-shot head warm in bytes. `0` = none. Wins over [prefetchSeconds].
  final int prefetchBytes;

  /// One-shot head warm in seconds. `0` = none. Ignored when [prefetchBytes] > 0.
  final int prefetchSeconds;

  /// Sliding window kept buffered AHEAD of the playhead, in SECONDS.
  /// `0` = native default (10s).
  final int fetchAheadSeconds;

  const VideoPrefetchConfig({
    this.downloadMode = VideoDownloadMode.progressive,
    this.prefetchBytes = 0,
    this.prefetchSeconds = 0,
    this.fetchAheadSeconds = 0,
  });
}

class SignedUrlResult {
  final String url;
  final int expiresAt;

  const SignedUrlResult({required this.url, this.expiresAt = 0});
}

typedef SignedUrlResolver = Future<SignedUrlResult> Function(String cacheKey);

class CacheConfig {
  /// Absolute filesystem path for the cache root.
  ///
  /// Optional. When omitted, [location] and [name] decide, which is the
  /// portable way to ask - on Android and iOS the plugin resolves them through
  /// the same platform SDK React Native and Capacitor use, so the three
  /// bindings cannot disagree about what `'files'` means.
  ///
  /// Set it when you want a directory the three names do not cover; it wins
  /// over [location] and [name]. **Required on desktop** (macOS, Linux,
  /// Windows), where the cache runs over FFI with no platform plugin to resolve
  /// a name - use `path_provider` and pass the result.
  ///
  /// This used to default to the string `'mediacache'`, which is a relative
  /// path. The engine rejects those, logged one error, and then wrote to
  /// `mediacache/…` relative to the process working directory - so a config
  /// that omitted it produced a cache that failed every write and looked fine.
  final String? basePath;

  /// Where on the device the cache keeps its bytes, when [basePath] is not set.
  ///
  /// Android and iOS only. Defaults to [CacheLocation.cache].
  final CacheLocation location;

  /// Directory name under the resolved [location]. Defaults to `'mediacache'`.
  ///
  /// Ignored when [basePath] is set, which names the directory outright.
  final String name;
  final int maxSizeBytes;
  /// The strategy a request uses when neither it nor its entry names one.
  final CacheStrategy strategy;
  /// Configured strategy instances, so a bare type (per request, or persisted
  /// on an entry) resolves to the options given here. A duplicate or
  /// unregistered type is skipped with a `config.option_downgraded` warning.
  final List<CacheStrategy> strategies;
  /// TTL in seconds for cached entries.
  ///
  /// * `null` (default) - use server Cache-Control / Expires headers. If no
  ///   headers, content lives until evicted by size/policy.
  /// * `0` - expire immediately (forces revalidation every time).
  /// * `> 0` - explicit TTL in seconds. Server headers are completely ignored.
  final int? ttl;
  /// Cap on concurrent in-flight downloads.
  ///
  /// `0` / `-1` (the default) means "unlimited" - the underlying C++
  /// `DownloadManager` applies an internal safety ceiling (currently 64) so
  /// the worker pool stays bounded on memory-constrained devices. HTTP/2
  /// multiplexes over one connection per host anyway, so the OS HTTP stack
  /// throttles long before this cap is reached. Set a positive integer to
  /// impose a strict app-level cap (e.g. `2` on metered connections).
  final int maxConcurrentDownloads;
  final int cleanupIntervalMs;
  /// Emit-side coalescing for `downloadProgress` events - per-key minimum
  /// interval (ms) between deliveries. Terminal (100%) always flushes. Default
  /// 100. Set `0` to emit every HTTP chunk. Independent of `cacheProgress*`.
  final int downloadProgressIntervalMs;
  /// Emit-side coalescing for `downloadProgress` events - minimum byte advance
  /// between deliveries. Default 0 (disabled). OR-combined with the interval.
  final int downloadProgressMinBytes;
  /// Emit-side coalescing for `cacheProgress` (streamed-write) events - per-key
  /// minimum interval (ms) between deliveries. Default 100.
  final int cacheProgressIntervalMs;
  /// Emit-side coalescing for `cacheProgress` events - minimum byte advance
  /// between deliveries. Default 0 (disabled).
  final int cacheProgressMinBytes;

  /// How much MediaCache reports. Everything at this severity or above reaches
  /// [logger]; the rest costs an int comparison and is never built.
  ///
  /// Replaces the old `debug` flag, which was accepted and then ignored - it
  /// reached neither the native core nor any Dart code, so setting it did
  /// nothing at all.
  final LogLevel logLevel;

  /// Where records go. Null routes them to `dart:developer` (DevTools and
  /// `flutter run` output); supply your own to send MediaCache into whatever
  /// the app already uses.
  ///
  /// Records from the C++ core arrive here too, so one sink covers the whole
  /// stack. Always called on the isolate that owns the cache.
  final MediaCacheLogger? logger;

  /// Whether `trace` records cross from native into [logger].
  ///
  /// Off because trace fires per chunk - thousands per second across
  /// concurrent downloads - and each crossing is a channel or FFI hop onto the
  /// isolate's event loop, which is also the thread building your frames. With
  /// it off, trace still reaches logcat / the device log, which is where
  /// someone debugging chunk-level behaviour is already looking.
  final bool forwardTrace;

  /// Strip query strings and credentials from logged URLs.
  ///
  /// On by default because signed URLs are a first-class feature here, and an
  /// unredacted one in a log aggregator is a working credential in a log
  /// aggregator. Turn it off only for local debugging.
  final bool redactUrls;
  /// Unified retry policy. `null` uses the native defaults (see [RetryConfig]).
  final RetryConfig? retry;
  /// Per-attempt transport timeouts. `null` uses the native defaults (see
  /// [TransportTimeouts]).
  final TransportTimeouts? timeouts;
  /// Negative caching - stop re-requesting an asset that keeps failing.
  /// Off until `NegativeCacheConfig(enabled: true)`; see [NegativeCacheConfig].
  final NegativeCacheConfig? negativeCache;
  /// Built-in: `EvictionPolicyType.lru`, `.lfu`, `.decay`.
  /// Custom C++ factory: pass the registered type name as a string,
  /// or use [EvictionPolicyWithConfig] for parameters:
  ///
  /// ```dart
  /// evictionPolicy: EvictionPolicyWithConfig('priority', {
  ///   'threshold': 0.5,
  ///   'mode': 'strict',
  /// })
  /// ```
  ///
  /// Or, on desktop, an [EvictionPolicy] written in Dart.
  final Object evictionPolicy;
  final int decayHalfLifeMs;
  final double sizeWeight;
  final double ageWeight;
  final ProactiveSweepConfig proactiveSweep;
  final IdleCacheDecayConfig idleCacheDecay;
  /// How a streamed video's bytes are laid out. `null` (default) means "not
  /// specified", which resolves to [VideoShape.whole] - one growable file -
  /// except where asking for chunk eviction promotes it (see
  /// [videoEvictionMode]).
  ///
  /// Ignored for HLS/DASH: adaptive segments are already separate objects at
  /// manifest sizes, so adaptive parents are always chunk-stored.
  final VideoShape? videoStorageMode;

  /// What unit eviction reclaims from a video. `null` (default) resolves to
  /// [VideoShape.whole] - the whole video is one eviction candidate.
  /// [VideoShape.chunk] makes individual chunks candidates, and is what turns
  /// on the per-write chunk bookkeeping, so it costs nothing unless asked for.
  ///
  /// Asking for chunk eviction without naming a storage mode promotes storage
  /// to chunk as well, since whole files have nothing to reclaim piecewise.
  /// Asking for it against an explicit [VideoShape.whole] storage is refused
  /// with a warning and falls back to whole eviction.
  final VideoShape? videoEvictionMode;

  /// The chunk unit in bytes: the segment-file size for chunk storage, and the
  /// granularity at which chunk eviction reclaims. Progressive video only -
  /// adaptive segment sizes come from the manifest.
  final int chunkSizeBytes;

  /// Cache-level default streaming behaviour for video sessions. A per-session
  /// [StreamingSessionOptions] field always wins; these apply when it is unset.
  final VideoPrefetchConfig? videoPrefetch;
  final bool includeQueryString;
  /// On-disk layout for cached entries inside the resolved cache directory.
  ///
  /// - `'mirror'` (default): cacheKey path segments preserved as folders
  ///   (e.g. `<dir>/cdn.example.com/team/img.png`). Matches the JS Node /
  ///   libmediacache C++ engines byte-for-byte.
  /// - `'flat'`: every entry shares one directory; collisions resolved
  ///   with an `-<8-hex(key)>` suffix on the basename.
  /// - `'hashed'`: legacy opaque shape (`<dir>/<fnv1a64-hex>/<basename>`).
  final String layout;
  /// Cache-level default naming strategy (`'original'` | `'uuid'`).
  /// Per-request `naming` always wins. Defaults to `'original'` (URL
  /// basename).
  final String naming;
  /// When `true`, server `Cache-Control` / `Expires` headers are ignored for
  /// every request against this cache; only explicit [ttl] (cache-level)
  /// or per-request [GetOptions.ttl] decides entry lifetime.
  ///
  /// Per-request [GetOptions.ignoreServerHeaders] can still override this on
  /// a per-call basis even when the cache-level default is `false`.
  ///
  /// Default: `false`.
  final bool ignoreServerHeaders;

  /// Whether the app's cookie store is attached to cache requests.
  ///
  /// On. The cache never stores a cookie itself - the platform HTTP stack
  /// does, in the store the rest of the app already shares: `URLSession`'s on
  /// iOS, the WebView store on Android. A session established elsewhere is
  /// therefore presented by cache requests too, and a `Set-Cookie` a cache
  /// request receives is stored for the next one.
  ///
  /// Turn it off for a cache that must never send ambient credentials. A
  /// `Cookie` header passed to a request is honoured either way and takes
  /// precedence over the store.
  final bool cookies;

  /// Whether Dart's own HTTP client joins that store too.
  ///
  /// On. No other SDK needs this: React Native's `fetch` *is* OkHttp and
  /// `URLSession`, and Capacitor bridges the WebView's cookies into both, so a
  /// login anywhere in those apps is already presented on cache requests.
  /// `dart:io`'s `HttpClient` - and therefore `package:http` and dio - keeps
  /// its cookies inside the VM, where the cache's client cannot see them, so
  /// [MediaCache.create] installs a global `HttpOverrides` that carries them
  /// across: Dart requests present what the cache holds for that host, and the
  /// `Set-Cookie` they receive is handed back before the response reaches your
  /// code.
  ///
  /// It is a global, which is the thing to know before leaving it on. Every
  /// `dart:io` request the app makes passes through the bridge, including ones
  /// to hosts the cache never touches, and each costs a platform channel round
  /// trip. Whatever override was already installed is kept and delegated to
  /// rather than replaced, and [MediaCache.dispose] takes the bridge back out.
  ///
  /// Turn it off to do the join yourself: `MediaCacheHttpOverrides.install`
  /// takes a `shouldSync` predicate that scopes it to the origins you name, and
  /// `cache.cookies` performs a single hand-off by hand. Ignored where there is
  /// no shared store to reach - web, desktop, and any cache with
  /// `cookies: false`.
  final bool shareDartCookies;

  /// stale-if-error (RFC 5861): may an EXPIRED cached entry be served as a
  /// last resort when the network attempt fails? Applies to
  /// [CacheStrategy.cacheFirst], [CacheStrategy.networkFirst], and the
  /// too-stale [CacheStrategy.staleWhileRevalidate] branch;
  /// [CacheStrategy.cacheOnly] is exempt (it never attempts the network).
  /// A reachable network always refetches - expired content is never the
  /// first choice.
  ///
  ///   - `null` (default) - unlimited window (serve any expired fallback),
  ///   - `0`              - never serve expired content,
  ///   - `> 0`            - only within N seconds past the entry's expiry.
  final int? staleIfError;

  /// Largest body held in memory, in bytes: a [CacheStrategy.networkOnly] get
  /// over it fails with `BODY_TOO_LARGE` before it is read in full, and it
  /// bounds a network-only video's buffered window.
  /// [GetOptions.maxInMemoryBodyBytes] overrides it per request. `null` = the
  /// core default (100 MB).
  final int? maxInMemoryBodyBytes;
  final SignedUrlResolver? resolveSignedUrl;

  /// Native cache plugins registered in your app's native code - a C++ class
  /// via `registerCachePluginFactory()`, or a C vtable via
  /// `mc_register_cache_plugin()`. Each entry can be:
  ///
  /// * A `String` - factory name with default (empty) config.
  /// * A [CachePluginConfig] - factory name + scalar config map.
  /// * On desktop, a [CachePlugin] written in Dart.
  ///
  /// A named plugin's hook logic runs entirely in native code; no cache data
  /// crosses the Flutter method channel during plugin execution. Only the
  /// factory name and scalar config cross, once, during [MediaCache.create]. A
  /// name nothing is registered under is skipped and logged as
  /// `config.option_downgraded`.
  ///
  /// Ignored on Flutter web (plugins there are wired via the JS plugin
  /// interface from the web runtime instead).
  final List<Object> plugins;

  /// Host-swappable raw-bytes backend selected by type name (design §11).
  /// `'sqlite'` selects the bundled SQLite store; any other name resolves to a
  /// backend your app registered via `registerStorageAdapterFactory()` in its
  /// own native C++. `null` = the default filesystem store.
  /// [storageAdapterConfig] forwards small scalar params to the factory - no
  /// bytes cross the channel; `basePath` is injected natively. Ignored on web.
  final String? storageAdapterType;
  final Map<String, Object>? storageAdapterConfig;

  /// Host-swappable metadata-index backend selected by type name (design §11).
  /// `'sqlite'` selects the bundled SQLite index; `null` = the default
  /// filesystem index. [indexAdapterConfig] forwards scalar params to a custom
  /// factory. Ignored on web.
  final String? indexAdapterType;
  final Map<String, Object>? indexAdapterConfig;

  /// Desktop only: a [StorageAdapter] written in Dart, used instead of
  /// [storageAdapterType]. Android and iOS reject it.
  final StorageAdapter? storageAdapter;

  /// Desktop only: an [IndexAdapter] written in Dart, used instead of
  /// [indexAdapterType]. Android and iOS reject it.
  final IndexAdapter? indexAdapter;

  /// Desktop only: the [HttpTransport] the cache fetches with, instead of the
  /// platform client. Android and iOS reject it.
  final HttpTransport? http;

  /// Index write cadence (index-persistence design §5). Mirrors the web/C++
  /// `indexPersistence` group. `null` = coalesced write-back defaults.
  final IndexPersistenceConfig? indexPersistence;

  /// Cross-realm index coherence (index-persistence design §5). Mirrors the
  /// web/C++ `indexCoherence` group. `null` = off (memory-only reads).
  final IndexCoherenceConfig? indexCoherence;

  /// Opt-in storage-pressure eviction (storage-pressure design). `null` = off.
  /// Native-only; ignored on web.
  final StoragePressureConfig? storagePressure;

  /// Reconciling the index against the disk. Defaults reconcile once per
  /// launch and delete nothing; see [SyncConfig].
  final SyncConfig sync;

  // ── Web-only configuration ──────────────────────────────────────────

  /// Storage backend for Flutter web. Ignored on native platforms.
  /// Defaults to [WebStorageType.cacheApi].
  final WebStorageType webStorageType;

  /// Cache API bucket name (used when [webStorageType] is [WebStorageType.cacheApi]).
  /// Must match the `cacheName` in the Service Worker handler config.
  /// Defaults to [defaultCacheName], the Service Worker handler's default too.
  final String webCacheName;

  /// URL of a media-cache Service Worker script to register on Flutter web.
  /// When set, the SW is registered during [MediaCache.create] and intercepts
  /// fetch requests to serve cached responses directly from the Cache API or
  /// OPFS. Set to `null` (default) to skip SW registration.
  final String? webServiceWorkerUrl;

  const CacheConfig({
    this.basePath,
    this.location = CacheLocation.cache,
    this.name = defaultCacheName,
    this.maxSizeBytes = 500 * 1024 * 1024,
    this.strategy = CacheStrategy.cacheFirst,
    this.strategies = const [],
    this.ttl,
    this.maxConcurrentDownloads = 0,
    this.cleanupIntervalMs = 3600000,
    this.downloadProgressIntervalMs = 100,
    this.downloadProgressMinBytes = 0,
    this.cacheProgressIntervalMs = 100,
    this.cacheProgressMinBytes = 0,
    this.logLevel = LogLevel.warn,
    this.logger,
    this.forwardTrace = false,
    this.redactUrls = true,
    this.retry,
    this.timeouts,
    this.negativeCache,
    this.evictionPolicy = 'decay',
    this.decayHalfLifeMs = 604800000,
    this.sizeWeight = 0.0,
    this.ageWeight = 0.0,
    this.proactiveSweep = const ProactiveSweepConfig(),
    this.idleCacheDecay = const IdleCacheDecayConfig(),
    this.videoStorageMode,
    this.videoEvictionMode,
    this.chunkSizeBytes = 4 * 1024 * 1024,
    this.videoPrefetch,
    this.includeQueryString = true,
    this.layout = 'mirror',
    this.naming = 'original',
    this.ignoreServerHeaders = false,
    this.cookies = true,
    this.shareDartCookies = true,
    this.staleIfError,
    this.maxInMemoryBodyBytes,
    this.resolveSignedUrl,
    this.plugins = const [],
    this.storageAdapterType,
    this.storageAdapterConfig,
    this.indexAdapterType,
    this.indexAdapterConfig,
    this.storageAdapter,
    this.indexAdapter,
    this.http,
    this.indexPersistence,
    this.indexCoherence,
    this.storagePressure,
    this.sync = const SyncConfig(),
    this.webStorageType = WebStorageType.cacheApi,
    this.webCacheName = defaultCacheName,
    this.webServiceWorkerUrl,
  });
}

/// Index write cadence - when in-memory index mutations reach the backing
/// store (index-persistence design §5). `mode: 'auto'` (default) resolves to
/// coalesced write-back; `'through'` writes every mutation's record
/// immediately (O(1) per key on every native backend).
class IndexPersistenceConfig {
  /// `'auto'` (default, resolves to coalesced) | `'coalesced'` | `'through'`.
  final String mode;

  /// Coalesce window in ms before a write-back fires. Default 100.
  final int debounceMs;

  /// Cap so a steady write stream still flushes at least this often. Default 1000.
  final int maxDelayMs;

  /// Flush after this many pending changes regardless of the timer. Default 256.
  final int maxBatch;

  const IndexPersistenceConfig({
    this.mode = 'auto',
    this.debounceMs = 100,
    this.maxDelayMs = 1000,
    this.maxBatch = 256,
  });

  Map<String, Object> toJson() => {
        'mode': mode,
        'debounceMs': debounceMs,
        'maxDelayMs': maxDelayMs,
        'maxBatch': maxBatch,
      };
}

/// Cross-realm index coherence - for sharing one backing index across
/// processes (index-persistence design §5). [shared] marks this holder as a
/// secondary realm: implies [readThrough] and turns local periodic sweeps OFF
/// (the designated eviction owner uses `readThrough: true` WITHOUT [shared]).
/// [staleMs] gates re-read frequency (0 = every read).
class IndexCoherenceConfig {
  final bool shared;
  final bool readThrough;
  final int staleMs;

  const IndexCoherenceConfig({
    this.shared = false,
    this.readThrough = false,
    this.staleMs = 0,
  });

  Map<String, Object> toJson() => {
        'shared': shared,
        'readThrough': readThrough,
        'staleMs': staleMs,
      };
}

/// Reconciling the index against what is actually on disk.
///
/// The cache does this once shortly after it opens, because an index that
/// over-reports its size makes eviction budget against bytes that are not
/// there, and that is something it can fix by itself. The pass runs off the
/// critical path - `MediaCache.create` does not wait for it - and by default it
/// only *repairs* accounting. Deleting is opt-in, see [removeOrphanedFiles].
class SyncConfig {
  /// Reconcile shortly after the cache opens.
  final bool onStartup;

  /// Also reconcile on a timer. One pass per launch is usually truthful
  /// enough, and a repeating timer is a background-work decision an app should
  /// make knowingly.
  final bool periodic;

  /// How often [periodic] runs. Default one hour.
  final int intervalMs;

  /// Let the automatic passes delete: files on disk that no index entry
  /// claims, and rows whose bytes are gone. Deliberately separate from
  /// [onStartup] - repairing records is safe and repeatable, deleting is
  /// neither.
  ///
  /// Two cases decide it. A version rollback: an older build cannot read newer
  /// index records, skips them, and every file they named then looks unowned.
  /// And concurrency: a row written just before its bytes land reads exactly
  /// like a row whose bytes are gone, so an automatic pass that pruned would
  /// race the app's own writes.
  ///
  /// Left off, the automatic passes only repair accounting. A manual
  /// `sync(removeOrphans: true)` does the lot, at a moment the app chose.
  final bool removeOrphanedFiles;

  const SyncConfig({
    this.onStartup = true,
    this.periodic = false,
    this.intervalMs = 3600000,
    this.removeOrphanedFiles = false,
  });

  Map<String, Object> toJson() => {
        'onStartup': onStartup,
        'periodic': periodic,
        'intervalMs': intervalMs,
        'removeOrphanedFiles': removeOrphanedFiles,
      };
}

/// Opt-in storage-pressure eviction (storage-pressure design). When the
/// device runs low on free space, the cache evicts its least important
/// entries via the configured eviction policy - instead of the OS deleting
/// files blindly. Disabled unless [enabled] is `true`. Native-only (no web
/// analogue). Coverage when enabled: the native background poll, the OS
/// low-storage broadcast on Android, and manual pushes via
/// `MediaCache.checkStoragePressure()`.
class StoragePressureConfig {
  final bool enabled;

  /// React when device free space drops below this. Default 1 GiB.
  final int thresholdBytes;

  /// Evict until the device has at least this much free. Default 2 GiB.
  final int targetFreeBytes;

  /// Never shrink the cache below this. Default 10 MiB.
  final int minBudgetBytes;

  /// Per-round eviction cap: `'gentle'` (25% of the cache), `'moderate'`
  /// (50%, default), `'aggressive'` (everything above [minBudgetBytes]).
  final String aggressiveness;

  /// At most one eviction round per this many ms. Default 60000.
  final int cooldownMs;

  const StoragePressureConfig({
    this.enabled = false,
    this.thresholdBytes = 1024 * 1024 * 1024,
    this.targetFreeBytes = 2 * 1024 * 1024 * 1024,
    this.minBudgetBytes = 10 * 1024 * 1024,
    this.aggressiveness = 'moderate',
    this.cooldownMs = 60000,
  });

  Map<String, Object> toJson() => {
        'enabled': enabled,
        'thresholdBytes': thresholdBytes,
        'targetFreeBytes': targetFreeBytes,
        'minBudgetBytes': minBudgetBytes,
        'aggressiveness': aggressiveness,
        'cooldownMs': cooldownMs,
      };
}

/// Persistable subset of [GetOptions] / [PutOptions] surfaced on a
/// [CacheEntry] last-write-wins by every successful `put()` and `get()`.
/// Replayed by the native 3-tier resolver on later refetches. Mirrors the
/// `RequestDefaults` shape on every other binding (web TS, RN, Swift,
/// Kotlin, Capacitor). All fields are nullable - `null` means "unset, fall
/// through to cache config at resolve time".
class RequestDefaults {
  final CacheStrategy? strategy;
  final DownloadPriority? priority;
  final bool? ignoreServerHeaders;
  final bool? includeQueryString;
  final String? credentials;
  final String? naming;
  /// Content version stamp (web `version`); `null` = unset.
  final String? version;
  final Map<String, String>? headers;
  final RetryConfig? retry;

  /// True iff the entry stores a non-empty refetch URL - `false` means the
  /// entry was inserted via key-only `put(null, ...)` and is evicted on
  /// TTL expiry rather than refetched.
  final bool refetchable;

  const RequestDefaults({
    this.strategy,
    this.priority,
    this.ignoreServerHeaders,
    this.includeQueryString,
    this.credentials,
    this.naming,
    this.version,
    this.headers,
    this.retry,
    this.refetchable = false,
  });

  static DownloadPriority? _priorityFromString(String? s) {
    if (s == null) return null;
    switch (s) {
      case 'high':
        return DownloadPriority.high;
      case 'normal':
        return DownloadPriority.normal;
      case 'low':
        return DownloadPriority.low;
      case 'background':
        return DownloadPriority.background;
      default:
        return null;
    }
  }

  /// Build a `RequestDefaults` from the JSON map shape emitted by the
  /// native MethodChannel layer (Android / iOS plugins).
  factory RequestDefaults.fromMap(Map<String, dynamic>? m) {
    if (m == null) return const RequestDefaults();
    Map<String, String>? headers;
    final rawHeaders = m['headers'];
    if (rawHeaders is Map) {
      headers = <String, String>{};
      rawHeaders.forEach((k, v) {
        if (k is String && v is String) headers![k] = v;
      });
    }
    return RequestDefaults(
      strategy: switch (m['strategy']) {
        final String type when type.isNotEmpty => CacheStrategy.fromType(type),
        _ => null,
      },
      priority: _priorityFromString(m['priority'] as String?),
      ignoreServerHeaders: m['ignoreServerHeaders'] as bool?,
      includeQueryString: m['includeQueryString'] as bool?,
      credentials: m['credentials'] as String?,
      naming: m['naming'] as String?,
      version: m['version'] as String?,
      headers: headers,
      retry: m['retry'] is Map
          ? RetryConfig.fromJson(Map<String, dynamic>.from(m['retry'] as Map))
          : null,
      refetchable: m['refetchable'] as bool? ?? false,
    );
  }
}

/// Caller-facing options for [MediaCache.put]. Wraps [GetOptions] plus the
/// extra persistable fields (`credentials`, `naming`, `filename`, `version`)
/// that only make sense at insertion time.
class PutOptions {
  final CacheStrategy strategy;
  final int? ttl;
  final String? cacheKey;
  final bool ignoreServerHeaders;
  final List<String> tags;
  final Map<String, String> headers;
  final bool? includeQueryString;
  final RetryConfig? retry;
  final bool pinned;
  final DownloadPriority priority;
  final String? credentials;
  final String? naming;
  final String? filename;
  final String? version;

  const PutOptions({
    this.strategy = CacheStrategy.cacheFirst,
    this.ttl,
    this.cacheKey,
    this.ignoreServerHeaders = false,
    this.tags = const [],
    this.headers = const {},
    this.includeQueryString,
    this.retry,
    this.pinned = false,
    this.priority = DownloadPriority.normal,
    this.credentials,
    this.naming,
    this.filename,
    this.version,
  });
}

class GetOptions {
  /// `null` (default) = unset: the strategy stored on the entry, else
  /// [CacheConfig.strategy]. Any non-null value - `cacheFirst`
  /// included - overrides both.
  final CacheStrategy? strategy;
  /// TTL in seconds for this request.
  ///
  /// * `null` (default) - fall through to [CacheConfig.ttl], then
  ///   server headers. If nothing is set, content lives until evicted.
  /// * `0` - expire immediately (forces revalidation every time).
  /// * `> 0` - explicit TTL in seconds. Server headers are completely ignored.
  final int? ttl;
  final String? cacheKey;
  final bool ignoreServerHeaders;
  final List<String> tags;
  final Map<String, String> headers;
  final bool? includeQueryString;
  final SignedUrlResolver? resolveSignedUrl;
  /// Per-request retry override. Shallow-merged into the cache-level
  /// [CacheConfig.retry] by the native core.
  final RetryConfig? retry;
  /// Per-request transport timeouts; unset fields inherit
  /// [CacheConfig.timeouts].
  final TransportTimeouts? timeouts;
  /// Per-request negative cache override, sparse-merged over the cache policy.
  /// `NegativeCacheConfig(consult: false)` is the escape hatch behind a
  /// user-facing "try again": it bypasses an active suppression window for this
  /// one request without erasing the history that justified it.
  final NegativeCacheConfig? negativeCache;
  /// Per-request cap on a body held in memory, in bytes. `null` inherits
  /// [CacheConfig.maxInMemoryBodyBytes].
  final int? maxInMemoryBodyBytes;
  /// When `true`, the entry is pinned on fetch - it survives eviction until
  /// explicitly unpinned via [MediaCache.unpin]. Mirrors `pinned` on every
  /// other binding's `GetOptions` (web, RN, Capacitor, Swift, Kotlin) and
  /// the C-API's `mc_get_options_t.pinned`. Added in Bucket B5 (April 2026)
  /// to close the field-set parity gap.
  final bool pinned;
  /// Download priority for this request. Mirrors the cross-platform
  /// [DownloadPriority] enum surfaced on every other binding's `GetOptions`
  /// (web `CacheRequestOptions.priority`, RN `BackendGetOptions.priority`,
  /// Capacitor `GetOptions.priority`, Swift `GetOptions.priority`, Kotlin
  /// `GetOptions.priority`). The C++ engine schedules concurrent downloads
  /// using this value - high-priority requests preempt the queue ahead of
  /// normal/low/background ones. Default: [DownloadPriority.normal].
  /// Added in Bucket B5 (April 2026) to close the field-set parity gap.
  final DownloadPriority priority;

  /// Optional **byte range** for a slice `get()` (half-open `[fromBytes, toBytes)`).
  /// `null` (default) = whole-resource get. When set, the fetch is routed into
  /// the same cache entry's composite path natively: the slice is served from
  /// cached bytes, missing sub-ranges are gap-filled over a ranged HTTP request
  /// and persisted under the same key (no bytes cross the bridge - read them
  /// back with [MediaCache.readBlocking]). Mirrors the cross-platform top-level
  /// `range` option (web `RangeRequest`, RN `ByteRange`, Kotlin/Swift `range`).
  final ByteRange? range;

  /// Optional **seconds window** for a slice `get()` of a progressive
  /// (single-file) MP4 (half-open `[fromSeconds, toSeconds)`), mirroring the
  /// cross-platform `range: { fromSeconds, toSeconds }`. Honoured only when [range]
  /// (bytes) is `null`: native probes the head, parses the moov and converts the
  /// window to bytes proportionally before running the byte path. Unresolvable
  /// (non-MP4 / no reachable moov / cache-only miss) → soft miss (`null`). For
  /// HLS/DASH seconds, warm via [MediaCache.warmVideoSection] instead.
  final SecondsRange? rangeSeconds;

  /// Change-detection **re-render stamp** written onto the entry (web
  /// `version`); `null` = unset. Not a version store and not part of the cache
  /// key - the C++ core persists it via `applyRequestDefaultsToEntry` on every
  /// resolve (hit or download), and the read side derives a stamp (ETag →
  /// version → size) so reactive consumers re-render when the bytes change.
  /// Full native parity with put(): accepted on both `get()` and `put()`. Use
  /// a distinct [cacheKey] for genuinely different variants.
  final String? version;

  const GetOptions({
    this.strategy,
    this.ttl,
    this.cacheKey,
    this.ignoreServerHeaders = false,
    this.tags = const [],
    this.headers = const {},
    this.includeQueryString,
    this.resolveSignedUrl,
    this.retry,
    this.timeouts,
    this.negativeCache,
    this.maxInMemoryBodyBytes,
    this.pinned = false,
    this.priority = DownloadPriority.normal,
    this.range,
    this.rangeSeconds,
    this.version,
  });
}

/// [opts] for a `get` whose URL a resolver already minted: every field kept,
/// [cacheKey] pinned so the signed URL never becomes the key, and the resolver
/// left out. Not exported.
GetOptions resolvedGetOptions(GetOptions opts, String cacheKey) => GetOptions(
      strategy: opts.strategy,
      ttl: opts.ttl,
      cacheKey: cacheKey,
      ignoreServerHeaders: opts.ignoreServerHeaders,
      tags: opts.tags,
      headers: opts.headers,
      includeQueryString: opts.includeQueryString,
      retry: opts.retry,
      timeouts: opts.timeouts,
      negativeCache: opts.negativeCache,
      maxInMemoryBodyBytes: opts.maxInMemoryBodyBytes,
      pinned: opts.pinned,
      priority: opts.priority,
      range: opts.range,
      rangeSeconds: opts.rangeSeconds,
      version: opts.version,
    );

/// One entry in a batch [MediaCache.prefetch] - a URL plus its own per-URL
/// [GetOptions]. The only prefetch form that can carry a per-URL
/// [GetOptions.cacheKey] (a batch's shared options can't set one - every URL
/// would collide). Per-item options are merged over the batch's `shared`
/// options (item wins per field; `tags` are unioned).
class PrefetchItem {
  final String url;
  final GetOptions? options;
  const PrefetchItem(this.url, {this.options});
}

/// Options for the streaming verbs ([MediaCache.createStreamingSession],
/// [MediaCache.stream], [MediaCache.prefetchStream]). Extends [GetOptions]
/// with the streaming-only knobs that don't make sense on `get()`/`put()`,
/// mirroring the web `StreamOptions` bundle.
class StreamingSessionOptions extends GetOptions {
  /// Progressive (range-on-demand) vs. full (download the whole file)
  /// streaming. Default [VideoDownloadMode.progressive].
  final VideoDownloadMode downloadMode;

  /// Per-session one-shot head warm in BYTES, mirroring web `cache.stream()`'s
  /// `prefetchBytes`. `0` = no per-session prefetch → fall back to the
  /// cache-level video prefetch defaults. Explicit bytes win over seconds.
  final int prefetchBytes;

  /// Per-session one-shot head warm in SECONDS, mirroring web
  /// `cache.stream()`'s `prefetchSeconds`. Resolved natively (probe + moov) on
  /// a cold cache. `0` = unset.
  final int prefetchSeconds;

  /// Per-session sliding fetch-ahead window buffered AHEAD of the playhead, in
  /// SECONDS. Distinct from the one-shot head warm ([prefetchBytes] /
  /// [prefetchSeconds]): this keeps a rolling window of video buffered ahead of
  /// the current playback position. `0` = unset → native default (10s).
  /// Passed across the wire as seconds; the C++ core converts to ms internally.
  final int fetchAheadSeconds;

  /// Per-session overrides of the cache-level video shape. `null` inherits.
  /// See [CacheConfig.videoStorageMode] / [CacheConfig.videoEvictionMode] for
  /// how the two reconcile.
  final VideoShape? videoStorageMode;
  final VideoShape? videoEvictionMode;

  /// Per-session chunk unit in bytes. `0` = inherit the cache-level value.
  final int chunkSizeBytes;

  /// Rendition / bitrate selection for adaptive (HLS/DASH) sources - caps player
  /// ABR (ExoPlayer `setMaxVideoBitrate` / AVPlayer `preferredPeakBitRate`).
  /// `null`/`'highest'`/`'auto'` = uncapped; `'lowest'`; or a bits/sec cap
  /// (`'2500000'`/`'2500k'`/`'2.5M'`). No-op for a progressive source. Mirrors
  /// the web `StreamOptions.bitrate`.
  final String? bitrate;

  const StreamingSessionOptions({
    super.strategy,
    super.ttl,
    super.cacheKey,
    super.ignoreServerHeaders = false,
    super.tags = const [],
    super.headers = const {},
    super.includeQueryString,
    super.resolveSignedUrl,
    super.retry,
    super.timeouts,
    super.maxInMemoryBodyBytes,
    super.pinned = false,
    super.priority = DownloadPriority.normal,
    super.version,
    this.downloadMode = VideoDownloadMode.progressive,
    this.prefetchBytes = 0,
    this.prefetchSeconds = 0,
    this.fetchAheadSeconds = 0,
    this.videoStorageMode,
    this.videoEvictionMode,
    this.chunkSizeBytes = 0,
    this.bitrate,
  });
}

class CachedMedia {
  /// Local file path (or web blob/object URL) for the cached entry.
  ///
  /// Renamed from `uri` → `src` (April 2026) to match the canonical field
  /// name used by [HandleState], [CachedMediaState], and the React Native /
  /// Capacitor / web `useCachedMedia` hooks. Pass it straight to
  /// `Image.file(File(result.src!))` or
  /// `VideoPlayerController.file(File(result.src!))`.
  ///
  /// Empty (`''`) when the bytes are not in a file: a `network-only` result
  /// keeps them in memory, since nothing may be written, and a cache whose
  /// storage adapter keeps no files (SQLite, an encrypting store) has no path
  /// to give. Read them with `data()` / `text()` / `json()` -
  /// `Image.memory(await media.data())`. Reading an empty `src` logs a
  /// `storage.src_unavailable` warning, once per cache.
  String get src {
    if (_src.isEmpty && (_body != null || _readStored != null)) {
      _onEmptySrcRead?.call();
    }
    return _src;
  }

  final String _src;
  final bool fromCache;

  /// True when the get failed and a plugin's `handlerDidError` answered it
  /// with another stored entry - a placeholder, an offline page. [cacheKey]
  /// is that entry's; the failure is logged as `plugin.fallback_served`.
  final bool fromFallback;
  final int sizeBytes;
  final String cacheKey;
  final String? error;
  final Uint8List? _body;
  final Future<Uint8List?> Function()? _readStored;
  final void Function()? _onEmptySrcRead;

  const CachedMedia({
    required String src,
    required this.fromCache,
    this.fromFallback = false,
    required this.sizeBytes,
    required this.cacheKey,
    this.error,
    Uint8List? body,
    Future<Uint8List?> Function()? readStored,
    void Function()? onEmptySrcRead,
  })  : _src = src,
        _body = body,
        _readStored = readStored,
        _onEmptySrcRead = onEmptySrcRead;
}

/// [CachedMedia.src] without the empty-`src` warning, for SDK code that only
/// passes it along. Not exported.
String rawSrcOf(CachedMedia media) => media._src;

/// The in-memory bytes of a result that was never stored, or `null`. Not
/// exported.
Uint8List? inMemoryBodyOf(CachedMedia media) => media._body;

/// Reads a stored body that has no file through the cache - `null` bytes once
/// it is gone - or is `null` itself for every other result. Not exported.
Future<Uint8List?> Function()? storedBodyReaderOf(CachedMedia media) =>
    media._readStored;

class CacheStats {
  final int totalSizeBytes;
  final int maxSizeBytes;
  final int entryCount;
  final double usagePercent;
  final int activeDownloads;
  final int queuedDownloads;

  const CacheStats({
    required this.totalSizeBytes,
    required this.maxSizeBytes,
    required this.entryCount,
    required this.usagePercent,
    required this.activeDownloads,
    required this.queuedDownloads,
  });
}

/// Metadata describing a cached entry on disk.
///
/// Mirrors the cross-platform `CacheEntry` interface used by the web
/// `media-cache` core (TypeScript) and the React Native / Capacitor /
/// Swift / Kotlin bindings. Surfaces from `listChunks`, `listAll`,
/// `getEntry`, and the SWR revalidation events.
class CacheEntry {
  final String cacheKey;
  final String url;
  final int totalSize;
  final int cachedBytes;
  final bool complete;
  final int createdAt;
  final int lastAccessedAt;
  final int expiresAt;
  final bool pinned;
  final int chunkIndex;
  final int chunkCount;
  final int cachedChunkCount;

  /// What unit this entry evicts by, once resolved. `null` for non-video entries.
  final VideoShape? videoEvictionMode;
  final String? filename;

  /// Tags on this entry, as set by `put()` / `get()` and matched by
  /// `invalidateByTag()`. Empty when untagged.
  ///
  /// A property of the entry rather than a request default: an item carries
  /// tags regardless of what request shape created it. The native index and
  /// the C ABI (`tags_json`) have both carried this all along; only this class
  /// left it out.
  final List<String> tags;

  /// Persisted request defaults populated by `put()` / `get()` and replayed
  /// on later refetches via the 3-tier resolver. Mirrors the cross-platform
  /// `RequestDefaults` shape. Defaults to an empty bucket so existing code
  /// that constructs `CacheEntry` by hand keeps compiling.
  final RequestDefaults requestDefaults;

  const CacheEntry({
    required this.cacheKey,
    required this.url,
    required this.totalSize,
    required this.cachedBytes,
    required this.complete,
    required this.createdAt,
    required this.lastAccessedAt,
    required this.expiresAt,
    this.pinned = false,
    this.chunkIndex = -1,
    this.chunkCount = 0,
    this.cachedChunkCount = 0,
    this.videoEvictionMode,
    this.filename,
    this.tags = const [],
    this.requestDefaults = const RequestDefaults(),
  });
}

class CacheMetrics {
  final int totalRequests;
  final int cacheHits;
  final int cacheMisses;
  final double hitRate;
  final int totalBytesDownloaded;
  final int totalBytesServedFromCache;
  final int bandwidthSaved;
  final double bandwidthSavedPercent;
  final double avgCacheLatencyMs;
  final double avgNetworkLatencyMs;
  final int totalErrors;

  /// Retry attempts spent across every download - a running total, so it
  /// counts attempts and not the requests that needed them.
  final int totalRetries;
  final int failedDownloads;
  final int activeDownloads;

  /// Downloads admitted but not yet started: queue depth now, not a total.
  /// Also on [CacheStats], which is where this was only ever readable before.
  final int queuedDownloads;
  final int completedDownloads;

  /// Requests the negative cache answered from a remembered failure - the
  /// origin round-trips it saved. 0 while negative caching is disabled.
  final int suppressedRequests;

  /// Failure records currently held. A gauge, not a running total.
  final int activeFailures;

  const CacheMetrics({
    required this.totalRequests,
    required this.cacheHits,
    required this.cacheMisses,
    required this.hitRate,
    required this.totalBytesDownloaded,
    required this.totalBytesServedFromCache,
    required this.bandwidthSaved,
    required this.bandwidthSavedPercent,
    required this.avgCacheLatencyMs,
    required this.avgNetworkLatencyMs,
    required this.totalErrors,
    required this.failedDownloads,
    required this.activeDownloads,
    required this.completedDownloads,
    // Defaulted rather than required, like the two negative-cache counters
    // below: both native paths have always sent them - this type was simply
    // dropping them on the way through - so adding them need not break
    // anyone constructing a `CacheMetrics` of their own.
    this.totalRetries = 0,
    this.queuedDownloads = 0,
    this.suppressedRequests = 0,
    this.activeFailures = 0,
  });
}

class SyncResult {
  final int orphanedEntries;
  final int orphanedFiles;
  final int removedFiles;

  /// Rows whose byte accounting disagreed with the disk and was corrected -
  /// the quiet majority of a healthy pass's work.
  final int repairedEntries;

  const SyncResult({
    required this.orphanedEntries,
    required this.orphanedFiles,
    required this.removedFiles,
    this.repairedEntries = 0,
  });
}

/// How [MediaCache.invalidate] and its batch forms treat an entry.
enum InvalidationMode {
  /// Delete the bytes and the entry.
  hard(0),

  /// Keep the bytes and mark the entry expired: a stale-while-revalidate read
  /// serves it once more while it refreshes, and stale-if-error can still fall
  /// back to it.
  soft(1);

  final int value;
  const InvalidationMode(this.value);
}

/// What [MediaCache.revalidate] did.
enum RevalidateStatus {
  /// The origin sent a new body; it replaced the cached one.
  updated('updated'),

  /// 304: the cached bytes stand and their freshness was renewed.
  notModified('not-modified'),

  /// See [RevalidateResult.error] and [RevalidateResult.errorCode].
  failed('failed'),

  /// A partial, video or composite entry; nothing was fetched.
  unsupported('unsupported');

  final String wireName;
  const RevalidateStatus(this.wireName);

  static RevalidateStatus fromWireName(String? name) => RevalidateStatus.values
      .firstWhere((s) => s.wireName == name, orElse: () => RevalidateStatus.failed);

  /// From the C API's `MC_REVALIDATE_*`, which follow declaration order.
  static RevalidateStatus fromNative(int status) =>
      status >= 0 && status < RevalidateStatus.values.length
          ? RevalidateStatus.values[status]
          : RevalidateStatus.failed;
}

class RevalidateResult {
  final RevalidateStatus status;
  final String cacheKey;

  /// The entry as it now stands, for [RevalidateStatus.updated] and
  /// [RevalidateStatus.notModified].
  final CacheEntry? entry;

  /// Why it failed, for [RevalidateStatus.failed].
  final String? error;

  /// `ENTRY_NOT_FOUND`, `NO_SOURCE_URL`, `REQUEST_SUPPRESSED`, ... for
  /// [RevalidateStatus.failed].
  final String? errorCode;

  /// `partial`, `video`, `composite` or `member`, for
  /// [RevalidateStatus.unsupported].
  final String? reason;

  const RevalidateResult({
    required this.status,
    required this.cacheKey,
    this.entry,
    this.error,
    this.errorCode,
    this.reason,
  });

  bool get settled =>
      status == RevalidateStatus.updated || status == RevalidateStatus.notModified;
}

class CacheEvent {
  final EventType type;
  final String cacheKey;
  final int sizeBytes;
  final double percent;

  /// Bytes received so far for the in-flight download. Populated on
  /// `downloadProgress`; zero on every other event type. Mirrors the
  /// field on the canonical JS / Swift / Kotlin / RN `CacheEvent`.
  /// Carried so [Handle.on] and its throttler can byte-delta
  /// gate without a second round-trip.
  final int bytesReceived;

  /// Total bytes expected for the download (from `Content-Length`).
  /// Zero when the server didn't advertise a size - handle consumers
  /// should treat zero as "unknown total". Same parity rationale as
  /// [bytesReceived].
  final int totalBytes;

  /// Merged cached byte ranges, carried on `cacheProgress` events so
  /// consumers (e.g. [MediaCache.cacheProgressStream]) can drive a buffer
  /// bar without a second `getBufferedRanges` round-trip. `null` when the
  /// event type doesn't carry ranges or on the desktop FFI push path (which
  /// still pulls ranges lazily). Mirrors the web `cacheProgress` payload.
  final List<ByteRange>? ranges;

  /// Short discriminant for the event. Carried on the negative-cache events -
  /// the failure's reason on 18/19, why the record was dropped on 20.
  final String? reason;

  /// HTTP status behind a negative-cache event; `0` for a transport failure
  /// and on every other event type.
  final int httpStatus;

  /// Terminal failures in a row, on `failureRemembered` / `fetchSuppressed`.
  final int consecutiveFailures;

  /// Wall-clock ms until which requests for this key are answered from the
  /// record. `0` on a `failureRemembered` that is still only counting toward
  /// its `after` threshold, and on every other event type.
  final int suppressUntil;

  const CacheEvent({
    required this.type,
    required this.cacheKey,
    required this.sizeBytes,
    required this.percent,
    this.bytesReceived = 0,
    this.totalBytes = 0,
    this.ranges,
    this.reason,
    this.httpStatus = 0,
    this.consecutiveFailures = 0,
    this.suppressUntil = 0,
  });
}

/// State emitted by [MediaCache.watch] - a reactive snapshot of a cached
/// media entry suitable for direct consumption from a `StreamBuilder`.
///
/// `src` is the local file path on disk; pass it to `Image.file(File(state.src!))`
/// or `VideoPlayerController.file(File(state.src!))`. The path itself is
/// stable across SWR revalidation (the cache reuses the same filename) - what
/// changes is [version], which flips on every meaningful entry mutation
/// (download complete, SWR 200 swap, SWR 304 TTL refresh, eviction, etc.).
///
/// Use [version] as a `ValueKey` to force-rebuild image/video widgets when
/// the underlying bytes change:
///
/// ```dart
/// StreamBuilder<CachedMediaState>(
///   stream: cache.watch('https://cdn/photo.jpg'),
///   builder: (ctx, snap) {
///     final s = snap.data;
///     if (s == null || s.loading) return const CircularProgressIndicator();
///     if (s.error != null) return Text('Error: ${s.error}');
///     return Image.file(
///       File(s.src!),
///       key: ValueKey(s.version),  // ← force reload on revalidation
///     );
///   },
/// )
/// ```
///
/// Renamed from `path` → `src` in April 2026 to match the canonical field
/// name used by [CachedMedia], [HandleState], and the cross-platform
/// `useCachedMedia` hooks (React Native, Capacitor, Vue, Solid, Svelte,
/// Angular).
class CachedMediaState {
  /// Local file path. `null` while loading or after an unrecoverable error.
  ///
  /// Renamed from `path` → `src` (April 2026) for cross-platform parity.
  final String? src;

  /// Version stamp derived from the cache entry's mutable state
  /// (`cachedBytes:lastAccessedAt` today; will gain etag once the Flutter
  /// `CachedMedia` exposes it). Use as a `ValueKey` to force widget rebuild.
  ///
  /// `null` until the first resolution completes.
  final String? version;

  /// True while a fetch / revalidation is in flight. Goes false on first
  /// emission and stays false unless an explicit refresh is requested.
  final bool loading;

  /// Lifecycle status - see [HandleStatus] for values.
  ///
  /// Mirrors the `status` field exposed by the cross-platform
  /// `useCachedMedia` hooks (web React/Vue/Solid/Svelte/Angular,
  /// Capacitor, React Native). Listen to it instead of [loading] when
  /// you need to distinguish a first-time download from an SWR
  /// revalidation, or when you want a transient "fresh bytes just landed"
  /// signal ([HandleStatus.revalidated]) for, e.g., a flash highlight.
  ///
  /// Defaults to [HandleStatus.idle] when no URL is bound and to
  /// [HandleStatus.downloading] during the initial fetch.
  final HandleStatus status;

  /// Error message from the most recent failed resolution, or `null`.
  final String? error;

  /// Resolved cache entry - same shape as [CachedMedia] elsewhere in this
  /// SDK (with `data()` / `text()` / `json()` body-reader methods on the
  /// [CachedMediaBody] extension). `null` while loading, after an error,
  /// or when no URL is bound.
  ///
  /// Added April 2026 to mirror the React / Vue / Solid / Svelte / Preact
  /// / Angular hooks and the React Native / Capacitor `entry` field.
  /// Read [CachedMedia.sizeBytes] / [CachedMedia.fromCache] from this entry
  /// rather than maintaining duplicate top-level fields.
  final CachedMedia? entry;

  const CachedMediaState({
    this.src,
    this.version,
    required this.loading,
    this.status = HandleStatus.idle,
    this.error,
    this.entry,
  });

  /// Total size in bytes of the cached entry, or `0` when no entry is
  /// resolved yet. Convenience getter that reads `entry!.sizeBytes`.
  int get sizeBytes => entry?.sizeBytes ?? 0;
}

class ByteRange {
  final int fromBytes;
  final int toBytes;

  const ByteRange({required this.fromBytes, required this.toBytes});

  int get length => toBytes - fromBytes;
}

/// Half-open **seconds** window `[fromSeconds, toSeconds)` for a slice `get()` of a
/// progressive (single-file) MP4. Mirrors the cross-platform
/// `range: { fromSeconds, toSeconds }`.
class SecondsRange {
  final double fromSeconds;
  final double toSeconds;

  const SecondsRange({required this.fromSeconds, required this.toSeconds});

  double get duration => toSeconds - fromSeconds;
}

// ── Composite / VideoMemberStore ────────────────────────────────────────

/// One member's listing entry - presence derived from the parent's byte
/// coverage. Mirrors the web `composite().members().list()` shape and the
/// native `mc_member_t`.
class CompositeMemberInfo {
  final String id;
  final int offset;
  final int length;

  /// `true` when the parent's byte coverage fully spans this member's slot.
  final bool present;

  const CompositeMemberInfo({
    required this.id,
    required this.offset,
    required this.length,
    required this.present,
  });
}

/// Member class - drives per-class TTL. Mirrors C++ `mediacache::MemberKind`
/// and the Kotlin/Swift `MemberKind`.
enum MemberKind {
  manifest(0),
  segment(1),
  key(2);

  final int value;
  const MemberKind(this.value);
}

/// Configuration for a per-video [VideoMemberStore]. Any TTL left `null`
/// inherits the cache default. A per-store signed-URL resolver is not yet
/// surfaced on Flutter - a store inherits the cache-level resolver
/// ([CacheConfig.resolveSignedUrl]); per-store resolvers are a documented
/// follow-up. Mirrors the cross-platform `VideoMemberStoreConfig`.
class VideoMemberStoreConfig {
  final CacheStrategy strategy;
  final int? manifestTtl;
  final int? segmentTtl;
  final int? keyTtl;
  final Map<String, String> headers;
  final bool includeQueryString;

  /// Explicit composite parent identity (the "cache key"). `null` → derive the
  /// parent key from the first manifest/segment URL (legacy). Non-null → group
  /// distinct manifest/segment URLs under one video entry while the URLs are
  /// still used for fetches + member ids. Mirrors `GetOptions.cacheKey`.
  final String? cacheKey;

  /// Adaptive members are always chunk-stored - the manifest has already split
  /// them into separate objects - so only the eviction unit is a choice here.
  /// `null` inherits the cache-level [CacheConfig.videoEvictionMode].
  final VideoShape? videoEvictionMode;

  /// `0` inherits the cache-level [CacheConfig.chunkSizeBytes].
  final int chunkSizeBytes;

  /// `"hls"` | `"dash"` | `null` (informational).
  final String? format;

  // ── Parent-entry request defaults (mirror CacheRequestOptions) ───────
  // Applied to the single parent cache entry the first time a member lands, so
  // the video obeys the same TTL / tag / pin / priority / retry / credentials
  // rules as `get`. Same 3-tier inheritance (per-call > entry > cache config).
  /// Parent-entry TTL (s); `null` = inherit the cache default.
  final int? ttl;

  /// Tags stamped on the parent entry.
  final List<String> tags;

  /// Pin the parent entry - survives eviction sweeps (offline downloads).
  final bool pinned;

  /// Download priority for the parent entry; `null` = inherit.
  final DownloadPriority? priority;

  /// Credentials mode (`"include"` | `"omit"` | `"same-origin"`); `null` = inherit.
  final String? credentials;

  /// Content version stamp on the parent entry (web `version`); `null` = unset.
  final String? version;

  /// Ignore server cache-control headers; `null` = inherit.
  final bool? ignoreServerHeaders;

  /// Per-video retry override; `null` = inherit the cache policy.
  final RetryConfig? retry;

  /// Member-fetch transport timeouts; unset fields inherit
  /// [CacheConfig.timeouts].
  final TransportTimeouts? timeouts;

  const VideoMemberStoreConfig({
    this.strategy = CacheStrategy.cacheFirst,
    this.manifestTtl,
    this.segmentTtl,
    this.keyTtl,
    this.headers = const {},
    this.includeQueryString = true,
    this.cacheKey,
    this.videoEvictionMode,
    this.chunkSizeBytes = 0,
    this.format,
    this.ttl,
    this.tags = const [],
    this.pinned = false,
    this.priority,
    this.credentials,
    this.version,
    this.ignoreServerHeaders,
    this.retry,
    this.timeouts,
  });
}

/// Library-originated failure surfaced from the C++ core by [MediaCache.get]
/// - a failed download with nothing servable cached, or a
/// [CacheStrategy.cacheOnly] miss. Mirrors the JS core's `MediaCacheError`
/// rejection contract ("response or throw"): the message carries the real
/// transport / HTTP cause instead of collapsing every failure into a null.
///
/// [code] is `CACHE_ONLY_MISS` for cache-only misses (parity with the JS
/// `CacheOnlyMissError`), `GET_FAILED` otherwise.
class MediaCacheException implements Exception {
  final String message;
  final String code;

  /// [code] comes from the core when it has one to give; without it the code is
  /// inferred from the message, which is all the native result used to carry.
  MediaCacheException(this.message, [String? code])
      : code = code ??
            (message.startsWith('cache-only')
                ? 'CACHE_ONLY_MISS'
                : 'GET_FAILED');

  /// The negative cache answered from a remembered failure and **no request
  /// was made** - distinct from a request that was made and failed.
  /// [MediaCache.getFailure] has the detail, including when the asset will
  /// next be probed.
  bool get isSuppressed => code == 'REQUEST_SUPPRESSED';

  @override
  String toString() => 'MediaCacheException($code): $message';
}

/// Thrown by [VideoMemberStore.fetchThrough] on a cache-only miss / network
/// error. Mirrors the Kotlin `VideoMemberException`.
class VideoMemberException implements Exception {
  final String message;
  VideoMemberException(this.message);
  @override
  String toString() => 'VideoMemberException: $message';
}

/// Outcome of [MediaCache.warmVideoSection]: per-class member tallies.
class WarmSectionResult {
  /// Segments / keys / init members successfully materialised.
  final int membersWarmed;

  /// Members that failed to fetch (best-effort warm - not fatal).
  final int membersFailed;

  const WarmSectionResult(this.membersWarmed, this.membersFailed);
}

/// Options for the canonical [MediaCache.warmVideoSection] (url-first) - the
/// explicit `[fromSeconds, toSeconds)` adaptive (HLS/DASH) warm on the cache, with the
/// member store implicit (created/used/closed internally). Bundles the window +
/// rendition knobs with the full [GetOptions] request set; omit the window to
/// warm the whole video. To reuse a member store across sections/renditions,
/// call [VideoMemberStore.warmSection] directly. Mirrors the JS core + SDKs.
class WarmVideoSectionOptions {
  /// `fromSeconds` of the window (snaps outward to a segment boundary). Omit ⇒ 0.
  final double? fromSeconds;

  /// `toSeconds` of the window (snaps outward). Omit ⇒ end of video.
  final double? toSeconds;

  /// Rendition selection: `'highest'` (default) / `'lowest'` / `'2500000'`.
  final String bitrate;

  /// Force the adaptive container; `null` sniffs `.m3u8` → HLS / `.mpd` → DASH.
  final String? format;

  /// The full request option set (ttl/tags/headers/priority/strategy/cacheKey/…).
  final GetOptions request;

  const WarmVideoSectionOptions({
    this.fromSeconds,
    this.toSeconds,
    this.bitrate = 'highest',
    this.format,
    this.request = const GetOptions(),
  });
}

/// Internal: the native wire pair a public `bitrate` string resolves to, for
/// [VideoMemberStore.warmSection]. Mirrors the web `parseBitrate` and the native
/// `BitrateOption.parse`: `preference` (0 highest / 1 lowest / 2 bitrate-cap) +
/// `maxBitrate` (bits/sec, `-1` when N/A).
class BitrateWire {
  /// 0 = highest, 1 = lowest, 2 = bitrate cap (the C-API wire value).
  final int preference;

  /// Bits/sec ceiling; `-1` unless [preference] is `2`.
  final int maxBitrate;

  const BitrateWire(this.preference, this.maxBitrate);

  /// Parse a public `bitrate` string. Accepts unset / `''` / `'highest'` /
  /// `'auto'` (→ highest), `'lowest'`, plain bits/sec digits, or a numeric string
  /// with a `k`/`M`/`G` suffix. Lenient - unparseable input resolves to highest.
  factory BitrateWire.parse(String? bitrate) {
    if (bitrate == null) return const BitrateWire(0, -1);
    final s = bitrate.trim().toLowerCase();
    if (s.isEmpty || s == 'highest' || s == 'auto') {
      return const BitrateWire(0, -1);
    }
    if (s == 'lowest') return const BitrateWire(1, -1);
    final m = RegExp(r'^(\d+(?:\.\d+)?)\s*([kmg])?$').firstMatch(s);
    if (m != null) {
      var n = double.parse(m.group(1)!);
      switch (m.group(2)) {
        case 'k':
          n *= 1000;
          break;
        case 'm':
          n *= 1000000;
          break;
        case 'g':
          n *= 1000000000;
          break;
      }
      if (n.isFinite && n > 0) return BitrateWire(2, n.floor());
    }
    return const BitrateWire(0, -1);
  }
}

/// Cache-progress snapshot delivered by [MediaCache.cacheProgressStream] - the
/// cached byte [ranges] plus totals, mirroring the web `cacheProgress` event so
/// a buffer bar can be driven identically across platforms.
class CacheProgress {
  final String cacheKey;
  final int cachedBytes;
  final int totalSize;

  /// 0–100.
  final double percent;
  final List<ByteRange> ranges;

  const CacheProgress({
    required this.cacheKey,
    required this.cachedBytes,
    required this.totalSize,
    required this.percent,
    required this.ranges,
  });
}


// ── Handle & live state ─────────────────────────────────────────

/// Lifecycle status reported by [HandleState] and [CachedMediaState].
///
/// Values mirror the cross-platform enum used by the web `useCachedMedia`
/// hooks and the Capacitor / React Native bindings:
///
/// * [idle] - no URL bound, no resolution in flight.
/// * [downloading] - initial fetch in progress (cache miss or first read).
/// * [cached] - entry resolved, bytes available on disk.
/// * [revalidating] - SWR background revalidation in flight; previous bytes
///   remain available for read.
/// * [revalidated] - SWR revalidation produced fresh bytes (HTTP 200 swap).
///   Reverts to [cached] on the next resolution or after a 304 TTL refresh.
/// * [error] - most recent resolution failed; previous bytes (if any) still
///   served from disk, so [error] is informational.
enum HandleStatus {
  idle,
  downloading,
  cached,
  revalidating,
  revalidated,
  error,

  /// Cancelled by an explicit `handle.cancel()` call. Distinct from
  /// [error] so consumers can branch on user-driven aborts vs. network
  /// failures. Mirrors the `cancelled` / `failed` split on Swift, Kotlin,
  /// JS, and React Native.
  cancelled,
}

HandleStatus parseHandleStatus(String s) {
  switch (s) {
    case 'cached':
      return HandleStatus.cached;
    case 'downloading':
      return HandleStatus.downloading;
    case 'revalidating':
      return HandleStatus.revalidating;
    case 'revalidated':
      return HandleStatus.revalidated;
    case 'error':
      return HandleStatus.error;
    default:
      return HandleStatus.idle;
  }
}

/// Byte counts are deliberately absent, matching the JS core and the Swift
/// SDK. `downloadProgress` is subscriber-gated in the C++ core, so carrying
/// `bytesReceived` here meant every handle subscribed to the event stream just
/// to keep the field warm - work the caller never asked for. Ask for progress
/// explicitly with [Handle.on], which throttles per subscription.
class HandleState {
  /// Local file path (or web blob/object URL) - what you'd hand to
  /// `Image.file` / `VideoPlayerController.file`. Matches [CachedMedia.src]
  /// and the cross-platform `useCachedMedia` hooks.
  final String? src;
  final HandleStatus status;
  final bool loading;
  final String? error;

  /// Resolved cache entry. `null` while loading or after an error. Matches
  /// the `entry` field on the cross-platform `useCachedMedia` surfaces
  /// (web React/Vue/Solid/Svelte/Angular, React Native, Capacitor).
  final CachedMedia? entry;

  /// Monotonic counter incremented on every observable transition.
  /// Lets `onChange` consumers (e.g. a `StatefulWidget`) skip stale
  /// snapshots without comparing field-by-field. Mirrors the
  /// `version` field on the JS / Swift / Kotlin / RN handle states.
  final int version;

  const HandleState({
    this.src,
    this.status = HandleStatus.idle,
    this.loading = false,
    this.error,
    this.entry,
    this.version = 0,
  });

  HandleState copyWith({
    String? src,
    HandleStatus? status,
    bool? loading,
    String? error,
    CachedMedia? entry,
    int? version,
  }) {
    return HandleState(
      src: src ?? this.src,
      status: status ?? this.status,
      loading: loading ?? this.loading,
      error: error ?? this.error,
      entry: entry ?? this.entry,
      version: version ?? this.version,
    );
  }
}

/// Throttling rules for [Handle.on]. ORed gates - any single
/// rule advancing is enough to deliver. Terminal events
/// (`downloadCompleted` / `downloadFailed` / `downloadCancelled`)
/// bypass throttling so consumers never miss the final signal.
///
/// Mirrors `SubscribeOptions` on Swift / Kotlin / RN and
/// `HandleSubscribeOptions` in the canonical JS package - same field
/// names, same defaults, same semantics. Cross-platform tests compare
/// directly without translation.
class SubscribeOptions {
  /// Minimum milliseconds between deliveries. `0` = unthrottled.
  final int everyMs;

  /// Minimum percent advance between deliveries. `0` = unthrottled.
  final double deltaPercent;

  /// Minimum byte advance between deliveries. `0` = unthrottled.
  final int deltaBytes;

  /// Deliver the first event for free (default `true`).
  final bool leading;

  /// Always deliver the final terminal event (default `true`).
  final bool trailing;

  const SubscribeOptions({
    this.everyMs = 0,
    this.deltaPercent = 0,
    this.deltaBytes = 0,
    this.leading = true,
    this.trailing = true,
  });
}

