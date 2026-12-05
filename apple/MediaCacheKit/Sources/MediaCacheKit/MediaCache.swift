import Foundation
// Re-export the CMediaCache module so Swift consumers that `import
// MediaCacheKit` can also reach C symbols (mc_*) and ObjC types
// (MCNativeCache) without a separate `import CMediaCache`. Required for
// media-cache-capacitor's MediaCachePlugin.swift to see
// mc_has_eviction_policy_factory when consuming prebuilt xcframeworks.
@_exported import CMediaCache
#if canImport(BackgroundTasks)
import BackgroundTasks
#endif
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Enums

public enum DownloadPriority: Int32, Sendable {
    case high = 0
    case normal = 1
    case low = 2
    case background = 3
}

public enum RetryBackoff: String, Sendable, Codable {
    case fixed
    case exponential
    case linear
}

// MARK: - Retry Configuration

/// Per–status-code override within an ``HttpRetryConfig``.
public struct StatusCodeRetryConfig: Sendable, Codable, Equatable {
    /// When `false`, the engine gives up on this status code immediately.
    public var retry: Bool?
    /// Base backoff in milliseconds for this status. Overrides the lane backoff.
    public var backoffMs: Int64?
    /// Max retries for this status. Overrides ``HttpRetryConfig/maxRetries``.
    public var maxRetries: Int?

    public init(retry: Bool? = nil, backoffMs: Int64? = nil, maxRetries: Int? = nil) {
        self.retry = retry
        self.backoffMs = backoffMs
        self.maxRetries = maxRetries
    }
}

/// HTTP-lane retry policy - retries for requests that **completed** but came
/// back with a retryable HTTP error status (5xx / 408 / 429 by default,
/// per-code overrides via ``perStatusCode``).
///
/// **Disabled by default** - the engine never blindly retries HTTP error codes
/// unless you opt in with `enabled: true`.
public struct HttpRetryConfig: Sendable, Codable, Equatable {
    /// Lane switch. Default `false`.
    public var enabled: Bool?
    /// Max retries once the lane is enabled. Default `3`.
    public var maxRetries: Int?
    public var backoff: RetryBackoff?
    /// Base backoff in milliseconds. Default `1000`.
    public var backoffDelayMs: Int64?
    /// Upper bound on any single backoff delay, in ms. Default `60000`.
    public var maxBackoffDelayMs: Int64?
    /// ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%). Default `0.2`.
    public var backoffJitter: Double?
    /// Per-status overrides (only consulted when the lane is enabled).
    public var perStatusCode: [Int: StatusCodeRetryConfig]?

    public init(
        enabled: Bool? = nil,
        maxRetries: Int? = nil,
        backoff: RetryBackoff? = nil,
        backoffDelayMs: Int64? = nil,
        maxBackoffDelayMs: Int64? = nil,
        backoffJitter: Double? = nil,
        perStatusCode: [Int: StatusCodeRetryConfig]? = nil
    ) {
        self.enabled = enabled
        self.maxRetries = maxRetries
        self.backoff = backoff
        self.backoffDelayMs = backoffDelayMs
        self.maxBackoffDelayMs = maxBackoffDelayMs
        self.backoffJitter = backoffJitter
        self.perStatusCode = perStatusCode
    }
}

/// Transport-lane retry policy - retries for requests that **never completed**
/// (offline, DNS, TCP reset, timeout).
///
/// **Enabled by default** with `waitForReconnect: true`, so a download
/// automatically resumes when connectivity returns, while `maxRetries: 3`
/// keeps a persistently failing transport (CORS refused, dead host) from
/// spinning forever.
public struct TransportRetryConfig: Sendable, Codable, Equatable {
    /// Lane switch. Default `true`.
    public var enabled: Bool?
    /// Total cap on transport-lane retries. `-1` = unbounded; `0` = none. Default `3`.
    public var maxRetries: Int?
    /// When `true` (default) and a connectivity observer is wired, transport
    /// failures wait for an `online` event between retries (bounded by
    /// ``reconnectWaitMs``). When `false`, retries just sleep the backoff curve.
    public var waitForReconnect: Bool?
    /// Max wait for one reconnect cycle, in ms. `-1` = unbounded. Default `-1`.
    public var reconnectWaitMs: Int64?
    public var backoff: RetryBackoff?
    /// Base backoff in milliseconds. Default `1000`.
    public var backoffDelayMs: Int64?
    /// Upper bound on any single backoff delay, in ms. Default `60000`.
    public var maxBackoffDelayMs: Int64?
    /// ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%). Default `0.2`.
    public var backoffJitter: Double?

    public init(
        enabled: Bool? = nil,
        maxRetries: Int? = nil,
        waitForReconnect: Bool? = nil,
        reconnectWaitMs: Int64? = nil,
        backoff: RetryBackoff? = nil,
        backoffDelayMs: Int64? = nil,
        maxBackoffDelayMs: Int64? = nil,
        backoffJitter: Double? = nil
    ) {
        self.enabled = enabled
        self.maxRetries = maxRetries
        self.waitForReconnect = waitForReconnect
        self.reconnectWaitMs = reconnectWaitMs
        self.backoff = backoff
        self.backoffDelayMs = backoffDelayMs
        self.maxBackoffDelayMs = maxBackoffDelayMs
        self.backoffJitter = backoffJitter
    }
}

/// Transport timeouts in milliseconds. There is no total-duration limit: a large
/// download on a slow link is healthy as long as bytes keep arriving. A timeout
/// is a retryable network error, so ``RetryConfig`` governs what happens next.
///
/// Any field left `nil` inherits - per request from ``CacheConfig/timeouts``,
/// and from there the native defaults (15 s connect, 30 s stall). URLSession has
/// no separate connect timeout, so on Apple platforms `stallMs` bounds the
/// handshake too and `connectMs` is not applied.
public struct TransportTimeouts: Sendable, Equatable {
    /// TCP + TLS handshake.
    public var connectMs: Int64?
    /// No bytes received for this long aborts the attempt.
    public var stallMs: Int64?

    public init(connectMs: Int64? = nil, stallMs: Int64? = nil) {
        self.connectMs = connectMs
        self.stallMs = stallMs
    }

    /// Reads a bridged `{connectMs, stallMs}` dictionary. A missing or
    /// non-positive field stays `nil`; `nil` when neither is set.
    public init?(dictionary raw: Any?) {
        guard let dict = raw as? [String: Any] else { return nil }
        func ms(_ key: String) -> Int64? {
            guard let v = (dict[key] as? NSNumber)?.int64Value, v > 0 else { return nil }
            return v
        }
        let connect = ms("connectMs"), stall = ms("stallMs")
        if connect == nil && stall == nil { return nil }
        self.init(connectMs: connect, stallMs: stall)
    }
}

/// Two-lane retry policy, used both at the cache level and per-request.
///
/// The lanes are fully independent - each has its own `enabled` switch,
/// retry cap, and backoff curve:
/// - ``transport`` - connectivity failures (offline / DNS / timeout) with
///   optional wait-for-online. **On by default.**
/// - ``http`` - retryable HTTP error statuses (5xx / 408 / 429).
///   **Off by default.**
///
/// Item-level overrides are sparse-merged per lane on top of the cache-level
/// policy: any field you leave `nil` inherits from the cache default.
public struct RetryConfig: Sendable, Codable, Equatable {
    public var transport: TransportRetryConfig?
    public var http: HttpRetryConfig?

    public init(transport: TransportRetryConfig? = nil, http: HttpRetryConfig? = nil) {
        self.transport = transport
        self.http = http
    }

    /// Serialises the retry config to the JSON shape expected by the C core.
    /// Keys with `nil` values are omitted so the C side can sparse-merge them
    /// on top of the cache-level defaults.
    internal func toJsonString() -> String? {
        var obj: [String: Any] = [:]

        if let transport {
            var lane: [String: Any] = [:]
            if let v = transport.enabled { lane["enabled"] = v }
            if let v = transport.maxRetries { lane["maxRetries"] = v }
            if let v = transport.waitForReconnect { lane["waitForReconnect"] = v }
            if let v = transport.reconnectWaitMs { lane["reconnectWaitMs"] = v }
            if let v = transport.backoff { lane["backoff"] = v.rawValue }
            if let v = transport.backoffDelayMs { lane["backoffDelayMs"] = v }
            if let v = transport.maxBackoffDelayMs { lane["maxBackoffDelayMs"] = v }
            if let v = transport.backoffJitter { lane["backoffJitter"] = v }
            if !lane.isEmpty { obj["transport"] = lane }
        }

        if let http {
            var lane: [String: Any] = [:]
            if let v = http.enabled { lane["enabled"] = v }
            if let v = http.maxRetries { lane["maxRetries"] = v }
            if let v = http.backoff { lane["backoff"] = v.rawValue }
            if let v = http.backoffDelayMs { lane["backoffDelayMs"] = v }
            if let v = http.maxBackoffDelayMs { lane["maxBackoffDelayMs"] = v }
            if let v = http.backoffJitter { lane["backoffJitter"] = v }
            if let perStatus = http.perStatusCode, !perStatus.isEmpty {
                var dict: [String: [String: Any]] = [:]
                for (code, cfg) in perStatus {
                    var entry: [String: Any] = [:]
                    if let r = cfg.retry { entry["retry"] = r }
                    if let b = cfg.backoffMs { entry["backoffMs"] = b }
                    if let m = cfg.maxRetries { entry["maxRetries"] = m }
                    dict[String(code)] = entry
                }
                lane["perStatusCode"] = dict
            }
            if !lane.isEmpty { obj["http"] = lane }
        }

        guard !obj.isEmpty else { return nil }
        guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return nil }
        return String(data: data, encoding: .utf8)
    }
}

/// Per–status-code negative-cache behaviour. See ``NegativeCacheConfig``.
public struct StatusNegativeCacheConfig: Sendable, Codable, Equatable {
    /// Whether this status is remembered at all.
    public var remember: Bool?
    /// Consecutive terminal failures before suppression starts.
    public var after: Int?
    /// Base suppression window, in seconds.
    public var ttlSeconds: Int64?
    /// Ceiling on the window as it doubles.
    public var maxTtlSeconds: Int64?

    public init(
        remember: Bool? = nil,
        after: Int? = nil,
        ttlSeconds: Int64? = nil,
        maxTtlSeconds: Int64? = nil
    ) {
        self.remember = remember
        self.after = after
        self.ttlSeconds = ttlSeconds
        self.maxTtlSeconds = maxTtlSeconds
    }
}

/// Negative caching - remembering that a fetch *failed*, so a permanently
/// broken asset stops being re-requested on every view update.
///
/// Distinct from ``RetryConfig``, and composed with it in series rather than
/// competing: retry decides how hard to try *within* one request (in memory,
/// with timers), while this decides when the asset may be tried *again*
/// (persisted on the entry, compared against the clock at read time). A
/// suppressed request never reaches the retry machinery, because no request is
/// made.
///
/// **Off by default** - ``enabled`` must be set explicitly. Suppression
/// swallows errors, and in development you want to see them; this is a
/// damage-control feature for production traffic. Everything else has a
/// recommended default, so `NegativeCacheConfig(enabled: true)` is the whole
/// opt-in.
///
/// The recommended policy is deliberately conservative - it remembers failures
/// that are statements about the *asset* (404, 410, and the other deterministic
/// 4xx) on the first failure, gives transient failures (429, 5xx) three chances
/// and a short window, and never remembers 401/403 or transport failures at
/// all. The last of those matters most: a transport failure describes the
/// device's network, not the asset, so remembering one would let a tunnel
/// poison the whole cache.
public struct NegativeCacheConfig: Sendable, Codable, Equatable {
    /// Master switch. Default `false`.
    public var enabled: Bool?
    /// Read existing records, i.e. actually suppress. Default `true`.
    ///
    /// `NegativeCacheConfig(enabled: true, consult: false)` is the rollout
    /// mode: records and logs every failure, suppresses nothing, so you can see
    /// what *would* have been suppressed before letting it.
    public var consult: Bool?
    /// Write new records. Default `true`.
    public var remember: Bool?
    /// Consecutive terminal failures before suppressing. Default: per status.
    public var after: Int?
    /// Base suppression window in seconds. Default: per status.
    public var ttlSeconds: Int64?
    /// Ceiling on any single window as it doubles. Default: per status.
    public var maxTtlSeconds: Int64?
    /// Growth curve between ``ttlSeconds`` and ``maxTtlSeconds``.
    /// Default `.exponential`.
    public var backoff: RetryBackoff?
    /// Honour `Retry-After` and `Cache-Control` on the *error* response.
    /// Default `true` (unless `ignoreServerHeaders` is set). RFC 9111 already
    /// makes 404 and 410 cacheable, so an origin with an opinion about its own
    /// errors should win over any default here. `no-store` on an error means
    /// "do not remember this".
    public var honorServerHeaders: Bool?
    /// Remember transport failures (offline, DNS, connection reset) too.
    /// Default `false` - see the note on this type.
    public var transport: Bool?
    /// Per-status overrides. Same key space as
    /// ``HttpRetryConfig/perStatusCode``, different question: that map asks "is
    /// this worth re-attempting now", this one asks "how long is it remembered".
    public var perStatusCode: [Int: StatusNegativeCacheConfig]?
    /// Ceiling on remembered failures per cache, evicted least-recent-first.
    /// Default 2048 (~400 KB of index).
    public var maxEntries: Int?
    /// How long a record outlives its own window before being swept, in
    /// seconds. Default 3600. Non-zero because dropping the record also drops
    /// `consecutive`, which resets the escalation and hands a chronically dead
    /// asset its full request budget back.
    public var retainAfterExpirySeconds: Int64?

    public init(
        enabled: Bool? = nil,
        consult: Bool? = nil,
        remember: Bool? = nil,
        after: Int? = nil,
        ttlSeconds: Int64? = nil,
        maxTtlSeconds: Int64? = nil,
        backoff: RetryBackoff? = nil,
        honorServerHeaders: Bool? = nil,
        transport: Bool? = nil,
        perStatusCode: [Int: StatusNegativeCacheConfig]? = nil,
        maxEntries: Int? = nil,
        retainAfterExpirySeconds: Int64? = nil
    ) {
        self.enabled = enabled
        self.consult = consult
        self.remember = remember
        self.after = after
        self.ttlSeconds = ttlSeconds
        self.maxTtlSeconds = maxTtlSeconds
        self.backoff = backoff
        self.honorServerHeaders = honorServerHeaders
        self.transport = transport
        self.perStatusCode = perStatusCode
        self.maxEntries = maxEntries
        self.retainAfterExpirySeconds = retainAfterExpirySeconds
    }

    /// Serialises to the JSON shape the C core parses. Keys with `nil` values
    /// are omitted so the C side can sparse-merge over the cache policy.
    internal func toJsonString() -> String? {
        var obj: [String: Any] = [:]
        if let v = enabled { obj["enabled"] = v }
        if let v = consult { obj["consult"] = v }
        if let v = remember { obj["remember"] = v }
        if let v = after { obj["after"] = v }
        if let v = ttlSeconds { obj["ttlSeconds"] = v }
        if let v = maxTtlSeconds { obj["maxTtlSeconds"] = v }
        if let v = backoff { obj["backoff"] = v.rawValue }
        if let v = honorServerHeaders { obj["honorServerHeaders"] = v }
        if let v = transport { obj["transport"] = v }
        if let perStatus = perStatusCode, !perStatus.isEmpty {
            var dict: [String: [String: Any]] = [:]
            for (code, cfg) in perStatus {
                var entry: [String: Any] = [:]
                if let v = cfg.remember { entry["remember"] = v }
                if let v = cfg.after { entry["after"] = v }
                if let v = cfg.ttlSeconds { entry["ttlSeconds"] = v }
                if let v = cfg.maxTtlSeconds { entry["maxTtlSeconds"] = v }
                dict[String(code)] = entry
            }
            obj["perStatusCode"] = dict
        }
        if let v = maxEntries { obj["maxEntries"] = v }
        if let v = retainAfterExpirySeconds { obj["retainAfterExpirySeconds"] = v }

        guard !obj.isEmpty else { return nil }
        guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return nil }
        return String(data: data, encoding: .utf8)
    }
}

/// What is known about an asset's failures - the record ``MediaCache/getFailure(_:)``
/// returns. An annotation on the entry rather than an entry of its own, so an
/// asset can have *both* bytes and a failure: a cached image whose revalidation
/// now 500s keeps serving under `staleIfError` while the origin is still spared.
public struct FailureRecord: Sendable, Codable, Equatable {
    /// HTTP status, or `0` for a transport failure.
    public var status: Int
    /// Stable code from the log vocabulary, e.g. `HTTP_ERROR`.
    public var errorCode: String
    /// Short human-facing discriminant, for logs and devtools.
    public var reason: String
    public var firstFailedAt: Int64
    public var lastFailedAt: Int64
    /// Terminal failures in a row. Reset to 0 by any success.
    public var consecutive: Int
    /// Wall-clock ms until which requests are answered from this record. `0`
    /// means the failure is being *counted* but not yet suppressed - the status
    /// has an `after` threshold that has not been reached.
    public var suppressUntil: Int64
    /// How many requests this record has answered. Diagnostics only.
    public var suppressedHits: Int64

    /// True while requests for this key are being answered from the record.
    public func isSuppressed(at now: Date = Date()) -> Bool {
        suppressUntil > Int64(now.timeIntervalSince1970 * 1000)
    }
}

public enum EventType: Int32, Sendable {
    case mediaRequested = 0
    case downloadStarted = 1
    case downloadProgress = 2
    case downloadCompleted = 3
    case downloadFailed = 4
    case downloadCancelled = 5
    case cacheHit = 6
    case cacheMiss = 7
    case cacheStored = 8
    case cacheEvicted = 9
    case cacheExpired = 10
    case cacheInvalidated = 11
    case cacheCleared = 12
    case cacheSyncOrphaned = 13
    case cacheSyncCompleted = 14
    case error = 15
    case entryRevalidated = 16
    /// 17 - streamed bytes/ranges grew for a key. Emitted by the core, gated on
    /// a listener and coalesced per key by `progressIntervalMs`/`progressMinBytes`
    /// (no polling). Payload: `bytesReceived` = cachedBytes, `totalBytes` = totalSize.
    case cacheProgress = 17
    /// 18 - a request was answered from a remembered failure and **no request
    /// was made**. Payload: `reason` = the failure's discriminant, plus
    /// `httpStatus` and `suppressUntil`.
    case fetchSuppressed = 18
    /// 19 - a terminal failure was recorded. `suppressUntil` is 0 while the
    /// failure is still only being counted toward its `after` threshold.
    case failureRemembered = 19
    /// 20 - a failure record was dropped, by a success, a revalidation, an
    /// explicit clear, or the retention sweep.
    case failureCleared = 20
}

// MARK: - Configuration

public struct ProactiveSweepConfig: Sendable {
    public let enabled: Bool
    public let targetPercent: Double
    public let intervalHours: Double

    public init(enabled: Bool = false, targetPercent: Double = 50.0, intervalHours: Double = 24.0) {
        self.enabled = enabled
        self.targetPercent = targetPercent
        self.intervalHours = intervalHours
    }
}

/// Reconciling the index against what is actually on disk.
///
/// The cache does this once shortly after it opens, because an index that
/// over-reports its size makes eviction budget against bytes that are not there,
/// and that is something it can fix by itself. The pass runs off the critical
/// path - ``MediaCache/init(config:)`` does not wait for it - and by default it
/// only *repairs* accounting. Deleting is opt-in, see ``removeOrphanedFiles``.
public struct SyncConfig: Sendable {
    /// Reconcile shortly after the cache opens. On by default.
    public let onStartup: Bool
    /// Also reconcile on a timer. Off by default; one pass per launch is
    /// usually truthful enough, and a repeating timer is a background-work
    /// decision an app should make knowingly.
    public let periodic: Bool
    /// How often ``periodic`` runs.
    public let intervalMs: Int64
    /// Let the automatic passes delete: files on disk that no index entry
    /// claims, and rows whose bytes are gone. Off by default, and deliberately
    /// separate from ``onStartup`` - repairing records is safe and repeatable,
    /// deleting is neither.
    ///
    /// Two cases decide it. A version rollback: an older build cannot read
    /// newer index records, skips them, and every file they named then looks
    /// unowned. And concurrency: a row written just before its bytes land reads
    /// exactly like a row whose bytes are gone, so an automatic pass that pruned
    /// would race the app's own writes.
    ///
    /// Left off, the automatic passes only repair accounting. A manual
    /// ``MediaCache/sync(removeOrphans:)`` with `true` does the lot, at a moment
    /// the app chose.
    public let removeOrphanedFiles: Bool

    public init(onStartup: Bool = true, periodic: Bool = false,
                intervalMs: Int64 = 3_600_000, removeOrphanedFiles: Bool = false) {
        self.onStartup = onStartup
        self.periodic = periodic
        self.intervalMs = intervalMs
        self.removeOrphanedFiles = removeOrphanedFiles
    }
}

public struct IdleCacheDecayConfig: Sendable {
    public let enabled: Bool
    public let halfLifeDays: Double
    public let minBudgetBytes: Int64
    public let sweepIntervalHours: Double

    public init(enabled: Bool = false, halfLifeDays: Double = 7.0,
                minBudgetBytes: Int64 = 0, sweepIntervalHours: Double = 12.0) {
        self.enabled = enabled
        self.halfLifeDays = halfLifeDays
        self.minBudgetBytes = minBudgetBytes
        self.sweepIntervalHours = sweepIntervalHours
    }
}

/// The unit a video is stored in and reclaimed by. Used for both
/// `videoStorageMode` and `videoEvictionMode`, at cache level and per item.
public enum VideoShape: String, Sendable {
    /// One growable file; the video is a single eviction candidate.
    case whole
    /// Fixed-size pieces; each piece is separately reclaimable.
    case chunk

    /// The C ABI is tri-state so that a zeroed struct means "unset".
    var abiValue: Int32 {
        switch self {
        case .whole: return 1
        case .chunk: return 2
        }
    }
}

extension Optional where Wrapped == VideoShape {
    var abiValue: Int32 { self?.abiValue ?? 0 }
}

/// Cache-level default streaming behaviour, applied when the matching
/// `StreamingSessionOptions` field is left unset. Mirrors the web
/// `MediaCacheConfig.videoPrefetch` and the native `mc_config_t` prefetch fields.
public struct VideoPrefetchConfig: Sendable {
    /// Default sequential head-first (`.progressive`) vs whole-file (`.full`).
    public let downloadMode: VideoDownloadMode
    /// One-shot head warm in bytes. `0` = none. Wins over `prefetchSeconds`.
    public let prefetchBytes: Int64
    /// One-shot head warm in seconds. `0` = none. Ignored when `prefetchBytes` > 0.
    public let prefetchSeconds: Int64
    /// Sliding window kept buffered AHEAD of the playhead, in SECONDS.
    /// `0` = native default (10s).
    public let fetchAheadSeconds: Int64

    public init(downloadMode: VideoDownloadMode = .progressive,
                prefetchBytes: Int64 = 0,
                prefetchSeconds: Int64 = 0,
                fetchAheadSeconds: Int64 = 0) {
        self.downloadMode = downloadMode
        self.prefetchBytes = prefetchBytes
        self.prefetchSeconds = prefetchSeconds
        self.fetchAheadSeconds = fetchAheadSeconds
    }
}

/// Where on the device a cache keeps its bytes, named rather than spelled out
/// as a path.
///
/// The same three names mean the same three things on Android, and are what the
/// React Native, Capacitor and Flutter bindings expose - they all resolve
/// through ``resolveBasePath(location:name:)`` rather than each spelling out
/// its own `NSSearchPathForDirectoriesInDomains` call, which is how the three
/// of them managed to disagree in the first place.
///
/// Pass an absolute `basePath` instead when you want somewhere else entirely;
/// this is the shorthand for the three answers almost everybody wants.
public enum CacheLocation: String, Sendable {
    /// `Library/Caches` - the default, and the honest place for a cache.
    ///
    /// iOS reclaims it under storage pressure without asking and without
    /// telling the app. That is correct for content that can be re-fetched, and
    /// the reason to choose something else is not "I do not want to lose it"
    /// but "re-fetching it is expensive enough to justify holding space the
    /// system wants back".
    case cache

    /// `Library/Application Support` - persistent, survives storage pressure.
    ///
    /// Apple's directory for data the app needs but the user never browses,
    /// and the counterpart of Android's private files directory. Excluded from
    /// backup by ``resolveBasePath(location:name:)``.
    ///
    /// An earlier React Native build resolved this to `Library/Files`, which is
    /// not a directory iOS has; it worked only because creating it succeeded.
    case files

    /// `Documents` - persistent, and visible to the user in the Files app if
    /// the app sets `UIFileSharingEnabled`.
    ///
    /// Choose it for that visibility. Excluded from backup by
    /// ``resolveBasePath(location:name:)``, so cached media does not consume
    /// the user's iCloud quota - Apple explicitly asks for that on
    /// re-downloadable content, and an app that ignores it can be rejected.
    case documents

    /// Resolve to an absolute path, creating the directory and excluding it
    /// from backup where that applies.
    ///
    /// Delegates to `MCPaths` in the C layer rather than implementing the
    /// mapping here, because the React Native and Flutter plugins are
    /// Objective-C++ and reach it there without importing a generated Swift
    /// header. One implementation, three bindings, no room to drift.
    public static func resolveBasePath(
        location: CacheLocation = .cache,
        name: String = MCDefaultCacheName
    ) -> String {
        MCPaths.resolveBasePath(withLocation: location.rawValue, name: name)
    }
}

public struct CacheConfig: @unchecked Sendable {
    public let basePath: String
    public let maxSizeBytes: Int64
    /// The strategy a request uses when neither it nor its entry names one.
    public let strategy: CacheStrategy
    /// Configured strategy instances, so a bare type (per request, or
    /// persisted on an entry) resolves to the options given here. A duplicate
    /// or unregistered type is skipped with a `configOptionDowngraded` warning.
    public let strategies: [CacheStrategy]
    /// Default TTL in seconds.
    ///
    /// Your explicit settings always win - server headers are only consulted when no TTL is set.
    ///
    /// - `nil` (default) - use server `Cache-Control` / `Expires` headers. If no headers,
    ///   content lives until evicted by size/policy.
    /// - `0` - expire immediately (forces revalidation every time).
    /// - `> 0` - explicit TTL in seconds. Server headers are completely ignored.
    ///
    /// Translated to the C-API sentinel `MC_TTL_UNSET` (`-1`) at the
    /// boundary; `nil` is the public-API representation.
    public let ttl: Int64?
    /// Cap on concurrent in-flight downloads.
    ///
    /// `0` (the default) means "unlimited" - the underlying C++ `DownloadManager`
    /// applies an internal safety ceiling (currently 64) so the worker pool stays
    /// bounded. HTTP/2 multiplexes over one connection per host anyway, so the
    /// OS HTTP stack throttles long before this cap is reached. Set a positive
    /// integer to impose a strict app-level cap (e.g. `2` on metered connections).
    /// Negative values are treated as `0`.
    public let maxConcurrentDownloads: Int
    public let cleanupIntervalMs: Int64
    /// Emit-side coalescing for `.downloadProgress` events - per-key interval (ms)
    /// **and** min byte advance; terminal (100%) always flushes. Defaults 100 / 0.
    /// Independent of the `cacheProgress*` knobs. Mirrors the JS/native config.
    public let downloadProgressIntervalMs: Int
    public let downloadProgressMinBytes: Int64
    /// Emit-side coalescing for `.cacheProgress` (streamed-write) events. Defaults
    /// 100 / 0. Mirrors the JS/native `cacheProgress*` config.
    public let cacheProgressIntervalMs: Int
    public let cacheProgressMinBytes: Int64
    /// How much MediaCache reports. Everything at this severity or above reaches
    /// ``logger``; the rest costs an integer comparison and is never built.
    ///
    /// Replaces the old `debug` flag, which was accepted and then ignored - it
    /// never reached the native core, so setting it did nothing at all.
    public let logLevel: LogLevel
    /// Where records go. `nil` sends them to the unified log via
    /// ``OSLogMediaCacheLogger``; supply your own to route MediaCache into
    /// swift-log, Crashlytics or Sentry.
    ///
    /// Records from the C++ core arrive here too, so one sink covers the whole
    /// stack. Called from arbitrary threads - see ``MediaCacheLogger``.
    public let logger: MediaCacheLogger?
    /// Whether `trace` records cross from C++ into ``logger``.
    ///
    /// Off because trace fires per chunk - thousands per second across
    /// concurrent downloads. With it off, trace still reaches the unified log,
    /// which is where someone debugging chunk-level behaviour is already
    /// looking. On a pure Swift app the crossing is cheap (there is no
    /// single-threaded runtime to contend with), so turning this on is
    /// low-risk; the default stays uniform across platforms so that behaviour
    /// does not differ between an iOS app and the same code in React Native.
    public let forwardTrace: Bool
    /// Strip query strings and credentials from logged URLs.
    ///
    /// On by default because signed URLs are a first-class feature here, and an
    /// unredacted one in a log aggregator is a working credential in a log
    /// aggregator. Turn it off only for local debugging.
    public let redactUrls: Bool
    /// Retry policy for this cache. See ``RetryConfig`` for details.
    /// `nil` means "use native defaults": HTTP lane off, transport lane on
    /// (`waitForReconnect: true`, `maxRetries: 3`).
    public let retry: RetryConfig?
    /// Transport timeouts for every fetch; see ``TransportTimeouts``.
    public let timeouts: TransportTimeouts?
    /// Negative caching - stop re-requesting an asset that keeps failing.
    /// Off until `NegativeCacheConfig(enabled: true)`; see ``NegativeCacheConfig``.
    public let negativeCache: NegativeCacheConfig?
    public let evictionPolicy: EvictionPolicy
    public let proactiveSweep: ProactiveSweepConfig
    public let idleCacheDecay: IdleCacheDecayConfig
    /// How a streamed video's bytes are laid out. `nil` (default) means "not
    /// specified", which resolves to ``VideoShape/whole`` - one growable file -
    /// except where asking for `chunk` eviction promotes it (see
    /// ``videoEvictionMode``).
    ///
    /// Ignored for HLS/DASH: adaptive segments are already separate objects at
    /// manifest sizes, so adaptive parents are always chunk-stored.
    public let videoStorageMode: VideoShape?
    /// What unit eviction reclaims from a video. `nil` (default) resolves to
    /// ``VideoShape/whole`` - the whole video is one eviction candidate.
    /// `chunk` makes individual chunks candidates, and is what turns on the
    /// per-write chunk bookkeeping, so it costs nothing unless asked for.
    ///
    /// Asking for `chunk` eviction without naming a storage mode promotes
    /// storage to `chunk` as well, since whole files have nothing to reclaim
    /// piecewise. Asking for it against an explicit `whole` storage is refused
    /// with a warning and falls back to `whole` eviction.
    public let videoEvictionMode: VideoShape?
    /// The chunk unit in bytes: the segment-file size for chunk storage, and the
    /// granularity at which chunk eviction reclaims. Progressive video only -
    /// adaptive segment sizes come from the manifest.
    public let chunkSizeBytes: Int64
    /// Cache-level default streaming behaviour for video sessions. A per-session
    /// `StreamingSessionOptions` field always wins; these apply when it is unset.
    public let videoPrefetch: VideoPrefetchConfig
    public let includeQueryString: Bool
    /// On-disk layout for cached entries inside the resolved cache directory.
    ///
    /// - `"mirror"` (default): cacheKey path segments preserved as folders
    ///   (e.g. `<dir>/cdn.example.com/team/img.png`). Matches the JS Node /
    ///   libmediacache C++ engines byte-for-byte.
    /// - `"flat"`: every entry shares one directory; collisions resolved
    ///   with an `-<8-hex(key)>` suffix on the basename.
    /// - `"hashed"`: legacy opaque shape (`<dir>/<fnv1a64-hex>/<basename>`).
    ///
    /// `name`/`location`/`basePath` decide *where the cache root lives*;
    /// `layout` decides *how each entry is laid out below it* - the two
    /// layers are orthogonal.
    public let layout: String
    /// Cache-level default ``PutOptions/naming`` applied when no
    /// per-call override is supplied. Defaults to `"original"` (URL basename).
    public let naming: String
    /// When `true`, all server `Cache-Control` / `Expires` headers are ignored for every
    /// request against this cache; only explicit `ttl` (cache-level) or
    /// `GetOptions.ttl` (per-request) decide how long entries live.
    ///
    /// Equivalent of the JS `MediaCacheConfig.ignoreServerHeaders` flag. Per-request
    /// `GetOptions.ignoreServerHeaders` can still override this to `true` on a per-call
    /// basis even when this cache-level default is `false`.
    public let ignoreServerHeaders: Bool
    /// Whether the app's shared cookie storage is attached to cache requests.
    ///
    /// On, which is `URLSession`'s own default: a session your app established
    /// elsewhere - a `WKWebView` login, your own `URLSession`, anything sharing
    /// `HTTPCookieStorage` - is presented by the cache too, and a `Set-Cookie`
    /// a cache request receives is stored for the next one. The cache never
    /// keeps a cookie itself; storage belongs to the transport. The Android SDK
    /// matches this behaviour.
    ///
    /// Turn it off for a cache that must never send ambient credentials - a
    /// shared or public asset origin, say, where a stray session cookie would
    /// fragment a CDN's cache or be logged by it. A `Cookie` header passed to
    /// `get` is honoured either way, and takes precedence over storage.
    public let cookies: Bool
    /// stale-if-error (RFC 5861): may an EXPIRED cached entry be served as a
    /// last resort when the network attempt fails? Applies to `.cacheFirst`,
    /// `.networkFirst`, and the too-stale `.staleWhileRevalidate` branch;
    /// `.cacheOnly` is exempt (it never attempts the network). A reachable
    /// network always refetches - expired content is never the first choice.
    ///
    ///   - `nil` (default) - unlimited window (serve any expired fallback),
    ///   - `0`             - never serve expired content,
    ///   - `> 0`           - only within N seconds past the entry's expiry.
    public let staleIfError: Int64?
    /// Largest body held in memory, in bytes: a `.networkOnly` get over it fails
    /// with `BODY_TOO_LARGE` before it is read in full, and it bounds a
    /// network-only video's buffered window. ``GetOptions/maxInMemoryBodyBytes``
    /// overrides it per request. `nil` = the core default (100 MB).
    public let maxInMemoryBodyBytes: Int64?
    public let resolveSignedUrl: SignedUrlResolver?
    /// Native C++ cache plugins registered via `registerCachePluginFactory()` in C++.
    ///
    /// Plugins run entirely in C++ - bytes never cross the Swift ↔ C++ bridge. See
    /// ``NativeCustomCachePlugin`` for how to register and use plugin types.
    public let plugins: [NativeCustomCachePlugin]
    /// Host-swappable raw-bytes backend selected by type name (design §11).
    /// `"sqlite"` selects the bundled SQLite store; any other name is a backend
    /// an app registered via `registerStorageAdapterFactory()` from its own C++.
    /// `nil`/empty = the default filesystem store. ``storageAdapterConfig``
    /// carries small scalar params for the factory (no bytes cross the bridge);
    /// `basePath` is injected automatically.
    public let storageAdapterType: String?
    public let storageAdapterConfig: [String: Any]?
    /// Host-swappable metadata-index backend selected by type name (design §11).
    /// `"sqlite"` selects the bundled SQLite index; `nil`/empty = the default
    /// filesystem index. ``indexAdapterConfig`` carries scalar params for a
    /// custom factory.
    public let indexAdapterType: String?
    public let indexAdapterConfig: [String: Any]?
    /// Index write cadence (index-persistence design §5). `nil` = defaults
    /// (coalesced write-back). Mirrors the web/C++ `indexPersistence` group.
    public let indexPersistence: IndexPersistenceConfig?
    /// Cross-realm index coherence (index-persistence design §5). `nil` = off.
    /// Mirrors the web/C++ `indexCoherence` group.
    public let indexCoherence: IndexCoherenceConfig?
    /// Opt-in storage-pressure eviction (storage-pressure design). `nil` = off.
    /// When enabled the SDK also observes `didBecomeActive` to run a check on
    /// every foreground, and the ObjC++ layer installs a
    /// `volumeAvailableCapacityForImportantUsage` probe for the native
    /// background poll. Mirrors the Kotlin/C++ `storagePressure` group.
    public let storagePressure: StoragePressureConfig?
    /// Reconciling the index against the disk. Defaults reconcile once per
    /// launch and delete nothing; see ``SyncConfig``.
    public let sync: SyncConfig

    public init(
        basePath: String? = nil,
        location: CacheLocation = .cache,
        name: String = MCDefaultCacheName,
        maxSizeBytes: Int64 = 500 * 1024 * 1024,
        strategy: CacheStrategy = .cacheFirst,
        strategies: [CacheStrategy] = [],
        ttl: Int64? = nil,
        maxConcurrentDownloads: Int = 0,
        cleanupIntervalMs: Int64 = 3_600_000,
        downloadProgressIntervalMs: Int = 100,
        downloadProgressMinBytes: Int64 = 0,
        cacheProgressIntervalMs: Int = 100,
        cacheProgressMinBytes: Int64 = 0,
        logLevel: LogLevel = .warn,
        logger: MediaCacheLogger? = nil,
        forwardTrace: Bool = false,
        redactUrls: Bool = true,
        retry: RetryConfig? = nil,
        timeouts: TransportTimeouts? = nil,
        negativeCache: NegativeCacheConfig? = nil,
        evictionPolicy: EvictionPolicy = DecayEvictionPolicy(),
        proactiveSweep: ProactiveSweepConfig = ProactiveSweepConfig(),
        idleCacheDecay: IdleCacheDecayConfig = IdleCacheDecayConfig(),
        videoStorageMode: VideoShape? = nil,
        videoEvictionMode: VideoShape? = nil,
        chunkSizeBytes: Int64 = 4 * 1024 * 1024,
        videoPrefetch: VideoPrefetchConfig = VideoPrefetchConfig(),
        includeQueryString: Bool = true,
        layout: String = "mirror",
        naming: String = "original",
        ignoreServerHeaders: Bool = false,
        cookies: Bool = true,
        staleIfError: Int64? = nil,
        maxInMemoryBodyBytes: Int64? = nil,
        resolveSignedUrl: SignedUrlResolver? = nil,
        plugins: [NativeCustomCachePlugin] = [],
        storageAdapterType: String? = nil,
        storageAdapterConfig: [String: Any]? = nil,
        indexAdapterType: String? = nil,
        indexAdapterConfig: [String: Any]? = nil,
        indexPersistence: IndexPersistenceConfig? = nil,
        indexCoherence: IndexCoherenceConfig? = nil,
        storagePressure: StoragePressureConfig? = nil,
        sync: SyncConfig = SyncConfig()
    ) {
        // An explicit path wins over the named location, which is the same
        // precedence every binding applies: `basePath` is the escape hatch for
        // somewhere the three names do not cover.
        self.basePath = basePath ?? CacheLocation.resolveBasePath(location: location, name: name)
        self.maxSizeBytes = maxSizeBytes
        self.strategy = strategy
        self.strategies = strategies
        self.ttl = ttl
        self.maxConcurrentDownloads = maxConcurrentDownloads
        self.cleanupIntervalMs = cleanupIntervalMs
        self.downloadProgressIntervalMs = downloadProgressIntervalMs
        self.downloadProgressMinBytes = downloadProgressMinBytes
        self.cacheProgressIntervalMs = cacheProgressIntervalMs
        self.cacheProgressMinBytes = cacheProgressMinBytes
        self.logLevel = logLevel
        self.logger = logger
        self.forwardTrace = forwardTrace
        self.redactUrls = redactUrls
        self.retry = retry
        self.timeouts = timeouts
        self.negativeCache = negativeCache
        self.evictionPolicy = evictionPolicy
        self.proactiveSweep = proactiveSweep
        self.idleCacheDecay = idleCacheDecay
        self.videoStorageMode = videoStorageMode
        self.videoEvictionMode = videoEvictionMode
        self.chunkSizeBytes = chunkSizeBytes
        self.videoPrefetch = videoPrefetch
        self.includeQueryString = includeQueryString
        self.layout = layout
        self.naming = naming
        self.ignoreServerHeaders = ignoreServerHeaders
        self.cookies = cookies
        self.staleIfError = staleIfError
        self.maxInMemoryBodyBytes = maxInMemoryBodyBytes
        self.resolveSignedUrl = resolveSignedUrl
        self.plugins = plugins
        self.storageAdapterType = storageAdapterType
        self.storageAdapterConfig = storageAdapterConfig
        self.indexAdapterType = indexAdapterType
        self.indexAdapterConfig = indexAdapterConfig
        self.indexPersistence = indexPersistence
        self.indexCoherence = indexCoherence
        self.storagePressure = storagePressure
        self.sync = sync
    }
}

/// Index write cadence (mirrors the web/C++ `indexPersistence` group -
/// index-persistence design §5). `mode: "auto"` resolves to coalesced;
/// `"through"` writes every mutation's record immediately (O(1) per key on
/// every native index backend).
public struct IndexPersistenceConfig: Sendable {
    /// `"auto"` (default, ⇒ coalesced) | `"coalesced"` | `"through"`.
    public let mode: String
    public let debounceMs: Int64
    public let maxDelayMs: Int64
    public let maxBatch: Int

    public init(mode: String = "auto", debounceMs: Int64 = 100,
                maxDelayMs: Int64 = 1000, maxBatch: Int = 256) {
        self.mode = mode
        self.debounceMs = debounceMs
        self.maxDelayMs = maxDelayMs
        self.maxBatch = maxBatch
    }
}

/// Cross-realm index coherence (mirrors the web/C++ `indexCoherence` group -
/// index-persistence design §5). `shared` marks this holder as a secondary
/// realm on a shared index: implies `readThrough` and turns local periodic
/// sweeps OFF (the designated eviction owner uses `readThrough: true` WITHOUT
/// `shared`). `staleMs` gates re-read frequency (0 = every read).
public struct IndexCoherenceConfig: Sendable {
    public let shared: Bool
    public let readThrough: Bool
    public let staleMs: Int64

    public init(shared: Bool = false, readThrough: Bool = false, staleMs: Int64 = 0) {
        self.shared = shared
        self.readThrough = readThrough
        self.staleMs = staleMs
    }
}

/// Opt-in storage-pressure eviction (storage-pressure design). When the device
/// runs low on free space, the cache evicts its least important entries via
/// the configured eviction policy - instead of the OS deleting files blindly.
///
/// iOS has no low-storage broadcast, so coverage is polling-based: a check on
/// every app foreground (`didBecomeActive`, SDK-owned), the native
/// background-cleanup thread's periodic probe
/// (`volumeAvailableCapacityForImportantUsage` - includes system-purgeable
/// space), the BGProcessingTask sweep, and manual pushes via
/// ``MediaCache/checkStoragePressure(deviceFreeBytes:signalled:)``.
public struct StoragePressureConfig: Sendable {
    public let enabled: Bool
    /// React when device free space drops below this. Default 1 GB.
    public let thresholdBytes: Int64
    /// Evict until the device has at least this much free. Default 2 GB.
    public let targetFreeBytes: Int64
    /// Never shrink the cache below this. Default 10 MB.
    public let minBudgetBytes: Int64
    /// Per-round eviction cap: `"gentle"` (25%), `"moderate"` (50%),
    /// `"aggressive"` (everything above ``minBudgetBytes``).
    public let aggressiveness: String
    /// At most one eviction round per this many ms. Default 60 s.
    public let cooldownMs: Int64

    public init(enabled: Bool = false,
                thresholdBytes: Int64 = 1024 * 1024 * 1024,
                targetFreeBytes: Int64 = 2 * 1024 * 1024 * 1024,
                minBudgetBytes: Int64 = 10 * 1024 * 1024,
                aggressiveness: String = "moderate",
                cooldownMs: Int64 = 60_000) {
        self.enabled = enabled
        self.thresholdBytes = thresholdBytes
        self.targetFreeBytes = targetFreeBytes
        self.minBudgetBytes = minBudgetBytes
        self.aggressiveness = aggressiveness
        self.cooldownMs = cooldownMs
    }
}

// MARK: - Result Types

/// Result of `MediaCache.get(_:options:)` - a resolved cached media entry.
///
/// Renamed `uri` → `src` (April 2026) to match the canonical field name
/// used by the cross-platform `CachedMedia` types (TS / Dart / Kotlin)
/// and the `useCachedMedia` hooks. Pass `src` straight to
/// `UIImage(contentsOfFile:)` / `AVPlayerItem(url: URL(fileURLWithPath:))`.
public struct CachedMedia: Sendable {
    /// Path of the cached file. Empty when no file holds the bytes, and iOS has
    /// no URL scheme for anything else: a `.networkOnly` result (held in
    /// memory), or a cache whose storage adapter keeps no files (SQLite, an
    /// encrypting store). Read those with ``data()``. Reading the empty value
    /// logs `storage.src_unavailable` once per cache.
    public var src: String {
        if rawSrc.isEmpty, body != nil || readStored != nil { onEmptySrcRead?() }
        return rawSrc
    }
    public let fromCache: Bool
    /// True when the get failed and a plugin's `handlerDidError` answered it
    /// with another stored entry - a placeholder, an offline page. `cacheKey`
    /// is that entry's; the failure is logged as `plugin.fallback_served`.
    public let fromFallback: Bool
    public let sizeBytes: Int64
    public let cacheKey: String

    /// True for a `.networkOnly` result: its body is held in memory and
    /// ``data()`` returns it; `src` is empty.
    public var isInMemory: Bool { body != nil }

    /// False when `src` is empty and only ``data()`` reaches the bytes. Checking
    /// this doesn't log the empty-`src` warning that reading `src` does.
    public var hasSrc: Bool { !rawSrc.isEmpty }

    /// `src` without the empty-value warning, for internal reads.
    internal let rawSrc: String
    /// The in-memory body of a network-only result; nil for stored results.
    internal let body: Data?
    /// Reads a stored body that has no file, through the cache; nil otherwise.
    private let readStored: (@Sendable () -> Data?)?
    private let onEmptySrcRead: (@Sendable () -> Void)?

    public init(src: String, fromCache: Bool, sizeBytes: Int64, cacheKey: String) {
        self.init(src: src, fromCache: fromCache, fromFallback: false, sizeBytes: sizeBytes,
                  cacheKey: cacheKey, body: nil, readStored: nil, onEmptySrcRead: nil)
    }

    internal init(src: String, fromCache: Bool, fromFallback: Bool, sizeBytes: Int64, cacheKey: String,
                  body: Data?, readStored: (@Sendable () -> Data?)?,
                  onEmptySrcRead: (@Sendable () -> Void)?) {
        self.rawSrc = src
        self.fromCache = fromCache
        self.fromFallback = fromFallback
        self.sizeBytes = sizeBytes
        self.cacheKey = cacheKey
        self.body = body
        self.readStored = readStored
        self.onEmptySrcRead = onEmptySrcRead
    }

    /// Read the cached body as raw bytes (mirrors the JS `Response.arrayBuffer()`
    /// API and the cross-platform `CachedMedia.data()` method on TS / Kotlin /
    /// Dart). A network-only result returns its in-memory body; a stored body
    /// with no file is read through the cache's storage adapter; anything else
    /// is read from the on-disk cache file pointed to by `src`.
    ///
    /// Throws `CocoaError` when the file is missing, unreadable, or `src`
    /// is a non-`file://` URI (e.g. an HLS proxy URL - those are streamed
    /// through the local proxy server, not materialised on disk), and
    /// `MediaCacheError.getFailed` when a body with no file is no longer
    /// stored or the cache is gone.
    public func data() throws -> Data {
        if let body { return body }
        if rawSrc.isEmpty, let readStored {
            guard let stored = readStored() else {
                throw MediaCacheError.getFailed(message: "'\(cacheKey)' is no longer stored")
            }
            return stored
        }
        let url = URL(fileURLWithPath: rawSrc.hasPrefix("file://") ? String(rawSrc.dropFirst(7)) : rawSrc)
        return try Data(contentsOf: url, options: [.mappedIfSafe])
    }

    /// Read the cached body as a UTF-8 string (mirrors `Response.text()`).
    public func text() throws -> String {
        let bytes = try data()
        guard let str = String(data: bytes, encoding: .utf8) else {
            throw NSError(
                domain: "MediaCacheKit",
                code: -1,
                userInfo: [
                    NSLocalizedDescriptionKey:
                        "Cached body for key '\(cacheKey)' is not valid UTF-8"
                ]
            )
        }
        return str
    }

    /// Read and JSON-parse the cached body (mirrors `Response.json()`).
    /// Returns the result of `JSONSerialization.jsonObject(with:)` - caller
    /// is responsible for casting to the expected concrete type.
    public func json(options: JSONSerialization.ReadingOptions = []) throws -> Any {
        try JSONSerialization.jsonObject(with: try data(), options: options)
    }

    /// Read and JSON-decode the cached body into `T`. Convenience wrapper
    /// around `JSONDecoder` for `Codable` types.
    public func json<T: Decodable>(_ type: T.Type, decoder: JSONDecoder = JSONDecoder()) throws -> T {
        try decoder.decode(type, from: try data())
    }
}

public struct SignedUrlResult: Sendable {
    public let url: String
    public let expiresAt: Int64  // epoch ms, 0 = unknown

    public init(url: String, expiresAt: Int64 = 0) {
        self.url = url
        self.expiresAt = expiresAt
    }
}

/// Resolver function for signed URLs (S3, CloudFront, GCS, …). Called by the
/// underlying C++ download pipeline immediately before each fetch attempt.
/// Receives a logical key (typically the cacheKey) and returns a
/// ``SignedUrlResult`` asynchronously.
///
/// Aligned with the resolver signature on every other binding (web /
/// Capacitor: `SignedUrlResult | Promise<SignedUrlResult>`; Flutter:
/// `Future<SignedUrlResult>`). Resolution is bridged from Swift Concurrency
/// to the synchronous C++ callback at the C-API boundary via a
/// `DispatchSemaphore` - the C++ download thread blocks until the resolver
/// completes, which is the same threading model every other binding uses.
///
/// The resolver may run on any thread (`@Sendable`); it must not assume the
/// main actor. Synchronous closures still satisfy this typealias because
/// Swift implicitly upgrades `(String) -> SignedUrlResult` to
/// `(String) async throws -> SignedUrlResult`.
///
/// Errors thrown from the resolver are surfaced to the C++ engine as an
/// empty URL, which fails the download with a transport error.
public typealias SignedUrlResolver = @Sendable (String) async throws -> SignedUrlResult

/// Bridges an async ``SignedUrlResolver`` to the synchronous
/// `MCSignedUrlResolverBlock` shape the C-API expects.
///
/// The C++ download dispatcher invokes the bridge closure synchronously on
/// one of its worker threads, expecting a result before the call returns.
/// We spawn an unstructured `Task` that awaits the user's async resolver and
/// signals a `DispatchSemaphore` when done; the worker thread blocks on the
/// semaphore in the meantime. This matches the threading model every other
/// binding uses (the JS bindings `await` the resolver in JS-land before
/// passing the resolved URL to native; Flutter does the same in Dart).
///
/// Thrown errors are surfaced to the C++ engine as an empty URL - the same
/// failure shape the engine already handles for resolver returning an empty
/// `SignedUrlResult`.
internal func bridgeAsyncResolver(
    _ resolver: @escaping SignedUrlResolver,
    cacheKey: String,
    log: MediaCacheLog = .silent
) -> MCSignedUrlResult {
    let semaphore = DispatchSemaphore(value: 0)
    // Mutated only inside the Task body; read after `semaphore.wait()`
    // returns, by which time the Task has signalled and writes are
    // visible. Use a class-wrapped box to satisfy `Sendable` capture
    // rules under Swift 6 strict concurrency.
    final class ResultBox: @unchecked Sendable {
        var url: String = ""
        var expiresAt: Int64 = 0
    }
    let box = ResultBox()
    Task {
        defer { semaphore.signal() }
        do {
            let r = try await resolver(cacheKey)
            box.url = r.url
            box.expiresAt = r.expiresAt
        } catch {
            // Empty URL → C++ engine treats as failed resolution. The engine
            // logs that it got nothing back; only here do we know why, and a
            // resolver that throws on every key otherwise looks like an origin
            // rejecting every request.
            log.warn(LogEvents.signedUrlResolveFailed, [
                LogFields.cacheKey: cacheKey,
                LogFields.error: String(describing: error),
            ])
        }
    }
    semaphore.wait()
    return MCSignedUrlResult(url: box.url, expiresAt: box.expiresAt)
}

public struct GetOptions: Sendable {
    /// `nil` (default) = unset: the strategy stored on the entry, else
    /// ``CacheConfig/strategy``. Any non-`nil` value - `.cacheFirst`
    /// included - overrides both.
    public let strategy: CacheStrategy?
    /// TTL in seconds for this request. Overrides ``CacheConfig/ttl``.
    ///
    /// Your explicit settings always win - server headers are only consulted when no TTL is set.
    ///
    /// - `nil` (default) - fall through to ``CacheConfig/ttl``, then server headers.
    /// - `0` - expire immediately (forces revalidation every time).
    /// - `> 0` - explicit TTL in seconds. Server headers are completely ignored.
    ///
    /// Translated to the C-API sentinel `MC_TTL_UNSET` (`-1`) at the
    /// boundary; `nil` is the public-API representation.
    public let ttl: Int64?
    public let cacheKey: String?
    /// When `true` and no explicit TTL is set, server `Cache-Control` / `Expires` headers are
    /// ignored and content is cached indefinitely (Cache-Everything Mode).
    /// Does **not** affect the fetching strategy.
    public let ignoreServerHeaders: Bool
    public let tags: [String]
    public let headers: [String: String]
    public let resolveSignedUrl: SignedUrlResolver?
    public let pinned: Bool
    public let includeQueryString: Bool?
    /// Change-detection **re-render stamp** written onto the entry (web
    /// `version`); `nil` = unset. Not a version store and not part of the cache
    /// key - the C++ core persists it via `applyRequestDefaultsToEntry` on every
    /// resolve (hit or download), and the read side surfaces it
    /// (ETag → version → size) so hooks re-decode without deleting or
    /// re-downloading. Use a distinct ``cacheKey`` to store variants side by side.
    public let version: String?
    /// Per-request retry override. Any field left `nil` inherits from the
    /// cache-level ``CacheConfig/retry`` (per-lane sparse merge performed in
    /// the native layer).
    public let retry: RetryConfig?
    /// Per-request transport timeouts; `nil` fields inherit
    /// ``CacheConfig/timeouts``.
    public let timeouts: TransportTimeouts?
    /// Per-request negative cache override, sparse-merged over the cache
    /// policy. `NegativeCacheConfig(consult: false)` is the escape hatch behind
    /// a user-facing "try again": it bypasses an active suppression window for
    /// this one request without erasing the history that justified it.
    public let negativeCache: NegativeCacheConfig?
    /// Per-request cap on a body held in memory, in bytes. `nil` inherits
    /// ``CacheConfig/maxInMemoryBodyBytes``.
    public let maxInMemoryBodyBytes: Int64?
    /// Download priority for this request. Mirrors the cross-platform
    /// `DownloadPriority` enum used by every other binding's `GetOptions`
    /// (web `CacheRequestOptions.priority`, RN `BackendGetOptions.priority`,
    /// Capacitor `GetOptions.priority`, Flutter `GetOptions.priority`,
    /// Kotlin `GetOptions.priority`). The C++ engine schedules concurrent
    /// downloads using this value - high-priority requests preempt the
    /// queue ahead of normal/low/background ones. Default: ``DownloadPriority/normal``.
    /// Added in Bucket B5 (April 2026) to close the field-set parity gap.
    public let priority: DownloadPriority
    /// Optional BYTE range for a slice get(), half-open `start..<end` (end
    /// EXCLUSIVE), mirroring the cross-platform top-level `range` option. When
    /// set, the get serves the slice from cached bytes, gap-fills the missing
    /// sub-ranges over a ranged HTTP request, and persists them under the same
    /// key - enabling offline / partial playback and section warming. Read the
    /// bytes back with ``MediaCache/readRange(cacheKey:fromBytes:toBytes:)`` (spans segments).
    /// `nil` (default) = whole-resource get.
    public let range: Range<Int64>?
    /// Optional SECONDS window for a slice get() of a progressive (single-file)
    /// MP4, half-open `from..<to`, mirroring the cross-platform `range:
    /// { fromSeconds, toSeconds }`. Honoured only when ``range`` (bytes) is `nil`: the
    /// get probes the head, locates+parses the moov, converts the window to
    /// bytes proportionally (mirroring the web/JS core), then runs the byte
    /// path. Unresolvable (non-MP4 / no reachable moov / cache-only miss) →
    /// soft miss (`nil` result, no throw). For HLS/DASH seconds, warm via
    /// ``MediaCache/warmVideoSection(_:url:fromSeconds:toSeconds:bitrate:)`` instead.
    public let rangeSeconds: Range<Double>?
    /// Opaque per-call identity for subscriber-aware cancellation, for hosts that
    /// mint their own - the Capacitor bridge does, because the handle a user
    /// cancels lives in JavaScript while the fetch runs down here. `0` (the
    /// default) lets ``MediaCache/get(_:options:)-8n3jj`` mint one, which is what direct
    /// Swift callers want; ``Handle/cancel()`` then uses whichever id was used.
    ///
    /// Only meaningful alongside ``MediaCache/cancelDownload(_:requestId:)``. It is
    /// not a cache-key discriminator and is never persisted.
    public let requestId: UInt64

    public init(
        strategy: CacheStrategy? = nil,
        ttl: Int64? = nil,
        cacheKey: String? = nil,
        ignoreServerHeaders: Bool = false,
        tags: [String] = [],
        headers: [String: String] = [:],
        resolveSignedUrl: SignedUrlResolver? = nil,
        pinned: Bool = false,
        includeQueryString: Bool? = nil,
        version: String? = nil,
        retry: RetryConfig? = nil,
        timeouts: TransportTimeouts? = nil,
        negativeCache: NegativeCacheConfig? = nil,
        maxInMemoryBodyBytes: Int64? = nil,
        priority: DownloadPriority = .normal,
        range: Range<Int64>? = nil,
        rangeSeconds: Range<Double>? = nil,
        requestId: UInt64 = 0
    ) {
        self.strategy = strategy
        self.ttl = ttl
        self.cacheKey = cacheKey
        self.ignoreServerHeaders = ignoreServerHeaders
        self.tags = tags
        self.headers = headers
        self.resolveSignedUrl = resolveSignedUrl
        self.pinned = pinned
        self.includeQueryString = includeQueryString
        self.version = version
        self.retry = retry
        self.timeouts = timeouts
        self.negativeCache = negativeCache
        self.maxInMemoryBodyBytes = maxInMemoryBodyBytes
        self.priority = priority
        self.range = range
        self.rangeSeconds = rangeSeconds
        self.requestId = requestId
    }
}

/// One entry in a batch ``MediaCache/prefetch(_:shared:)`` - a URL plus its own
/// per-URL ``GetOptions``. The only prefetch form that can carry a per-URL
/// ``GetOptions/cacheKey`` (a batch's shared options can't set one - every URL
/// would collide). Per-item options are merged over the batch's `shared`
/// options (item wins per field; `tags` are unioned).
public struct PrefetchItem: Sendable {
    public let url: String
    public let options: GetOptions?
    public init(_ url: String, options: GetOptions? = nil) {
        self.url = url
        self.options = options
    }
}

/// Options for the streaming verbs (``MediaCache/createSession(cacheKey:url:options:)``,
/// ``MediaCache/stream(cacheKey:url:options:)``, ``MediaCache/prefetchStream(_:options:)``).
///
/// Swift structs can't inherit, so streaming composes a per-request ``GetOptions``
/// bundle (`request`) with the streaming-only knobs that used to pollute
/// `GetOptions` (`prefetchBytes`/`prefetchSeconds`/the video shape knobs) plus
/// the download mode and the sliding `fetchAheadSeconds` window.
public struct StreamingSessionOptions: Sendable {
    /// The per-request bundle (strategy/ttl/tags/headers/priority/retry/pinned/
    /// resolveSignedUrl/…) applied to the streamed entry.
    public var request: GetOptions
    /// `.progressive` downloads only what the player needs; `.full` downloads
    /// the entire file from byte 0 while still serving the player.
    public var downloadMode: VideoDownloadMode
    /// One-shot head warm in bytes (mirrors web `cache.stream()`'s `prefetchBytes`).
    /// `0` = no per-session byte prefetch. Explicit bytes win over seconds.
    public var prefetchBytes: Int64
    /// One-shot head warm in seconds. `0` = no per-session seconds prefetch.
    public var prefetchSeconds: Int64
    /// Sliding fetch-ahead window AHEAD of the playhead, in SECONDS. `0` = unset
    /// → C++ default (10s). On iOS this also maps to
    /// `AVPlayerItem.preferredForwardBufferDuration`.
    public var fetchAheadSeconds: Int64
    /// Per-session overrides of the cache-level video shape. `nil` inherits.
    /// See ``CacheConfig/videoStorageMode`` and ``CacheConfig/videoEvictionMode``
    /// for how the two reconcile.
    public var videoStorageMode: VideoShape?
    public var videoEvictionMode: VideoShape?
    /// Per-session chunk unit in bytes. `0` = inherit the cache-level value.
    public var chunkSizeBytes: Int64
    /// Rendition / bitrate selection for adaptive (HLS/DASH) sources. On iOS this
    /// maps to `AVPlayerItem.preferredPeakBitRate` (a **hint**, not an exact cap).
    /// `nil`/`"highest"`/`"auto"` = uncapped; `"lowest"`; or a bits/sec cap
    /// (`"2500000"`/`"2500k"`/`"2.5M"`). No-op for a progressive source. Mirrors
    /// web `StreamOptions.bitrate`.
    public var bitrate: String?

    public init(
        request: GetOptions = .init(),
        downloadMode: VideoDownloadMode = .progressive,
        prefetchBytes: Int64 = 0,
        prefetchSeconds: Int64 = 0,
        fetchAheadSeconds: Int64 = 0,
        videoStorageMode: VideoShape? = nil,
        videoEvictionMode: VideoShape? = nil,
        chunkSizeBytes: Int64 = 0,
        bitrate: String? = nil
    ) {
        self.request = request
        self.downloadMode = downloadMode
        self.prefetchBytes = prefetchBytes
        self.prefetchSeconds = prefetchSeconds
        self.fetchAheadSeconds = fetchAheadSeconds
        self.videoStorageMode = videoStorageMode
        self.videoEvictionMode = videoEvictionMode
        self.chunkSizeBytes = chunkSizeBytes
        self.bitrate = bitrate
    }
}

public struct CacheStats: Sendable {
    public let totalSizeBytes: Int64
    public let maxSizeBytes: Int64
    public let entryCount: Int
    public let usagePercent: Double
    public let activeDownloads: Int
    public let queuedDownloads: Int
}

/// Metadata describing a cached entry on disk.
///
/// Mirrors the cross-platform `CacheEntry` interface used by the
/// web `media-cache` core, the Capacitor plugin, the React Native package,
/// and the Flutter plugin. Surfaces from `entries`, `getEntry(for:)`,
/// `listChunks(_:)`, and the SWR revalidation events.
public struct CacheEntry: Sendable, Identifiable {
    public var id: String { cacheKey }
    public let cacheKey: String
    public let url: String
    public let totalSize: Int64
    public let cachedBytes: Int64
    public let complete: Bool
    public let pinned: Bool
    public let chunkIndex: Int64
    public let chunkCount: Int
    public let cachedChunkCount: Int
    /// What unit this entry evicts by, once resolved. `nil` for non-video entries.
    public let videoEvictionMode: VideoShape?
    public let filename: String?
    /// Tags on this entry, as set by `put()` / `get()` and matched by
    /// ``MediaCache/invalidateByTag(_:mode:)``. Empty when untagged.
    ///
    /// A property of the entry rather than a request default: an item carries
    /// tags regardless of what request shape created it. The native index and
    /// the ObjC++ shim have both carried this all along; only this struct
    /// left it out.
    public let tags: [String]
    public let createdAt: Date
    public let lastAccessedAt: Date
    public let expiresAt: Date?
    /// Request defaults persisted on this entry. See ``RequestDefaults``.
    public let requestDefaults: RequestDefaults
}

/// Persistable subset of ``GetOptions`` / ``PutOptions`` stored on a
/// ``CacheEntry`` last-write-wins by every successful `put()` and `get()`.
/// Replayed on later refetches by the 3-tier resolver
/// (call > entry > cache config). All fields optional - `nil` means
/// "unset, fall through to cache config at resolve time".
public struct RequestDefaults: Sendable {
    public let strategy: CacheStrategy?
    public let priority: DownloadPriority?
    public let ignoreServerHeaders: Bool?
    public let includeQueryString: Bool?
    public let credentials: String?
    public let naming: String?
    /// Content version stamp (web `version`); `nil` = unset.
    public let version: String?
    public let headers: [String: String]?
    public let retryConfigJson: String?
    /// True iff the entry stores a non-empty refetch URL.
    public let refetchable: Bool

    public init(
        strategy: CacheStrategy? = nil,
        priority: DownloadPriority? = nil,
        ignoreServerHeaders: Bool? = nil,
        includeQueryString: Bool? = nil,
        credentials: String? = nil,
        naming: String? = nil,
        version: String? = nil,
        headers: [String: String]? = nil,
        retryConfigJson: String? = nil,
        refetchable: Bool = false
    ) {
        self.strategy = strategy
        self.priority = priority
        self.ignoreServerHeaders = ignoreServerHeaders
        self.includeQueryString = includeQueryString
        self.credentials = credentials
        self.naming = naming
        self.version = version
        self.headers = headers
        self.retryConfigJson = retryConfigJson
        self.refetchable = refetchable
    }
}

/// Options accepted by ``MediaCache/put(_:data:options:)``. Strict superset
/// of ``GetOptions`` - every persistable field is written onto the resulting
/// entry as a request default and replayed on later refetches via the
/// 3-tier resolver. URL-less puts (`url == nil`) require ``cacheKey``.
public struct PutOptions: Sendable {
    public let strategy: CacheStrategy
    public let ttl: Int64?
    public let cacheKey: String?
    public let ignoreServerHeaders: Bool
    public let tags: [String]
    public let headers: [String: String]
    public let pinned: Bool
    public let includeQueryString: Bool?
    public let priority: DownloadPriority
    public let retry: RetryConfig?
    /// "include" | "omit" | "same-origin" - `nil` = inherit cache config.
    public let credentials: String?
    /// "original" | "uuid" - `nil` = inherit cache config.
    public let naming: String?
    /// Override the on-disk filename for this entry.
    public let filename: String?
    /// Optional version stamp persisted on the entry.
    public let version: String?

    public init(
        strategy: CacheStrategy = .cacheFirst,
        ttl: Int64? = nil,
        cacheKey: String? = nil,
        ignoreServerHeaders: Bool = false,
        tags: [String] = [],
        headers: [String: String] = [:],
        pinned: Bool = false,
        includeQueryString: Bool? = nil,
        priority: DownloadPriority = .normal,
        retry: RetryConfig? = nil,
        credentials: String? = nil,
        naming: String? = nil,
        filename: String? = nil,
        version: String? = nil
    ) {
        self.strategy = strategy
        self.ttl = ttl
        self.cacheKey = cacheKey
        self.ignoreServerHeaders = ignoreServerHeaders
        self.tags = tags
        self.headers = headers
        self.pinned = pinned
        self.includeQueryString = includeQueryString
        self.priority = priority
        self.retry = retry
        self.credentials = credentials
        self.naming = naming
        self.filename = filename
        self.version = version
    }
}

public enum MediaCachePutError: Error, Sendable {
    /// `put` was called with `url == nil` but `options.cacheKey` was also nil.
    case missingCacheKey
    /// Native put returned nil unexpectedly.
    case nativePutFailed
}

public struct CacheMetrics: Sendable {
    public let totalRequests: Int64
    public let cacheHits: Int64
    public let cacheMisses: Int64
    public let hitRate: Double
    public let totalBytesDownloaded: Int64
    public let totalBytesServedFromCache: Int64
    public let bandwidthSaved: Int64
    public let bandwidthSavedPercent: Double
    public let avgCacheLatencyMs: Double
    public let avgNetworkLatencyMs: Double
    public let totalErrors: Int64
    public let totalRetries: Int64
    public let failedDownloads: Int64
    public let activeDownloads: Int
    /// Downloads admitted but not yet started, i.e. queue depth right now - a
    /// gauge like `activeDownloads`, not a running total. Also on
    /// ``CacheStats``, which is where this was only ever readable before.
    public let queuedDownloads: Int
    public let completedDownloads: Int
    /// Requests the negative cache answered from a remembered failure - the
    /// origin round-trips it saved. 0 while negative caching is disabled.
    public let suppressedRequests: Int64
    /// Failure records currently held. A gauge, not a running total.
    public let activeFailures: Int64
}

public struct SyncResult: Sendable {
    public let orphanedEntries: Int
    public let orphanedFiles: Int
    public let removedFiles: Int
    public let repairedEntries: Int
}

/// How ``MediaCache/invalidate(_:mode:)`` and its batch forms treat an entry.
public enum InvalidationMode: String, Sendable {
    /// Delete the bytes and the entry.
    case hard
    /// Keep the bytes and mark the entry stale: the next get revalidates, a
    /// stale-while-revalidate read serves it once more while it refreshes, and
    /// stale-if-error can still fall back to it.
    case soft
}

/// What ``MediaCache/revalidate(_:force:)`` did.
public enum RevalidateStatus: String, Sendable {
    /// The origin sent a new body; it replaced the cached one.
    case updated
    /// 304: the cached bytes stand and their freshness was renewed.
    case notModified = "not-modified"
    /// See ``RevalidateResult/error`` and ``RevalidateResult/errorCode``.
    case failed
    /// A partial, video or composite entry; nothing was fetched.
    case unsupported
}

public struct RevalidateResult: Sendable {
    public let status: RevalidateStatus
    public let cacheKey: String
    /// The entry as it now stands, for `.updated` and `.notModified`.
    public let entry: CacheEntry?
    /// Why it failed, for `.failed`.
    public let error: String?
    /// `ENTRY_NOT_FOUND`, `NO_SOURCE_URL`, `REQUEST_SUPPRESSED`, ... for `.failed`.
    public let errorCode: String?
    /// `partial`, `video`, `composite` or `member`, for `.unsupported`.
    public let reason: String?
}

public struct CacheEvent: Sendable {
    public let type: EventType
    public let cacheKey: String
    public let sizeBytes: Int64
    public let percent: Double
    /// Bytes received so far. Populated on `.downloadProgress` events
    /// from the streaming chunk path; `0` on non-download events.
    public let bytesReceived: Int64
    /// Total bytes (Content-Length). `0` = unknown - chunked transfer
    /// encoding or a server that omitted Content-Length.
    public let totalBytes: Int64
    /// Merged cached byte ranges at emit time. Populated only on `.cacheProgress`
    /// events whose subscription opted in (see `onForCacheKey(wantsRanges:)` /
    /// `onCacheProgress`); empty otherwise. Lets a buffer bar render straight
    /// from the payload without a `bufferedRanges(for:)` round-trip.
    public let ranges: [MediaCache.ByteRange]
    /// Why, where the core has something to say: the failure discriminant on
    /// the negative-cache events, the cause on an eviction. `nil` elsewhere.
    public let reason: String?
    /// Negative-cache payload (`.fetchSuppressed`, `.failureRemembered`,
    /// `.failureCleared`); `0` on every other event type. `httpStatus` is 0
    /// for a transport failure - there was no response to read a status from
    /// - and `suppressUntil` is 0 while a failure is still only counting
    /// towards its status's `after` threshold, so nothing is suppressed yet.
    public let httpStatus: Int
    public let consecutiveFailures: Int
    public let suppressUntil: Int64

    public init(
        type: EventType,
        cacheKey: String,
        sizeBytes: Int64,
        percent: Double,
        bytesReceived: Int64 = 0,
        totalBytes: Int64 = 0,
        ranges: [MediaCache.ByteRange] = [],
        reason: String? = nil,
        httpStatus: Int = 0,
        consecutiveFailures: Int = 0,
        suppressUntil: Int64 = 0
    ) {
        self.type = type
        self.cacheKey = cacheKey
        self.sizeBytes = sizeBytes
        self.percent = percent
        self.bytesReceived = bytesReceived
        self.totalBytes = totalBytes
        self.ranges = ranges
        self.reason = reason
        self.httpStatus = httpStatus
        self.consecutiveFailures = consecutiveFailures
        self.suppressUntil = suppressUntil
    }
}

public typealias Cancellable = @Sendable () -> Void

// `Handle` and its supporting types (`HandleState`, `HandleStatus`,
// `SubscribeOptions`) live in `Handle.swift`.

/// Errors thrown by async MediaCache APIs.
public enum MediaCacheError: Error, Sendable {
    /// `once()` did not receive an event of the requested type within `timeoutMs`.
    case timeout(eventType: EventType, timeoutMs: Int)
    /// `get()` with `.cacheOnly` found nothing cached. Parity with the JS
    /// core's `CacheOnlyMissError` - the strategy never attempts the network,
    /// so a miss is a terminal failure, not a `nil` success.
    case cacheOnlyMiss(cacheKey: String, message: String)
    /// `get()` failed: the download failed (transport error or non-2xx) and
    /// nothing servable was cached. `message` carries the real cause reported
    /// by the C++ core.
    case getFailed(message: String)
    /// `get()` was answered from a remembered failure and **no request was
    /// made** - see ``NegativeCacheConfig``. Distinct from ``getFailed(message:)`` on
    /// purpose: nothing was attempted, so retrying immediately will be
    /// suppressed too. ``MediaCache/getFailure(_:)`` has the detail, including
    /// when the asset will next be probed; ``MediaCache/clearFailure(_:)`` is
    /// the escape hatch behind a "try again" button.
    case suppressed(cacheKey: String, message: String)
}

// `LocalizedError` so `error.localizedDescription` surfaces the underlying
// C++ message (e.g. the HTTP status) instead of a generic
// "operation couldn't be completed (…error N.)" string. Consumers such as
// the Capacitor bridge inspect the description to detect 403s and re-mint a
// signed URL, so the message must survive `localizedDescription`.
extension MediaCacheError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case let .timeout(eventType, timeoutMs):
            return "Timed out waiting for \(eventType) after \(timeoutMs)ms"
        case let .cacheOnlyMiss(cacheKey, message):
            return message.isEmpty ? "cache-only miss for \(cacheKey)" : message
        case let .getFailed(message):
            return message.isEmpty ? "get failed" : message
        case let .suppressed(cacheKey, message):
            return message.isEmpty ? "\(cacheKey) is suppressed; no request was made" : message
        }
    }
}

// MARK: - MediaCache

/// Thread-safe media cache backed by a C++ core with disk-backed range storage,
/// priority download queue, and configurable eviction.
public final class MediaCache: @unchecked Sendable {
    private let native: MCNativeCache
    /// This SDK's own diagnostics, at the level and sink the config asked for.
    /// The resource-loader delegate and the HLS proxy log through the same
    /// instance, so playback behaviour and core behaviour interleave in one
    /// stream rather than arriving in two places.
    public let log: MediaCacheLog
    private let lock = NSLock()
    private var activeCancellables: [Int: MCCancellable] = [:]
    private var nextCancelId = 0
    /// Guards ``destroy()`` so the second call is a no-op. Under `lock`.
    private var destroyed = false
    /// `storage.src_unavailable` is logged once per cache. Under `lock`.
    private var warnedSrcUnavailable = false
    /// What ``registerRangeDataSource(name:options:keyFor:)`` registered, by name. Under `lock`.
    private var rangeSourceRegistrations: [String: MediaCacheRangeDataSource] = [:]
    /// The cache-level strategy as the core resolved it - an unknown configured
    /// type reads back as `.cacheFirst`. Only the type: its options stay in the
    /// core, which applies them whenever a request names this type bare.
    public let strategy: CacheStrategy
    /// `didBecomeActive` observer driving foreground storage-pressure checks;
    /// non-nil only when `storagePressure.enabled`. Removed in `deinit`.
    private var storagePressureObserver: NSObjectProtocol?

    /// Subscription-driven native producer cadence (design §10). Fed by per-key
    /// `Handle.on(…, everyMs:)` and keyless `MediaCache.on(…, everyMs:)` for
    /// progress events; pushes resolved intervals to the native coalescer and
    /// relaxes them as observers leave. See ``registerProgressCadence(_:key:everyMs:)``.
    private let progressCadence: ProgressCadence

    /// Build the cadence aggregator bound to `native`. The push/clear closures
    /// retain `native` (already owned by this cache), so no retain cycle back to
    /// `self`. `minBytes` is always `-1` (inherit) - only `everyMs` retunes the
    /// producer (design refinement A); `deltaBytes` stays a pure JS/consumer filter.
    private static func makeProgressCadence(native: MCNativeCache) -> ProgressCadence {
        ProgressCadence(
            push: { kind, cacheKey, intervalMs in
                native.setProgressCadence(kind, cacheKey: cacheKey, intervalMs: intervalMs, minBytes: -1)
            },
            clear: { kind, cacheKey in
                native.clearProgressCadence(kind, cacheKey: cacheKey)
            }
        )
    }

    /// Creates a cache instance with a URLSession-based HTTP backend.
    public init(config: CacheConfig = CacheConfig()) {
        // Null here is meaningful: it tells the core to write to the unified log
        // itself rather than call back into Swift for every record.
        let sink = config.logger
        let logHandler: MCLogHandler? = sink.map { sink in
            { level, event, context in
                sink.log(
                    level: LogLevel(rawValue: Int(level)) ?? .info,
                    event: event,
                    context: context
                )
            }
        }
        let instanceLog = MediaCacheLog(
            sink: sink ?? OSLogMediaCacheLogger(),
            threshold: config.logLevel,
            redactUrls: config.redactUrls
        )
        log = instanceLog

        var evictionType: Int32 = 2  // Decay default
        var decayHalfLifeMs: Int64 = 604_800_000
        var sizeWeight: Double = 0.0
        var ageWeight: Double = 0.0
        var customPolicyHandle: UnsafeMutableRawPointer? = nil

        if let nativeCustom = config.evictionPolicy as? NativeCustomEvictionPolicy {
            customPolicyHandle = nativeCustom.createNativeHandle()
            if customPolicyHandle == nil {
                // Silently falling back to Decay means an app that wrote an
                // eviction policy watches the wrong entries disappear and has
                // no way to tell its policy never ran.
                instanceLog.warn(LogEvents.configOptionDowngraded, [
                    LogFields.field: "evictionPolicy",
                    LogFields.reason: "custom_policy_not_registered",
                ])
            }
        } else if let builtIn = config.evictionPolicy as? BuiltInEvictionPolicyProtocol {
            evictionType = builtIn.nativeType
            decayHalfLifeMs = builtIn.decayHalfLifeMs
            sizeWeight = builtIn.sizeWeight
            ageWeight = builtIn.ageWeight
        }

        // Create fresh C++ plugin instances via the factory registry.
        // Ownership of each NSValue's pointer is transferred into MCNativeCache,
        // which moves it into the C++ config and frees the handle.
        var pluginHandles: [NSValue] = []
        for plugin in config.plugins {
            if let h = plugin.createNativeHandle() {
                pluginHandles.append(NSValue(pointer: h))
            } else {
                instanceLog.warn(LogEvents.configOptionDowngraded, [
                    LogFields.field: "plugins",
                    LogFields.plugin: plugin.type,
                    LogFields.reason: "factory_not_registered",
                ])
            }
        }

        // Adapter scalar maps cross the bridge as JSON (only scalars survive;
        // the C++ side flattens via scalarConfigFromJson). nil map → nil string.
        func adapterConfigJson(_ field: String, _ map: [String: Any]?) -> String? {
            guard let map, !map.isEmpty else { return nil }
            guard let data = try? JSONSerialization.data(withJSONObject: map) else {
                // The adapter is still installed, just with none of its
                // settings - a SQLite adapter pointed at a path it will now
                // ignore, for instance.
                instanceLog.warn(LogEvents.configOptionDowngraded, [
                    LogFields.field: field,
                    LogFields.reason: "config_not_serializable",
                ])
                return nil
            }
            return String(data: data, encoding: .utf8)
        }

        // Index write cadence + coherence (and the storage-pressure group)
        // cross the bridge as one small JSON doc parsed by the shared C++
        // config parser (index-persistence §5 / storage-pressure §2.1).
        var indexTuning: [String: Any] = [:]
        if let p = config.indexPersistence {
            indexTuning["indexPersistence"] = [
                "mode": p.mode,
                "debounceMs": p.debounceMs,
                "maxDelayMs": p.maxDelayMs,
                "maxBatch": p.maxBatch,
            ]
        }
        if let c = config.indexCoherence {
            indexTuning["indexCoherence"] = [
                "shared": c.shared,
                "readThrough": c.readThrough,
                "staleMs": c.staleMs,
            ]
        }
        // stale-if-error rides the same shared-parser JSON doc - the C++
        // parseMediaCacheConfigJson understands `staleIfError` natively.
        if let sie = config.staleIfError {
            indexTuning["staleIfError"] = sie
        }
        if let cap = config.maxInMemoryBodyBytes {
            indexTuning["maxInMemoryBodyBytes"] = cap
        }
        if let sp = config.storagePressure, sp.enabled {
            indexTuning["storagePressure"] = [
                "enabled": true,
                "thresholdBytes": sp.thresholdBytes,
                "targetFreeBytes": sp.targetFreeBytes,
                "minBudgetBytes": sp.minBudgetBytes,
                "aggressiveness": sp.aggressiveness,
                "cooldownMs": sp.cooldownMs,
            ]
        }
        // Always sent, not gated on being non-default: the C ABI struct carries
        // its own idea of the sync defaults, and this doc is parsed after it, so
        // omitting the group would let the two disagree silently.
        indexTuning["sync"] = [
            "onStartup": config.sync.onStartup,
            "periodic": config.sync.periodic,
            "intervalMs": config.sync.intervalMs,
            "removeOrphanedFiles": config.sync.removeOrphanedFiles,
        ]
        var indexTuningJson: String?
        if !indexTuning.isEmpty {
            indexTuningJson = (try? JSONSerialization.data(withJSONObject: indexTuning))
                .flatMap { String(data: $0, encoding: .utf8) }
            if indexTuningJson == nil {
                // Everything in this document is a tuning knob the cache runs
                // without, so it degrades rather than fails - but silently
                // ignoring an explicit storagePressure or staleIfError setting
                // is the kind of thing that gets diagnosed as "it doesn't work".
                instanceLog.warn(LogEvents.configOptionDowngraded, [
                    LogFields.field: "indexTuning",
                    LogFields.reason: "config_not_serializable",
                ])
            }
        }

        native = MCNativeCache(
            basePath: config.basePath,
            maxSizeBytes: config.maxSizeBytes,
            strategy: config.strategy.type,
            strategyConfigJson: config.strategy.configJson,
            strategiesJson: config.strategies.isEmpty
                ? nil : CacheStrategy.jsonString(config.strategies.map(\.descriptorJsonObject)),
            ttl: config.ttl ?? -1,
            maxConcurrentDownloads: Int32(config.maxConcurrentDownloads),
            cleanupIntervalMs: config.cleanupIntervalMs,
            downloadProgressIntervalMs: Int32(config.downloadProgressIntervalMs),
            downloadProgressMinBytes: config.downloadProgressMinBytes,
            cacheProgressIntervalMs: Int32(config.cacheProgressIntervalMs),
            cacheProgressMinBytes: config.cacheProgressMinBytes,
            logLevel: Int32(config.logLevel.rawValue),
            logHandler: logHandler,
            forwardTrace: config.forwardTrace,
            redactUrls: config.redactUrls,
            retryConfigJson: config.retry?.toJsonString(),
            evictionPolicy: evictionType,
            decayHalfLifeMs: decayHalfLifeMs,
            sizeWeight: sizeWeight,
            ageWeight: ageWeight,
            customEvictionPolicy: customPolicyHandle,
            proactiveSweepEnabled: config.proactiveSweep.enabled,
            proactiveSweepTargetPct: config.proactiveSweep.targetPercent,
            proactiveSweepIntervalHours: config.proactiveSweep.intervalHours,
            idleDecayEnabled: config.idleCacheDecay.enabled,
            idleDecayHalfLifeDays: config.idleCacheDecay.halfLifeDays,
            idleDecayMinBudgetBytes: config.idleCacheDecay.minBudgetBytes,
            idleDecaySweepIntervalHours: config.idleCacheDecay.sweepIntervalHours,
            videoStorageMode: config.videoStorageMode.abiValue,
            videoEvictionMode: config.videoEvictionMode.abiValue,
            chunkSizeBytes: config.chunkSizeBytes,
            videoPrefetchBytes: config.videoPrefetch.prefetchBytes,
            videoPrefetchSeconds: config.videoPrefetch.prefetchSeconds,
            videoFetchAheadSeconds: config.videoPrefetch.fetchAheadSeconds,
            videoDownloadMode: config.videoPrefetch.downloadMode == .full ? 1 : 0,
            includeQueryString: config.includeQueryString,
            layout: config.layout,
            naming: config.naming,
            ignoreServerHeaders: config.ignoreServerHeaders,
            cookies: config.cookies,
            resolveSignedUrl: config.resolveSignedUrl.map { resolver in
                // The local rather than `self.log`: this closure outlives the
                // initializer and must not capture a half-built self.
                { (cacheKey: String) -> MCSignedUrlResult in
                    bridgeAsyncResolver(resolver, cacheKey: cacheKey, log: instanceLog)
                }
            },
            plugins: pluginHandles.isEmpty ? nil : pluginHandles,
            storageAdapterType: (config.storageAdapterType?.isEmpty == false) ? config.storageAdapterType : nil,
            storageAdapterConfigJson: adapterConfigJson("storageAdapterConfig", config.storageAdapterConfig),
            indexAdapterType: (config.indexAdapterType?.isEmpty == false) ? config.indexAdapterType : nil,
            indexAdapterConfigJson: adapterConfigJson("indexAdapterConfig", config.indexAdapterConfig),
            indexTuningJson: indexTuningJson,
            negativeCacheJson: config.negativeCache?.toJsonString(),
            connectTimeoutMs: config.timeouts?.connectMs ?? 0,
            stallTimeoutMs: config.timeouts?.stallMs ?? 0
        )
        self.strategy = CacheStrategy(type: native.strategy)
        progressCadence = MediaCache.makeProgressCadence(native: native)

        // Foreground checkpoint (storage-pressure design §5.1): iOS has no
        // low-storage broadcast, so run a poll-based check on every app
        // foreground. The check self-gates (enabled/threshold/cooldown), and
        // `deviceFreeBytes: -1` delegates the probe to the native provider.
        #if os(iOS) || os(tvOS)
        if config.storagePressure?.enabled == true {
            storagePressureObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.didBecomeActiveNotification,
                object: nil, queue: nil
            ) { [weak self] _ in
                DispatchQueue.global(qos: .utility).async {
                    self?.checkStoragePressure()
                }
            }
        }
        #endif
    }

    /// Creates a cache instance, spelled the way the other bindings spell it.
    ///
    /// Identical to ``init(config:)`` in every respect - Swift's construction is
    /// synchronous and stays that way. The argument label is dropped so the call
    /// reads `MediaCache.create(config)`, matching JS, Kotlin and Capacitor;
    /// `MediaCache(config:)` keeps its label and remains equally supported.
    public static func create(_ config: CacheConfig = CacheConfig()) -> MediaCache {
        MediaCache(config: config)
    }

    /// Wrap an existing `MCNativeCache` (which has adopted a C++ handle built by
    /// a framework bridge). The bridge keeps its rich ObjC++ config logic and
    /// transfers ownership of the native cache to MediaCacheKit, so all consumers
    /// (JSI fast path, imperative API, player) borrow one shared handle.
    /// - Parameter logSink: where this SDK's own records go. A bridge that
    ///   forwards the core's records to its host passes the same destination
    ///   here, so the host sees one stream rather than two thirds of one; with
    ///   nil they go to the unified log.
    init(adopting native: MCNativeCache,
         logSink: MediaCacheLogger? = nil) {
        self.native = native
        // The bridge configured logging from JSON that never passed through
        // `CacheConfig`, so the level and the redaction flag are read back off
        // the core rather than guessed.
        self.log = MediaCacheLog(
            sink: logSink ?? OSLogMediaCacheLogger(),
            threshold: LogLevel(rawValue: Int(native.logLevel)) ?? .warn,
            redactUrls: native.redactsUrls
        )
        self.strategy = CacheStrategy(type: native.strategy)
        self.progressCadence = MediaCache.makeProgressCadence(native: native)
    }

    /// Tear this instance down now rather than whenever ARC gets to it: cancel
    /// in-flight requests, drop the foreground observer, and flush coalesced
    /// index changes to the backing store. Calling it more than once does
    /// nothing after the first, and `deinit` calls it too, so a cache that is
    /// simply released still tears down the same way.
    ///
    /// The flush is the reason this exists. Left to `deinit`, the last index
    /// writes land whenever the final reference happens to go away, which is
    /// not a moment an app being backgrounded can schedule around -
    /// `applicationDidEnterBackground` is.
    ///
    /// The C++ core is freed when the last reference to this object goes away,
    /// so it is that release, not this call, that emits `lifecycle.destroyed`.
    public func destroy() {
        lock.lock()
        if destroyed {
            lock.unlock()
            return
        }
        destroyed = true
        let pending = activeCancellables
        activeCancellables.removeAll()
        let rangeSources = rangeSourceRegistrations
        rangeSourceRegistrations.removeAll()
        lock.unlock()

        // Outside the lock: a cancellation callback can re-enter the cache.
        for (_, cancel) in pending {
            cancel()
        }
        for (name, source) in rangeSources {
            MCRangeSourceBridge.unregisterDataSource(source, name: name)
            source.release()
        }

        if let observer = storagePressureObserver {
            NotificationCenter.default.removeObserver(observer)
            storagePressureObserver = nil
        }

        // Last, so the flush captures the state the cancellations left behind.
        native.flushIndex()
    }

    deinit {
        destroy()
    }

    // MARK: Get / Has

    /// Retrieve media through the cache using the given strategy.
    ///
    /// Returns immediately with a ``Handle`` - synchronous handle creation
    /// is cheap; the actual fetch runs on a background queue and is
    /// awaited via ``Handle/value``:
    ///
    /// ```swift
    /// let handle = cache.get(url)
    /// handle.on(.downloadProgress) { e in /* render progress */ }
    /// let media = try await handle.value     // CachedMedia? - playable URL is media?.src
    /// ```
    ///
    /// Mirrors the JS `cache.get()` shape - same return type role across
    /// every SDK (`Promise<CachedMedia>` in JS, `Handle` here).
    public func get(_ url: String, strategy: CacheStrategy? = nil, ttl: Int64? = nil) -> Handle {
        get(url, options: GetOptions(strategy: strategy, ttl: ttl))
    }

    public func get(_ url: URL, strategy: CacheStrategy? = nil, ttl: Int64? = nil) -> Handle {
        get(url.absoluteString, strategy: strategy, ttl: ttl)
    }

    /// Get with full options (cacheKey, ignoreServerHeaders, headers,
    /// tags, resolveSignedUrl). Returns a ``Handle``; await
    /// ``Handle/value`` to retrieve the resolved entry, or read
    /// ``Handle/state`` synchronously to inspect lifecycle.
    public func get(_ url: String, options: GetOptions) -> Handle {
        return makeHandle(url: url, options: options)
    }

    public func get(_ url: URL, options: GetOptions) -> Handle {
        get(url.absoluteString, options: options)
    }

    /// Is there an entry for this URL or cache key?
    ///
    /// Accepts either: the argument is tried as a key first, then resolved as a
    /// URL, so passing the URL you called `get()` with is always correct.
    ///
    /// Existence only - an expired entry answers `true`, and so does a video
    /// with a single byte range cached. For "can I play this offline?" inspect
    /// the entry's coverage instead.
    public func has(_ urlOrCacheKey: String) -> Bool {
        native.has(urlOrCacheKey)
    }

    // MARK: Prefetch

    /// Warm the cache with N whole files, low priority, fire-and-forget. Each
    /// URL is fetched exactly like ``get(_:options:)-8n3jj`` (cache-first by default →
    /// **idempotent**, a no-op for already-fresh entries) at
    /// ``DownloadPriority/low`` unless the caller sets another priority
    /// explicitly. Returns immediately; failures never surface (fire-and-forget).
    ///
    /// - Single URL: `prefetch(url, options:)` - `options` are that URL's own
    ///   (a per-URL ``GetOptions/cacheKey`` is allowed).
    /// - Shared batch: `prefetch(urls, options:)` - `options` apply to every
    ///   URL. A ``GetOptions/cacheKey`` on shared options is **ignored** (it
    ///   would collide across URLs).
    /// - Per-item batch: `prefetch(items, shared:)` - each ``PrefetchItem``'s
    ///   `options` override `shared` (item wins per field; `tags` are unioned).
    ///   The only form that can set a per-URL `cacheKey`.
    public func prefetch(_ url: String, options: GetOptions = .init()) {
        prefetch([PrefetchItem(url, options: options)], shared: nil)
    }

    public func prefetch(_ url: URL, options: GetOptions = .init()) {
        prefetch(url.absoluteString, options: options)
    }

    public func prefetch(_ urls: [String], options: GetOptions = .init()) {
        prefetch(urls.map { PrefetchItem($0) }, shared: options)
    }

    public func prefetch(_ items: [PrefetchItem], shared: GetOptions? = nil) {
        let mcItems = items.map { item -> MCPrefetchItem in
            MCPrefetchItem(url: item.url,
                           options: item.options.map { makePrefetchMCOptions($0) })
        }
        native.prefetch(mcItems, shared: shared.map { makePrefetchMCOptions($0) })
    }

    /// Build the ObjC bridge options for a prefetch layer. Same as
    /// ``makeMCGetOptions(_:)`` but defaults the download priority to
    /// ``DownloadPriority/low`` (prefetch's natural background priority) unless
    /// the caller explicitly picked a non-default one.
    private func makePrefetchMCOptions(_ options: GetOptions) -> MCGetOptions {
        let mc = makeMCGetOptions(options)
        if options.priority == .normal {
            mc.priority = DownloadPriority.low.rawValue
        }
        return mc
    }

    /// Cache-level fetch-ahead default (`VideoPrefetchDefaults.bufferAheadMs`,
    /// ms). Exposed so the AVPlayer extension (different file, can't see the
    /// `private` native handle) can honor a cache-configured `fetchAheadSeconds`
    /// when a per-session override isn't supplied. `10000` = built-in default.
    internal var videoFetchAheadMsDefault: Int64 {
        native.fetchAheadMs()
    }

    // MARK: Internal - blocking native fetch

    /// Run the blocking `MCNativeCache.get(...)` and convert the result
    /// to ``CachedMedia``. Called from ``Handle`` on a background
    /// queue. Internal - the public surface is ``get(_:options:)-8n3jj``.
    ///
    /// Throws ``MediaCacheError/cacheOnlyMiss(cacheKey:message:)`` /
    /// ``MediaCacheError/getFailed(message:)`` when the C++ core reports a
    /// failure - aligns with the JS rejection contract ("response or throw").
    /// Returns `nil` only for soft misses (e.g. an unresolvable
    /// seconds-range window).
    /// `requestId` identifies this caller to the engine's cancel bookkeeping so
    /// that ``Handle/cancel()`` withdraws one caller rather than stopping a shared
    /// download. `0` = no identity, which is right for anything with no handle to
    /// cancel through: the fetch still holds the download up while it runs.
    internal func performBlockingGet(url: String, options: GetOptions,
                                     requestId: UInt64 = 0) throws -> CachedMedia? {
        let mcOpts = MCGetOptions()
        mcOpts.requestId = requestId
        mcOpts.strategy = options.strategy?.type
        mcOpts.strategyConfigJson = options.strategy?.configJson
        mcOpts.ttl = options.ttl ?? -1
        mcOpts.cacheKey = options.cacheKey
        mcOpts.ignoreServerHeaders = options.ignoreServerHeaders
        mcOpts.tags = options.tags
        mcOpts.headers = options.headers
        mcOpts.pinned = options.pinned
        if let iq = options.includeQueryString {
            mcOpts.includeQueryString = iq ? 1 : 0
        }
        mcOpts.retryConfigJson = options.retry?.toJsonString()
        mcOpts.negativeCacheJson = options.negativeCache?.toJsonString()
        mcOpts.connectTimeoutMs = options.timeouts?.connectMs ?? 0
        mcOpts.stallTimeoutMs = options.timeouts?.stallMs ?? 0
        mcOpts.maxInMemoryBodyBytes = options.maxInMemoryBodyBytes ?? 0
        mcOpts.priority = Int32(options.priority.rawValue)
        // Change-detection re-render stamp - the C++ core writes it onto the
        // entry via `applyRequestDefaultsToEntry` on every resolve (hit or
        // download), and the read side surfaces it (ETag → version → size).
        mcOpts.version = options.version

        if let resolver = options.resolveSignedUrl {
            let log = self.log
            mcOpts.resolveSignedUrl = { cacheKey in
                bridgeAsyncResolver(resolver, cacheKey: cacheKey, log: log)
            }
        }
        // Byte-range warm: route a partial fetch into the same entry. Mirrors
        // `makeMCGetOptions`; omitting this here silently dropped `get(range:)`
        // on iOS (the bytes never reached the C++ `getRange` path).
        if let range = options.range {
            mcOpts.fromBytes = range.lowerBound
            mcOpts.toBytes = range.upperBound
        }
        if let secs = options.rangeSeconds {
            mcOpts.fromSeconds = secs.lowerBound
            mcOpts.toSeconds = secs.upperBound
        }

        let r = native.get(url, options: mcOpts)

        // The C++ core reports failures on `GetResult.error` (download
        // failure, cache-only miss, range fetch failure). Surface the real
        // cause instead of collapsing it into a nil.
        if let message = r.error, !message.isEmpty {
            if message.hasPrefix("cache-only") {
                throw MediaCacheError.cacheOnlyMiss(cacheKey: r.cacheKey, message: message)
            }
            // The negative cache is the one failure that carries a stable code
            // rather than only a message, because "we did not even ask" is a
            // different thing for a caller to handle than "the request failed".
            if r.errorCode == "REQUEST_SUPPRESSED" {
                throw MediaCacheError.suppressed(cacheKey: r.cacheKey, message: message)
            }
            throw MediaCacheError.getFailed(message: message)
        }
        if r.uri.isEmpty && r.body == nil && !r.fromCache && r.sizeBytes == 0 {
            // Soft miss (no error) - e.g. an unresolvable seconds-range window.
            return nil
        }
        // `MCGetResult.uri` is the lower-level ObjC bridge name (mirrors
        // C++ `mediacache::GetResult.uri`); the Swift-public
        // `CachedMedia.src` uses the cross-platform field name.
        let cacheKey = r.cacheKey
        let inMemory = r.body != nil
        // A ranged result is a window into the entry, so only a whole-file
        // result can stand for "the body" when there is no file.
        let storedWithoutFile = r.uri.isEmpty && !inMemory && options.range == nil
            && options.rangeSeconds == nil
        var readStored: (@Sendable () -> Data?)?
        if storedWithoutFile {
            // Sized when read, not now: a revalidation can replace the body.
            readStored = { [weak self] in
                guard let native = self?.native else { return nil }
                let size = native.getTotalSize(cacheKey)
                if size <= 0 { return size == 0 ? Data() : nil }
                return native.readBlockingCacheKey(cacheKey, fromBytes: 0, toBytes: size, timeoutMs: 0)
            }
        }
        return CachedMedia(
            src: r.uri,
            fromCache: r.fromCache,
            fromFallback: r.fromFallback,
            sizeBytes: r.sizeBytes,
            cacheKey: cacheKey,
            body: r.body,
            readStored: readStored,
            onEmptySrcRead: { [weak self] in self?.warnSrcUnavailableOnce(cacheKey: cacheKey, inMemory: inMemory) }
        )
    }

    private func warnSrcUnavailableOnce(cacheKey: String, inMemory: Bool) {
        lock.lock()
        let first = !warnedSrcUnavailable
        warnedSrcUnavailable = true
        lock.unlock()
        guard first else { return }
        log.warn(LogEvents.storageSrcUnavailable, [
            LogFields.cacheKey: cacheKey,
            LogFields.reason: inMemory ? "network_only_in_memory" : "storage_not_file_backed",
            LogFields.message: inMemory
                ? "A network-only body is held in memory and iOS has no URL for it, "
                    + "so src is empty. Read it with data(), or use network-first to get a file."
                : "The storage adapter keeps no files and iOS has no URL for its bytes, "
                    + "so src is empty. Read them with data(), or configure a file-backed adapter.",
        ])
    }

    // MARK: Put

    /// Insert a fully-formed blob into the cache without going through the
    /// fetch path. Mirrors `MediaCache.put` on every other binding (web,
    /// Kotlin, Flutter, Capacitor, RN).
    ///
    /// - Parameters:
    ///   - url: Source URL. May be `nil` for URL-less puts; in that case
    ///     `options.cacheKey` is REQUIRED. URL-ful entries are refetched on
    ///     TTL expiry; URL-less entries are evicted without refetch.
    ///   - data: Bytes to store.
    ///   - options: Persistable request defaults written onto the entry.
    /// - Returns: Canonical cache key used to store the entry.
    /// - Throws: ``MediaCachePutError/missingCacheKey`` for URL-less puts
    ///   without a `cacheKey`.
    @discardableResult
    public func put(_ url: String?, data: Data, options: PutOptions = PutOptions()) throws -> String {
        if (url == nil || url?.isEmpty == true) && (options.cacheKey == nil || options.cacheKey?.isEmpty == true) {
            throw MediaCachePutError.missingCacheKey
        }
        let mcOpts = MCGetOptions()
        mcOpts.strategy = options.strategy.type
        mcOpts.strategyConfigJson = options.strategy.configJson
        mcOpts.ttl = options.ttl ?? -1
        mcOpts.cacheKey = options.cacheKey
        mcOpts.ignoreServerHeaders = options.ignoreServerHeaders
        mcOpts.tags = options.tags
        mcOpts.headers = options.headers
        mcOpts.pinned = options.pinned
        if let iq = options.includeQueryString {
            mcOpts.includeQueryString = iq ? 1 : 0
        }
        mcOpts.retryConfigJson = options.retry?.toJsonString()
        mcOpts.priority = Int32(options.priority.rawValue)
        mcOpts.prioritySet = 1
        mcOpts.credentials = options.credentials
        mcOpts.naming = options.naming
        mcOpts.filename = options.filename
        mcOpts.version = options.version
        guard let cacheKey = native.put(url, data: data, options: mcOpts) else {
            throw MediaCachePutError.nativePutFailed
        }
        return cacheKey
    }

    /// Convenience: put raw bytes from a contiguous buffer.
    @discardableResult
    public func put(_ url: String?, bytes: [UInt8], options: PutOptions = PutOptions()) throws -> String {
        try put(url, data: Data(bytes), options: options)
    }

    /// Variant of ``put(_:data:options:)`` that adopts an existing on-disk
    /// file rather than accepting bytes in memory. Hot-path optimisation
    /// for the "I just downloaded a video to disk and want to register it"
    /// use case - the bytes never enter user-space buffers (no read +
    /// re-write into the cache).
    ///
    /// - Parameters:
    ///   - url: Source URL. May be `nil` for URL-less puts; in that case
    ///     `options.cacheKey` is REQUIRED.
    ///   - srcPath: Absolute path to the source file. MUST live outside
    ///     the cache's storage tree.
    ///   - move: When `true`, uses `rename(2)` semantics (atomic on the
    ///     same filesystem; copy + unlink across filesystems). When
    ///     `false` (default), leaves the source in place and copies.
    ///   - options: Persistable request defaults. Default storage
    ///     filename is the basename of `srcPath` unless `options.filename`
    ///     is set.
    /// - Returns: Canonical cache key used to store the entry.
    /// - Throws: ``MediaCachePutError/missingCacheKey`` for URL-less puts
    ///   without a `cacheKey`; ``MediaCachePutError/nativePutFailed`` for
    ///   source missing/unreadable, source-inside-cache, or write errors.
    @discardableResult
    public func put(_ url: String?, filePath srcPath: String,
                    move: Bool = false,
                    options: PutOptions = PutOptions()) throws -> String {
        if (url == nil || url?.isEmpty == true) && (options.cacheKey == nil || options.cacheKey?.isEmpty == true) {
            throw MediaCachePutError.missingCacheKey
        }
        if srcPath.isEmpty {
            throw MediaCachePutError.nativePutFailed
        }
        let mcOpts = MCGetOptions()
        mcOpts.strategy = options.strategy.type
        mcOpts.strategyConfigJson = options.strategy.configJson
        mcOpts.ttl = options.ttl ?? -1
        mcOpts.cacheKey = options.cacheKey
        mcOpts.ignoreServerHeaders = options.ignoreServerHeaders
        mcOpts.tags = options.tags
        mcOpts.headers = options.headers
        mcOpts.pinned = options.pinned
        if let iq = options.includeQueryString {
            mcOpts.includeQueryString = iq ? 1 : 0
        }
        mcOpts.retryConfigJson = options.retry?.toJsonString()
        mcOpts.priority = Int32(options.priority.rawValue)
        mcOpts.prioritySet = 1
        mcOpts.credentials = options.credentials
        mcOpts.naming = options.naming
        mcOpts.filename = options.filename
        mcOpts.version = options.version
        guard let cacheKey = native.putFromPath(url, srcPath: srcPath, move: move, options: mcOpts) else {
            throw MediaCachePutError.nativePutFailed
        }
        return cacheKey
    }

    /// Returns `Data` backed directly by the cache's memory-mapped file storage (zero-copy).
    /// The mapping stays valid for the lifetime of the returned `Data`.
    /// Returns `nil` if the key is unknown, incomplete, or the file cannot be mapped.
    public func mappedData(forCacheKey cacheKey: String) -> Data? {
        native.mappedData(forCacheKey: cacheKey)
    }

    // MARK: Connectivity

    public func setOnline(_ online: Bool) {
        native.setOnline(online)
    }

    // MARK: Invalidation

    public func invalidate(_ cacheKey: String, mode: InvalidationMode = .hard) {
        native.invalidate(cacheKey, soft: mode == .soft)
    }

    /// Invalidate a known set of keys in one call, returning how many of them
    /// had an entry. The bytes go one file at a time, but the index rows drop
    /// together, so a reader never sees half a batch.
    @discardableResult
    public func invalidateMany(_ cacheKeys: [String], mode: InvalidationMode = .hard) -> Int {
        Int(native.invalidateMany(cacheKeys, soft: mode == .soft))
    }

    @discardableResult
    public func invalidateByTag(_ tag: String, mode: InvalidationMode = .hard) -> Int {
        Int(native.invalidate(byTag: tag, soft: mode == .soft))
    }

    public func clear() {
        native.clear()
    }

    // MARK: Revalidation

    /// Fetch the most recent version of a cached entry now, whatever its
    /// strategy or TTL. Sends the entry's ETag / Last-Modified unless `force`,
    /// so a 304 renews the entry and a 200 replaces it. Partial, video and
    /// composite entries come back `.unsupported`.
    ///
    /// Never throws: a failure is a `.failed` result. The old bytes are kept
    /// unless a new body broke off mid-download, which drops the entry as a
    /// failed `get()` refetch does.
    public func revalidate(_ cacheKey: String, force: Bool = false) async -> RevalidateResult {
        await withCheckedContinuation { (cont: CheckedContinuation<RevalidateResult, Never>) in
            nativeCalls.enqueue { [self] in
                cont.resume(returning: performRevalidate(cacheKey, force: force))
            }
        }
    }

    private func performRevalidate(_ cacheKey: String, force: Bool) -> RevalidateResult {
        let r = native.revalidate(cacheKey, force: force)
        let status: RevalidateStatus
        switch r.status {
        case .updated: status = .updated
        case .notModified: status = .notModified
        case .unsupported: status = .unsupported
        default: status = .failed
        }
        let settled = status == .updated || status == .notModified
        return RevalidateResult(
            status: status,
            cacheKey: r.cacheKey,
            entry: settled ? getEntry(for: r.cacheKey) : nil,
            error: r.error,
            errorCode: r.errorCode,
            reason: r.reason
        )
    }

    // MARK: Stats & Metrics

    public var stats: CacheStats {
        let s = native.stats()
        return CacheStats(
            totalSizeBytes: s.totalSizeBytes,
            maxSizeBytes: s.maxSizeBytes,
            entryCount: Int(s.entryCount),
            usagePercent: s.usagePercent,
            activeDownloads: Int(s.activeDownloads),
            queuedDownloads: Int(s.queuedDownloads)
        )
    }

    public var metrics: CacheMetrics {
        let m = native.metrics()
        return CacheMetrics(
            totalRequests: m.totalRequests,
            cacheHits: m.cacheHits,
            cacheMisses: m.cacheMisses,
            hitRate: m.hitRate,
            totalBytesDownloaded: m.totalBytesDownloaded,
            totalBytesServedFromCache: m.totalBytesServedFromCache,
            bandwidthSaved: m.bandwidthSaved,
            bandwidthSavedPercent: m.bandwidthSavedPercent,
            avgCacheLatencyMs: m.avgCacheLatencyMs,
            avgNetworkLatencyMs: m.avgNetworkLatencyMs,
            totalErrors: m.totalErrors,
            totalRetries: m.totalRetries,
            failedDownloads: m.failedDownloads,
            activeDownloads: Int(m.activeDownloads),
            queuedDownloads: Int(m.queuedDownloads),
            completedDownloads: Int(m.completedDownloads),
            suppressedRequests: m.suppressedRequests,
            activeFailures: m.activeFailures
        )
    }

    public func resetMetrics() {
        native.resetMetrics()
    }

    // MARK: Negative cache

    /// The negative cache's record for a URL or key, or `nil` if none is held.
    /// See ``NegativeCacheConfig``.
    public func getFailure(_ urlOrCacheKey: String) -> FailureRecord? {
        guard let json = native.failureJSON(for: urlOrCacheKey),
              let data = json.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(FailureRecord.self, from: data)
    }

    /// Forget the failure record for one URL or key, so the next request goes
    /// to the origin. Returns true if a record was held. This is what a "try
    /// again" button calls; a single request that should ignore the window
    /// without erasing the history wants `GetOptions(negativeCache:)` with
    /// `consult: false` instead.
    @discardableResult
    public func clearFailure(_ urlOrCacheKey: String) -> Bool {
        native.clearFailure(urlOrCacheKey)
    }

    /// Forget every failure record. Returns how many were dropped.
    @discardableResult
    public func clearFailures() -> Int {
        Int(native.clearFailures())
    }

    // MARK: Entries

    public var entries: [CacheEntry] {
        native.listAll().map { _entryFromObj($0) }
    }

    public func getEntry(for cacheKey: String) -> CacheEntry? {
        guard let obj = native.getEntry(cacheKey) else { return nil }
        return _entryFromObj(obj)
    }

    // MARK: Sync

    /// Reconcile the index against the disk, on the calling thread.
    ///
    /// Stricter than the automatic pass the cache runs at launch, which only
    /// repairs accounting: here the caller has picked the moment, so a row whose
    /// bytes are gone is taken at face value and dropped.
    ///
    /// - Parameter removeOrphans: whether to also reclaim files no index entry
    ///   claims. `nil` (the default) inherits ``SyncConfig/removeOrphanedFiles``,
    ///   which is not the same as `false` - an app that configured deletion
    ///   still gets it from a bare `sync()`.
    @discardableResult
    public func sync(removeOrphans: Bool? = nil) -> SyncResult {
        let r = native.sync(removeOrphans.map { NSNumber(value: $0) })
        return SyncResult(
            orphanedEntries: Int(r.orphanedEntries),
            orphanedFiles: Int(r.orphanedFiles),
            removedFiles: Int(r.removedFiles),
            repairedEntries: Int(r.repairedEntries)
        )
    }

    // MARK: Events

    /// Subscribe to cache events. Returns a cancellation closure that removes the listener.
    @discardableResult
    public func on(_ eventType: EventType, handler: @escaping @Sendable (CacheEvent) -> Void) -> Cancellable {
        return on(eventType, options: SubscribeOptions(), handler: handler)
    }

    /// Subscribe to cache events with client-side throttling. `options` applies
    /// the same `everyMs` / `deltaPercent` / `deltaBytes` OR-gate as
    /// ``Handle/on(_:options:handler:)`` - useful for high-frequency
    /// `.downloadProgress` / `.cacheProgress` streams. Returns a cancellation
    /// closure that removes the listener.
    @discardableResult
    public func on(
        _ eventType: EventType,
        options: SubscribeOptions,
        handler: @escaping @Sendable (CacheEvent) -> Void
    ) -> Cancellable {
        let throttled = makeThrottledListener(handler: handler, options: options,
                                              eventType: eventType)
        let cancel: MCCancellable = native.on(eventType.rawValue) { mcEvent in
            throttled(MediaCache.bridge(mcEvent))
        }

        lock.lock()
        let cancelId = nextCancelId
        nextCancelId += 1
        activeCancellables[cancelId] = cancel
        lock.unlock()

        // A keyless cache-level progress subscriber contributes a *global*
        // producer-cadence floor across every key (design §10.8-A). No-op for
        // non-progress types or when no `everyMs` was requested.
        let offCadence = registerProgressCadence(eventType, cacheKey: nil, everyMs: options.everyMs)

        return { [weak self] in
            offCadence()
            cancel()
            guard let self else { return }
            self.lock.lock()
            self.activeCancellables.removeValue(forKey: cancelId)
            self.lock.unlock()
        }
    }

    /// Register a subscriber's requested producer cadence for `eventType`
    /// (design §10). No-op (inert disposer) for non-progress event types or a
    /// non-positive `everyMs`. `key == nil` registers a global (keyless) floor;
    /// a cache key registers a per-key request. Returns a disposer that relaxes
    /// the native producer once the finest observer of that rate unsubscribes.
    /// `internal` so ``Handle/on(_:options:handler:)`` can register per-key.
    internal func registerProgressCadence(_ eventType: EventType, cacheKey: String?, everyMs: Int) -> @Sendable () -> Void {
        let kind: Int32
        switch eventType {
        case .downloadProgress: kind = 0
        case .cacheProgress: kind = 1
        default: return {}
        }
        return progressCadence.register(kind: kind, cacheKey: cacheKey, everyMs: everyMs)
    }

    public func onEntryRevalidated(handler: @escaping @Sendable (String, Int64) -> Void) -> Cancellable {
        on(.entryRevalidated) { event in
            handler(event.cacheKey, event.sizeBytes)
        }
    }

    /// Per-key event subscription. Fires only for events whose `cacheKey` matches.
    /// Backed by the C++ `EventEmitter`'s `Map<type, Map<key, listeners>>`
    /// index - emit fan-out is a single hash lookup, no key comparison runs
    /// in the hot path. Used by `Handle.on(_:handler:)`; can also be called
    /// directly when the caller already knows the cache key.
    @discardableResult
    public func onForCacheKey(
        _ eventType: EventType,
        cacheKey: String,
        wantsRanges: Bool = false,
        handler: @escaping @Sendable (CacheEvent) -> Void
    ) -> Cancellable {
        let cancel: MCCancellable = native.onForCacheKey(
            cacheKey, eventType: eventType.rawValue, wantsRanges: wantsRanges
        ) { mcEvent in
            handler(MediaCache.bridge(mcEvent))
        }
        lock.lock()
        let cancelId = nextCancelId
        nextCancelId += 1
        activeCancellables[cancelId] = cancel
        lock.unlock()
        return { [weak self] in
            cancel()
            guard let self else { return }
            self.lock.lock()
            self.activeCancellables.removeValue(forKey: cancelId)
            self.lock.unlock()
        }
    }

    /// Returns `true` when at least one cache-level OR per-key listener is
    /// registered for `(eventType, key)`. Producer-side gate - lets host
    /// code skip building expensive event payloads when nobody is watching.
    public func hasListeners(forCacheKey cacheKey: String, eventType: EventType) -> Bool {
        return native.hasListenersForCacheKey(cacheKey, eventType: eventType.rawValue)
    }

    /// Resolve the cache key for a `(url, options)` pair without dispatching
    /// a fetch. Useful when you want to attach `onForCacheKey` listeners *before*
    /// calling `get()` so a fast cache-hit can't fire events between the
    /// two calls.
    public func cacheKey(forUrl url: String, options: GetOptions = GetOptions()) -> String {
        // Only the fields that influence key resolution need to cross the
        // bridge - everything else (strategy, retry, headers, etc.) is
        // irrelevant to `resolveCacheKey()`.
        let mcOpts = MCGetOptions()
        mcOpts.cacheKey = options.cacheKey
        if let iq = options.includeQueryString {
            mcOpts.includeQueryString = iq ? 1 : 0
        }
        return native.cacheKey(forUrl: url, options: mcOpts)
    }

    /// Build a `Handle` without triggering a fetch. Useful when you want
    /// to attach per-key event listeners *before* another part of the
    /// app calls ``get(_:options:)-8n3jj`` for the same `(url, options)` -
    /// guarantees the listeners are armed before any synchronous
    /// `cacheHit` event fires.
    ///
    /// For most callers, the canonical entry point is
    /// ``get(_:options:)-8n3jj`` - its return value is already a `Handle`.
    /// Use this overload only when you explicitly want subscription
    /// without a fetch.
    public func handle(for url: String, options: GetOptions = GetOptions()) -> Handle {
        // Build a Handle whose internal task is the same blocking native
        // get - but for the "no fetch" case the caller can immediately
        // call `cancel()`, OR simply attach listeners and rely on the
        // cache's internal de-duplication (the in-flight download tracker
        // collapses two get()s for the same key into a single download).
        return makeHandle(url: url, options: options)
    }

    fileprivate static func bridge(_ mcEvent: MCCacheEvent) -> CacheEvent {
        let ranges = mcEvent.ranges.isEmpty
            ? []
            : mcEvent.ranges.map { ByteRange(fromBytes: $0.fromBytes, toBytes: $0.toBytes) }
        return CacheEvent(
            type: EventType(rawValue: Int32(mcEvent.type)) ?? .error,
            cacheKey: mcEvent.cacheKey,
            sizeBytes: mcEvent.sizeBytes,
            percent: mcEvent.percent,
            bytesReceived: mcEvent.bytesReceived,
            totalBytes: mcEvent.totalBytes,
            ranges: ranges,
            reason: mcEvent.reason,
            httpStatus: Int(mcEvent.httpStatus),
            consecutiveFailures: Int(mcEvent.consecutiveFailures),
            suppressUntil: mcEvent.suppressUntil
        )
    }

    /// Async companion to `on()`. Suspends until the next event of the given
    /// type is emitted, then returns it. If `timeoutMs` is provided and the
    /// event does not arrive in time, throws `MediaCacheError.timeout`. Also
    /// honours task cancellation - cancelling the calling task unsubscribes
    /// the listener and throws `CancellationError`.
    public func once(
        _ eventType: EventType,
        timeoutMs: Int? = nil
    ) async throws -> CacheEvent {
        let stream = AsyncStream<CacheEvent> { continuation in
            let cancel = self.on(eventType) { event in
                continuation.yield(event)
                continuation.finish()
            }
            continuation.onTermination = { _ in cancel() }
        }

        if let timeoutMs, timeoutMs > 0 {
            return try await withThrowingTaskGroup(of: CacheEvent.self) { group in
                group.addTask {
                    for await event in stream { return event }
                    throw CancellationError()
                }
                group.addTask {
                    try await Task.sleep(nanoseconds: UInt64(timeoutMs) * 1_000_000)
                    throw MediaCacheError.timeout(eventType: eventType, timeoutMs: timeoutMs)
                }
                defer { group.cancelAll() }
                return try await group.next()!
            }
        }

        for await event in stream { return event }
        throw CancellationError()
    }

    // MARK: Reactive SWR

    /// Returns an `AsyncStream` that yields `CachedMedia` values reactively.
    /// For SWR: yields the stale result immediately, then the fresh result
    /// when background revalidation completes. For other strategies: yields once.
    public func getStream(
        _ url: String,
        strategy: CacheStrategy? = nil,
        ttl: Int64? = nil
    ) -> AsyncThrowingStream<CachedMedia, Error> {
        getStream(url, options: GetOptions(strategy: strategy, ttl: ttl))
    }

    /// Returns an `AsyncThrowingStream` with full options support.
    ///
    /// The stream throws what `get` would have thrown. It used to finish
    /// normally on failure, which made a failed request indistinguishable from
    /// one that legitimately yielded nothing - `for await` would simply end and
    /// the caller would carry on as if the request had succeeded.
    public func getStream(_ url: String, options: GetOptions) -> AsyncThrowingStream<CachedMedia, Error> {
        AsyncThrowingStream { continuation in
            let handle = self.get(url, options: options)
            // Await the handle's value on a detached task - the
            // `AsyncStream` closure is synchronous, so we can't `await`
            // here directly.
            let urlCopy = url
            let stratIsSWR = options.strategy?.type == CacheStrategy.staleWhileRevalidate.type
            Task { [weak self] in
                guard let self else {
                    continuation.finish(); return
                }
                let media: CachedMedia?
                do {
                    media = try await handle.value
                } catch {
                    continuation.finish(throwing: error); return
                }
                // A nil result without a thrown error is a soft miss - nothing
                // cached and nothing to report. Finishing empty is the honest
                // answer there, and distinguishable from the throw above.
                guard let media else {
                    continuation.finish(); return
                }
                continuation.yield(media)

                if stratIsSWR {
                    let cacheKey = media.cacheKey
                    let cancel = self.on(.entryRevalidated) { [weak self] event in
                        guard event.cacheKey == cacheKey, let self else { return }
                        let cacheOnlyOpts = GetOptions(strategy: .cacheOnly)
                        Task { [weak self] in
                            guard let self else { return }
                            do {
                                if let fresh = try await self.get(urlCopy, options: cacheOnlyOpts).value {
                                    continuation.yield(fresh)
                                }
                            } catch {
                                // The stale value was already delivered and the
                                // stream stays open, so this is a missed refresh
                                // rather than a failure - reported, not thrown.
                                self.log.warn(LogEvents.revalidateFailed, [
                                    LogFields.cacheKey: cacheKey,
                                    LogFields.reason: "post_revalidate_read_failed",
                                    LogFields.error: String(describing: error),
                                ])
                            }
                        }
                    }
                    continuation.onTermination = { _ in cancel() }
                } else {
                    continuation.finish()
                }
            }
        }
    }

    /// Decodes a `UIImage` from a `CachedMedia` using zero-copy mmap when possible,
    /// falling back to file-based decoding otherwise.
    ///
    /// Useful with `getStream`:
    /// ```swift
    /// for await result in cache.getStream(url, strategy: .staleWhileRevalidate) {
    ///     imageView.image = cache.decodeImage(from: result)
    /// }
    /// ```
    #if canImport(UIKit)
    public func decodeImage(from result: CachedMedia) -> UIImage? {
        let cacheKey = result.cacheKey
        let bytes = result.body ?? mappedData(forCacheKey: cacheKey)
            ?? (result.rawSrc.isEmpty ? try? result.data() : nil)
        if let bytes, let image = UIImage(data: bytes) {
            return image
        }
        if let image = UIImage(contentsOfFile: result.rawSrc) { return image }
        // The bytes are cached and readable, they just are not an image. Either
        // the origin served something else - an error page under a 200 is the
        // classic - or the payload is truncated. Both look identical from the
        // outside: an image view that stays blank.
        log.warn(LogEvents.storageCorrupt, [
            LogFields.cacheKey: cacheKey,
            LogFields.reason: "image_decode_failed",
        ])
        return nil
    }
    #endif

    /// Binds a cache entry to a closure. Calls `onUpdate` immediately with the
    /// current result, and again whenever SWR background revalidation produces new data.
    /// Returns a cancellation closure - call it to stop updates.
    ///
    /// Works with any content type - images, video, audio, arbitrary files:
    /// ```swift
    /// let cancel = cache.bind(url: avatarURL) { result in
    ///     imageView.image = UIImage(contentsOfFile: result.src)
    /// }
    ///
    /// let cancel = cache.bind(url: videoURL, options: GetOptions(strategy: .staleWhileRevalidate, ttl: 3600)) { result in
    ///     player.replaceCurrentItem(with: AVPlayerItem(url: URL(fileURLWithPath: result.src)))
    /// }
    /// ```
    @discardableResult
    public func bind(
        url: String,
        options: GetOptions = GetOptions(strategy: .staleWhileRevalidate),
        onUpdate: @escaping @Sendable (CachedMedia) -> Void
    ) -> Cancellable {
        let handle = get(url, options: options)
        // Resolve the initial entry off the calling thread - `bind` is
        // a fire-and-forget convenience; callers receive the first
        // `onUpdate(...)` once the handle resolves.
        Task { [log] in
            do {
                if let media = try await handle.value {
                    onUpdate(media)
                }
            } catch {
                // `bind` has nowhere to return this to: the caller holds a
                // cancel closure, not a handle, so a failure here presents as
                // an `onUpdate` that simply never fires.
                log.warn(LogEvents.apiCallFailed, [
                    LogFields.method: "bind",
                    LogFields.url: url,
                    LogFields.error: String(describing: error),
                ])
            }
        }

        // SWR is the only strategy that produces follow-up updates via
        // `entryRevalidated`. For everything else, we're done.
        guard options.strategy?.type == CacheStrategy.staleWhileRevalidate.type else {
            return {}
        }

        let cacheKey = handle.cacheKey
        let urlCopy = url
        let cancel = on(.entryRevalidated) { [weak self] event in
            guard event.cacheKey == cacheKey, let self else { return }
            Task { [weak self] in
                guard let self else { return }
                let cacheOnlyOpts = GetOptions(strategy: .cacheOnly)
                do {
                    if let fresh = try await self.get(urlCopy, options: cacheOnlyOpts).value {
                        onUpdate(fresh)
                    }
                } catch {
                    // The binding survives and the stale value stands, so this
                    // is a missed refresh rather than a broken bind.
                    self.log.warn(LogEvents.revalidateFailed, [
                        LogFields.cacheKey: cacheKey,
                        LogFields.reason: "post_revalidate_read_failed",
                        LogFields.error: String(describing: error),
                    ])
                }
            }
        }
        return cancel
    }

    /// Convenience overload: `bind(url:strategy:ttl:onUpdate:)`.
    @discardableResult
    public func bind(
        url: String,
        strategy: CacheStrategy = .staleWhileRevalidate,
        ttl: Int64? = nil,
        onUpdate: @escaping @Sendable (CachedMedia) -> Void
    ) -> Cancellable {
        bind(url: url, options: GetOptions(strategy: strategy, ttl: ttl), onUpdate: onUpdate)
    }

    #if canImport(UIKit)
    /// Convenience: binds a cache entry to a `UIImageView` with zero-copy mmap decoding.
    /// Loads the image immediately and auto-updates if SWR revalidation produces new data.
    @discardableResult
    public func bind(
        _ imageView: UIImageView,
        url: String,
        options: GetOptions = GetOptions(strategy: .staleWhileRevalidate)
    ) -> Cancellable {
        bind(url: url, options: options) { [weak self, weak imageView] result in
            guard let self, let imageView else { return }
            if let image = self.decodeImage(from: result) {
                DispatchQueue.main.async { imageView.image = image }
            }
        }
    }

    /// Convenience overload: `bind(_:url:strategy:ttl:)`.
    @discardableResult
    public func bind(
        _ imageView: UIImageView,
        url: String,
        strategy: CacheStrategy = .staleWhileRevalidate,
        ttl: Int64? = nil
    ) -> Cancellable {
        bind(imageView, url: url, options: GetOptions(strategy: strategy, ttl: ttl))
    }
    #endif

    // MARK: Buffered Ranges

    public struct ByteRange: Sendable {
        public let fromBytes: Int64
        public let toBytes: Int64
        public var length: Int64 { toBytes - fromBytes }
    }

    public func bufferedRanges(for cacheKey: String) -> [ByteRange] {
        native.bufferedRanges(forCacheKey: cacheKey).map {
            ByteRange(fromBytes: $0.fromBytes, toBytes: $0.toBytes)
        }
    }

    /// Cache-progress snapshot delivered to ``onCacheProgress(for:handler:)`` -
    /// cached byte `ranges` plus totals, mirroring the web `cacheProgress`
    /// event so a buffer bar can be driven identically across platforms.
    public struct CacheProgress: Sendable {
        public let cacheKey: String
        public let cachedBytes: Int64
        public let totalSize: Int64
        /// 0–100.
        public let percent: Double
        public let ranges: [ByteRange]
    }

    /// Push subscription for **cache** progress on a streamed/cached `cacheKey`,
    /// enriched with the cached byte `ranges`. Built on the first-class,
    /// emit-side-coalesced core `.cacheProgress` event (no client polling): the
    /// core pushes cachedBytes (`bytesReceived`) + totalSize (`totalBytes`) as
    /// streamed bytes land, coalesced to `progressIntervalMs`. Each push pulls
    /// the current `ranges` (bounded by the coalescer) so a buffer bar can be
    /// driven without polling. Returns a cancellation closure.
    @discardableResult
    public func onCacheProgress(
        for cacheKey: String,
        handler: @escaping @Sendable (CacheProgress) -> Void
    ) -> Cancellable {
        return onForCacheKey(.cacheProgress, cacheKey: cacheKey, wantsRanges: true) { [weak self] event in
            guard let self else { return }
            // CacheProgress payload: bytesReceived = cachedBytes,
            // totalBytes = totalSize (0 = unknown → fall back to the entry).
            let cached = event.bytesReceived
            let total = event.totalBytes > 0
                ? event.totalBytes
                : (self.getEntry(for: cacheKey)?.totalSize ?? 0)
            // Ranges ride the payload (wantsRanges opt-in) - no round-trip.
            handler(CacheProgress(
                cacheKey: cacheKey,
                cachedBytes: cached,
                totalSize: total,
                percent: total > 0 ? (Double(cached) / Double(total)) * 100.0 : 0.0,
                ranges: event.ranges
            ))
        }
    }

    // MARK: Downloads

    public func enqueueDownload(cacheKey: String, url: String,
                                fromBytes: Int64 = -1, toBytes: Int64 = -1,
                                priority: DownloadPriority = .normal) {
        native.enqueueDownload(withCacheKey: cacheKey, url: url,
                               fromBytes: fromBytes, toBytes: toBytes,
                               priority: priority.rawValue)
    }

    /// Stop the download for `cacheKey` outright. The transfer is aborted and its
    /// partial bytes discarded even if other `get`s were sharing it, and those
    /// callers get a cancelled result - this is an imperative statement about the
    /// download. ``Handle/cancel()`` is the one that expresses a single caller's
    /// waning interest and leaves the download alone while others want it.
    public func cancelDownload(_ cacheKey: String) {
        native.cancelDownload(cacheKey)
    }

    /// The lane this cache's blocking `get`s run on. Process-wide by default - see
    /// ``NativeCallQueue`` for why the waiting is kept off `DispatchQueue.global()`.
    /// Settable so a test can watch a narrow lane instead of the real one.
    internal var nativeCalls: NativeCallQueue = .shared

    /// Withdraw one caller's interest, identified by the `requestId` its `get`
    /// carried, stopping the download only if nobody else is waiting on it.
    /// Backs ``Handle/cancel()``; see ``cancelDownload(_:)`` for the
    /// unconditional form.
    ///
    /// Public for host bridges that mint their own ids (see
    /// ``GetOptions/requestId``) - direct Swift callers should use
    /// ``Handle/cancel()``, which already carries the right id.
    public func cancelDownload(_ cacheKey: String, requestId: UInt64) {
        native.cancelDownload(cacheKey, requestId: requestId)
    }

    public func cancelAllDownloads() {
        native.cancelAllDownloads()
    }

    /// Re-prioritise an in-flight download. No-op when `cacheKey` has no
    /// active download. Safe to call from any thread; the C++ download
    /// queue serialises priority updates internally.
    public func setPriority(forCacheKey cacheKey: String, priority: DownloadPriority) {
        native.setPriority(cacheKey, priority: priority.rawValue)
    }

    /// Imperatively set a subscription-driven producer-cadence override
    /// (design §10). `kind` selects the stream (`0` = downloadProgress,
    /// `1` = cacheProgress); `cacheKey` is the cache key or `"*"` for a global floor;
    /// `intervalMs` / `minBytes` are the resolved values (`-1` inherits the
    /// configured default). Most callers should not call this directly - the
    /// `handle.on`/`cache.on` facades wire cadence automatically via the
    /// internal aggregator. Exposed for framework bridges (e.g. Capacitor) that
    /// own their own JS-side aggregator and push resolved values here.
    public func setProgressCadence(kind: Int, cacheKey: String, intervalMs: Int, minBytes: Int64 = -1) {
        native.setProgressCadence(Int32(kind), cacheKey: cacheKey,
                                  intervalMs: Int32(intervalMs), minBytes: minBytes)
    }

    /// Remove a cadence override set via ``setProgressCadence(kind:cacheKey:intervalMs:minBytes:)``;
    /// relaxes the producer back to the configured default.
    public func clearProgressCadence(kind: Int, cacheKey: String) {
        native.clearProgressCadence(Int32(kind), cacheKey: cacheKey)
    }

    // MARK: Streaming

    /// Read a byte range synchronously, blocking until data is available or timeout.
    /// Only the cache's bytes: a network-only session's are read with
    /// ``StreamingSession/read(fromBytes:toBytes:)``.
    public func readBlocking(cacheKey: String, fromBytes: Int64, toBytes: Int64) -> Data? {
        native.readBlockingCacheKey(cacheKey, fromBytes: fromBytes, toBytes: toBytes)
    }

    /// Read a byte range `[fromBytes, toBytes)` (toBytes EXCLUSIVE) from a cached key,
    /// spanning segments for chunked/segmented storage. Cross-platform-named
    /// counterpart of ``readBlocking(cacheKey:fromBytes:toBytes:)`` and the canonical way to
    /// read bytes written by a byte-range ``get(_:options:)-8n3jj`` (whose result
    /// `uri` is empty for segmented keys). Returns `nil` if the bytes are not
    /// fully present.
    public func readRange(cacheKey: String, fromBytes: Int64, toBytes: Int64) -> Data? {
        native.readBlockingCacheKey(cacheKey, fromBytes: fromBytes, toBytes: toBytes)
    }

    /// Create a streaming session for progressive download / playback, driven by
    /// a single ``StreamingSessionOptions`` bundle. Makes the streamed video a
    /// first-class cache entry that honours the same `ttl`/`tags`/`headers`/
    /// `priority`/`retry`/`resolveSignedUrl`/`pinned` options as
    /// ``get(_:options:)-8n3jj`` (via `options.request`), plus the streaming-only
    /// knobs (`downloadMode`/`prefetchBytes`/`prefetchSeconds`/`fetchAheadSeconds`/
    /// `videoStorageMode`/`videoEvictionMode`/`chunkSizeBytes`). The session's
    /// cache strategy is taken from `options.request.strategy`.
    public func createSession(cacheKey: String, url: String,
                              options: StreamingSessionOptions = .init()) -> StreamingSession {
        let ps: Int32 = options.downloadMode == .full ? 1 : 0
        return StreamingSession(native: native, cacheKey: cacheKey, url: url,
                                downloadMode: ps,
                                options: makeMCStreamingOptions(options))
    }

    /// Legacy convenience: create a streaming session from a download mode and an
    /// optional strategy, without the full option bundle. Retained for callers
    /// that only need the simple case; prefer ``createSession(cacheKey:url:options:)``.
    public func createSession(cacheKey: String, url: String,
                              downloadMode: VideoDownloadMode,
                              strategy: CacheStrategy? = nil) -> StreamingSession {
        let resolvedStrategy = strategy ?? self.strategy
        let ps: Int32 = downloadMode == .full ? 1 : 0
        return StreamingSession(native: native, cacheKey: cacheKey, url: url,
                                downloadMode: ps, cacheStrategy: resolvedStrategy)
    }

    /// `stream()` - the native counterpart of web `cache.stream()`. Creates a
    /// streaming session (registering `cacheKey` as a first-class cache entry and
    /// auto-warming the head from `options.prefetchBytes`/`prefetchSeconds`) and
    /// returns the ``StreamingSession`` handle. A thin, web-symmetric alias for
    /// ``createSession(cacheKey:url:options:)``. For feed warming without keeping a
    /// session open, prefer ``prefetchStream(_:options:)``.
    public func stream(cacheKey: String, url: String,
                       options: StreamingSessionOptions = .init()) -> StreamingSession {
        createSession(cacheKey: cacheKey, url: url, options: options)
    }

    /// Feed-style stream prefetch - the native analogue of web `cache.stream()`
    /// called without attaching a player. Registers `cacheKey` as a first-class cache
    /// entry (so the warmed bytes obey TTL/tags/eviction and the manifest is
    /// written) and warms just its head - `options.prefetchBytes` (preferred) or
    /// `options.prefetchSeconds` of the start - then forgets it. No session is
    /// kept open; a later ``createSession(cacheKey:url:options:)`` for the same key resumes from the
    /// cached head. Ideal for warming many near-viewport feed items cheaply.
    /// Url-first form: the cache key comes from `options.request.cacheKey`
    /// (falling back to the URL), matching `cache.get`/`prefetch` and the JS
    /// core `cache.prefetchStream(url, options)`.
    public func prefetchStream(_ url: String,
                               options: StreamingSessionOptions = .init()) {
        let cacheKey = options.request.cacheKey ?? url
        let mcOpts = makeMCStreamingOptions(options)
        // Adaptive (HLS/DASH) URLs warm the rendition the player's ABR cap
        // selects - parse `bitrate` to the native (preference, maxBitrate) wire
        // pair. No-op for progressive URLs (the core ignores it).
        let (preference, maxBitrate) = BitrateOption.parse(options.bitrate)
        native.prefetchStream(withCacheKey: cacheKey, url: url,
                              bytes: options.prefetchBytes,
                              seconds: options.prefetchSeconds,
                              options: mcOpts,
                              variantPreference: preference,
                              maxBitrate: maxBitrate)
    }

    /// Build the ObjC bridge options struct from the Swift `GetOptions`.
    /// Shared by `performBlockingGet`, `put`, and the streaming path (which
    /// layers the streaming-only fields on top via ``makeMCStreamingOptions``).
    internal func makeMCGetOptions(_ options: GetOptions) -> MCGetOptions {
        let mcOpts = MCGetOptions()
        mcOpts.strategy = options.strategy?.type
        mcOpts.strategyConfigJson = options.strategy?.configJson
        mcOpts.ttl = options.ttl ?? -1
        mcOpts.cacheKey = options.cacheKey
        mcOpts.ignoreServerHeaders = options.ignoreServerHeaders
        mcOpts.tags = options.tags
        mcOpts.headers = options.headers
        mcOpts.pinned = options.pinned
        if let iq = options.includeQueryString {
            mcOpts.includeQueryString = iq ? 1 : 0
        }
        mcOpts.retryConfigJson = options.retry?.toJsonString()
        mcOpts.negativeCacheJson = options.negativeCache?.toJsonString()
        mcOpts.connectTimeoutMs = options.timeouts?.connectMs ?? 0
        mcOpts.stallTimeoutMs = options.timeouts?.stallMs ?? 0
        mcOpts.maxInMemoryBodyBytes = options.maxInMemoryBodyBytes ?? 0
        mcOpts.priority = Int32(options.priority.rawValue)
        // Change-detection re-render stamp (parity with `performBlockingGet`);
        // carried through the streaming path too so a streamed entry re-stamps.
        mcOpts.version = options.version
        if let resolver = options.resolveSignedUrl {
            let log = self.log
            mcOpts.resolveSignedUrl = { cacheKey in
                bridgeAsyncResolver(resolver, cacheKey: cacheKey, log: log)
            }
        }
        if let range = options.range {
            mcOpts.fromBytes = range.lowerBound
            mcOpts.toBytes = range.upperBound
        }
        if let secs = options.rangeSeconds {
            mcOpts.fromSeconds = secs.lowerBound
            mcOpts.toSeconds = secs.upperBound
        }
        return mcOpts
    }

    /// Build the ObjC bridge options struct for a streaming session: the base
    /// per-request bundle plus the streaming-only knobs that live on
    /// ``StreamingSessionOptions``. A session has no entry to inherit a
    /// strategy from, so an unset one resolves to the cache default here.
    /// Puts `source` under `name`, or removes the name if nil, and returns the source it replaces.
    /// Once destroyed, nothing is put and `source` itself comes back, for the caller to undo.
    internal func swapRangeSourceRegistration(name: String, source: MediaCacheRangeDataSource?) -> MediaCacheRangeDataSource? {
        lock.lock()
        defer { lock.unlock() }
        if destroyed { return source }
        let previous = rangeSourceRegistrations[name]
        rangeSourceRegistrations[name] = source
        return previous
    }

    internal func rangeSourceRegistrationNames() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return Array(rangeSourceRegistrations.keys)
    }

    internal func makeMCStreamingOptions(_ options: StreamingSessionOptions) -> MCGetOptions {
        let mcOpts = makeMCGetOptions(options.request)
        if options.request.strategy == nil { mcOpts.strategy = self.strategy.type }
        mcOpts.prefetchBytes = options.prefetchBytes
        mcOpts.prefetchSeconds = options.prefetchSeconds
        mcOpts.videoStorageMode = options.videoStorageMode.abiValue
        mcOpts.videoEvictionMode = options.videoEvictionMode.abiValue
        mcOpts.chunkSizeBytes = options.chunkSizeBytes
        mcOpts.fetchAheadSeconds = options.fetchAheadSeconds
        return mcOpts
    }

    // MARK: Sweep & Activity

    /// Flush coalesced index changes to the backing store now - the explicit
    /// lifecycle durability point (index-persistence design §5.6). Call from
    /// `applicationDidEnterBackground`; clean shutdown already flushes on
    /// deinit/destroy.
    public func flushIndex() {
        native.flushIndex()
    }

    /// Reset the idle decay timer. Called automatically on cache operations.
    public func markActive() {
        native.markActive()
    }

    /// Run a proactive sweep on demand, reclaiming down to
    /// `ProactiveSweepConfig.targetPercent` of the budget (default 50%).
    /// Returns the number of entries evicted. Runs regardless of the
    /// `enabled` flag - that only gates the automatic background timer.
    @discardableResult
    public func runProactiveSweep() -> Int {
        Int(native.runProactiveSweep())
    }

    /// Run an idle decay sweep on demand. Returns number of entries evicted.
    @discardableResult
    public func runIdleSweep() -> Int {
        Int(native.runIdleSweep())
    }

    /// Run both proactive and idle sweeps. Used by background tasks.
    @discardableResult
    public func runBackgroundSweep() -> Int {
        Int(native.runBackgroundSweep())
    }

    /// Push a storage-pressure check (storage-pressure design §2.2).
    ///
    /// - Parameters:
    ///   - deviceFreeBytes: free space on the volume holding the cache, or a
    ///     negative value (default) to let the native layer measure it via
    ///     `volumeAvailableCapacityForImportantUsage`.
    ///   - signalled: `true` when the host has its own authoritative
    ///     low-storage signal - bypasses the configured `thresholdBytes` gate
    ///     (deficit math, aggressiveness caps, and cooldown still apply).
    /// - Returns: bytes evicted. Always `0` unless
    ///   ``CacheConfig/storagePressure`` is enabled.
    @discardableResult
    public func checkStoragePressure(deviceFreeBytes: Int64 = -1,
                                     signalled: Bool = false) -> Int64 {
        native.checkStoragePressure(deviceFreeBytes, signalled: signalled)
    }

    public func pin(_ cacheKey: String) {
        native.pin(cacheKey)
    }

    public func unpin(_ cacheKey: String) {
        native.unpin(cacheKey)
    }

    /// Change what unit an existing video evicts by.
    ///
    /// Returns `false` when the entry cannot honour it: a video stored as one
    /// whole file has no chunks to reclaim, so `.chunk` eviction is refused
    /// rather than silently recorded and never acted on. Decide the shape at
    /// stream time if you need chunk eviction.
    @discardableResult
    public func setVideoEvictionMode(_ cacheKey: String, mode: VideoShape) -> Bool {
        native.setVideoEvictionMode(cacheKey, mode: mode.abiValue)
    }

    public func listChunks(_ cacheKey: String) -> [CacheEntry] {
        native.listChunks(cacheKey).map { _entryFromObj($0) }
    }

    /// Register a BGProcessingTask for background sweeps (iOS 13+).
    /// Call once per cache instance, typically in `application(_:didFinishLaunchingWithOptions:)`.
    /// The app's Info.plist must include `dev.mediacache.sweep` in
    /// `BGTaskSchedulerPermittedIdentifiers`.
    /// Multiple caches can register; the single BGTask will sweep all of them.
    public static func registerBackgroundSweep(config: CacheConfig) {
        guard config.proactiveSweep.enabled || config.idleCacheDecay.enabled
                || config.storagePressure?.enabled == true else { return }
        _sweepConfigRegistry[config.basePath] = config
        #if os(iOS) || os(tvOS)
        if #available(iOS 13.0, tvOS 13.0, *) {
            if !_sweepTaskRegistered {
                _sweepTaskRegistered = true
                BGTaskScheduler.shared.register(
                    forTaskWithIdentifier: _sweepTaskIdentifier, using: nil
                ) { task in
                    guard let task = task as? BGProcessingTask else {
                        // Returning without completing leaves the system
                        // waiting on us and counts against future scheduling.
                        _sweepLog().warn(LogEvents.apiCallFailed, [
                            LogFields.method: "backgroundSweep",
                            LogFields.reason: "unexpected_task_type",
                        ])
                        task.setTaskCompleted(success: false)
                        return
                    }
                    let configs = _sweepConfigRegistry
                    guard !configs.isEmpty else {
                        task.setTaskCompleted(success: false)
                        return
                    }
                    for (_, cfg) in configs {
                        let cache = MediaCache(config: cfg)
                        cache.runBackgroundSweep()
                        // App-suspended storage-pressure coverage (§5.3): the
                        // check self-gates on enabled/threshold/cooldown.
                        if cfg.storagePressure?.enabled == true {
                            cache.checkStoragePressure()
                        }
                    }
                    task.setTaskCompleted(success: true)
                    _scheduleNextSweep()
                }
            }
            _scheduleNextSweep()
        }
        #endif
    }

    /// Unregister a cache from background sweeps.
    public static func unregisterBackgroundSweep(basePath: String) {
        _sweepConfigRegistry.removeValue(forKey: basePath)
    }

    // MARK: Native Access

    /// The underlying Obj-C++ wrapper for advanced interop (e.g. `CacheResourceLoaderDelegate`).
    public var nativeWrapper: MCNativeCache { native }

    /// Whether this cache has a connectivity observer (retry-on-reconnect enabled).
    public var hasConnectivityObserver: Bool { native.hasConnectivityObserver() }
}

// MARK: - StreamingSession

/// Wraps an `MCStreamingSession` handle for range-request-driven playback.
public final class StreamingSession: @unchecked Sendable {
    private let nativeCache: MCNativeCache
    private let session: MCStreamingSession
    public let cacheKey: String

    init(native: MCNativeCache, cacheKey: String, url: String,
         downloadMode: Int32 = 0, cacheStrategy: CacheStrategy = .cacheFirst) {
        self.nativeCache = native
        self.cacheKey = cacheKey
        self.session = native.createSession(withCacheKey: cacheKey, url: url,
                                            downloadMode: downloadMode,
                                            cacheStrategy: cacheStrategy.type)
    }

    /// Options-aware initializer - threads the full per-request bundle into the
    /// native session. The cache strategy is carried inside `options`.
    init(native: MCNativeCache, cacheKey: String, url: String,
         downloadMode: Int32, options: MCGetOptions) {
        self.nativeCache = native
        self.cacheKey = cacheKey
        self.session = native.createSession(withCacheKey: cacheKey, url: url,
                                            downloadMode: downloadMode,
                                            cacheStrategy: options.strategy,
                                            options: options)
    }

    public func requestRange(fromBytes: Int64, toBytes: Int64) {
        session.requestRange(from: fromBytes, to: toBytes)
    }

    public func playerIdle() {
        session.playerIdle()
    }

    /// Reads what this session streams, waiting for the bytes to land. A
    /// network-only session's bytes live only in its memory buffer, so they
    /// are read here and never by ``MediaCache/readBlocking(cacheKey:fromBytes:toBytes:)``.
    public func read(fromBytes: Int64, toBytes: Int64) -> Data? {
        nativeCache.readBlockingSession(session, fromBytes: fromBytes, toBytes: toBytes)
    }

    /// The resource size this session knows, -1 while unknown.
    public var totalSize: Int64 { session.totalSize() }
}

// MARK: - Composite members

/// One member of a composite entry (Swift mirror of `MCCompositeMemberInfo` /
/// C++ `MemberInfo`).
public struct CompositeMemberInfo: Sendable {
    public let id: String
    public let offset: Int64
    public let length: Int64
    /// `true` when the parent's byte coverage fully spans this member's slot.
    public let present: Bool
}

/// Fluent handle for the members of one composite entry (`one cache entry per
/// video`). Mirrors the web `cache.composite(parent).members()` shape - sub-
/// resources are id-addressed and stored under a single `parentCacheKey`.
public struct CompositeEntry {
    let native: MCNativeCache
    public let parentCacheKey: String

    /// Persist a member's bytes. `ttl` in seconds; `-1` = inherit cache default.
    public func write(memberId: String, data: Data, ttl: Int64 = -1) {
        native.compositeWriteMember(parentCacheKey, memberId: memberId, data: data, ttlSec: ttl)
    }

    /// Member bytes, or `nil` if unknown / not fully present.
    public func read(memberId: String) -> Data? {
        native.compositeReadMember(parentCacheKey, memberId: memberId)
    }

    public func has(memberId: String) -> Bool {
        native.compositeHasMember(parentCacheKey, memberId: memberId)
    }

    public func list() -> [CompositeMemberInfo] {
        native.compositeListMembers(parentCacheKey).map {
            CompositeMemberInfo(id: $0.memberId, offset: $0.offset,
                                length: $0.len, present: $0.present)
        }
    }

    public func evict(memberId: String) {
        native.compositeEvictMember(parentCacheKey, memberId: memberId)
    }

    // MARK: Layer-1 offset chunks

    /// Low-level Layer-1: write `data` at a caller-chosen byte `offset` under the
    /// parent key (half-open slot `[offset, offset+data.count)`). Mirrors the web
    /// `cache.composite(parent).writeChunk(offset, data)`. Unlike id-addressed
    /// members, offsets are yours to choose - useful for tiled assets / model
    /// shards / any "one entry, many offset-addressed chunks" layout.
    public func writeChunk(offset: Int64, data: Data) {
        native.compositeWriteChunk(parentCacheKey, offset: offset, data: data)
    }

    /// Low-level Layer-1: non-blocking present-or-`nil` read of the
    /// `[offset, offset+length)` slot (does NOT wait for an in-flight streaming
    /// download). Mirrors the web `readChunk(offset, length)`.
    public func readChunk(offset: Int64, length: Int64) -> Data? {
        native.compositeReadChunk(parentCacheKey, offset: offset, length: length)
    }

    /// Low-level Layer-1: cached byte ranges (`[fromBytes, toBytes)`) under the parent
    /// key. Mirrors the web `ranges()`.
    public func ranges() -> [MediaCache.ByteRange] {
        native.compositeGetRanges(parentCacheKey).map {
            MediaCache.ByteRange(fromBytes: $0.fromBytes, toBytes: $0.toBytes)
        }
    }

    /// Low-level Layer-1: drop the bytes in the `[offset, offset+length)` slot
    /// (reclaims real disk in Segmented storage). Mirrors the web `evictChunk`.
    public func evictChunk(offset: Int64, length: Int64) {
        native.compositeEvictChunk(parentCacheKey, offset: offset, length: length)
    }

    /// The shared byte-range member-id convention ("<url>#<fromBytes>-<toBytes>").
    public static func byteRangeMemberId(forUrl url: String, fromBytes: Int64, toBytes: Int64) -> String {
        MCNativeCache.compositeByteRangeMemberId(forUrl: url, fromBytes: fromBytes, toBytes: toBytes)
    }
}

// MARK: - VideoMemberStore

/// Member class - drives per-class TTL. Mirrors C++ `mediacache::MemberKind`.
public enum MemberKind: Int32, Sendable {
    case manifest = 0
    case segment = 1
    case key = 2
}

/// Configuration for a per-video member store. Any TTL left `nil` inherits the
/// cache default; a `nil` `resolveSignedUrl` inherits the cache-level resolver.
public struct VideoMemberStoreConfig: Sendable {
    public var strategy: CacheStrategy
    public var manifestTtl: Int64?
    public var segmentTtl: Int64?
    public var keyTtl: Int64?
    public var headers: [String: String]
    public var includeQueryString: Bool
    /// Explicit composite parent identity (the "cache key"). `nil` → derive the
    /// parent key from the first manifest/segment URL (legacy). Non-nil → group
    /// distinct manifest/segment URLs under one video entry while the URLs are
    /// still used for fetches + member ids. Mirrors `GetOptions.cacheKey`.
    public var cacheKey: String?
    /// Adaptive members are always chunk-stored - the manifest has already split
    /// them into separate objects - so only the eviction unit is a choice here.
    /// `nil` inherits the cache-level ``CacheConfig/videoEvictionMode``.
    public var videoEvictionMode: VideoShape?
    /// `0` inherits the cache-level ``CacheConfig/chunkSizeBytes``.
    public var chunkSizeBytes: Int64
    /// "hls" | "dash" | nil (informational).
    public var format: String?
    public var resolveSignedUrl: SignedUrlResolver?
    // ── Parent-entry request defaults (mirror GetOptions) ──────────────
    // Applied to the single parent cache entry the first time a member lands,
    // so the video obeys the same TTL / tag / pin / priority / retry /
    // credentials rules as `get`. Same 3-tier inheritance (per-call > entry >
    // cache config).
    /// Parent-entry TTL in seconds; nil = inherit the cache default.
    public var ttl: Int64?
    /// Tags stamped on the parent entry.
    public var tags: [String]
    /// Pin the parent entry - survives eviction sweeps (offline downloads).
    public var pinned: Bool
    /// Download priority for the parent entry; nil = inherit.
    public var priority: DownloadPriority?
    /// Credentials mode ("include" | "omit" | "same-origin"); nil = inherit.
    public var credentials: String?
    /// Content version stamp on the parent entry (web `version`); nil = unset.
    public var version: String?
    /// Ignore server cache-control headers; nil = inherit.
    public var ignoreServerHeaders: Bool?
    /// Per-video retry override; nil = inherit the cache policy.
    public var retry: RetryConfig?
    /// Member-fetch transport timeouts; `nil` fields inherit ``CacheConfig/timeouts``.
    public var timeouts: TransportTimeouts?

    public init(
        strategy: CacheStrategy = .cacheFirst,
        manifestTtl: Int64? = nil,
        segmentTtl: Int64? = nil,
        keyTtl: Int64? = nil,
        headers: [String: String] = [:],
        includeQueryString: Bool = true,
        cacheKey: String? = nil,
        videoEvictionMode: VideoShape? = nil,
        chunkSizeBytes: Int64 = 0,
        format: String? = nil,
        resolveSignedUrl: SignedUrlResolver? = nil,
        ttl: Int64? = nil,
        tags: [String] = [],
        pinned: Bool = false,
        priority: DownloadPriority? = nil,
        credentials: String? = nil,
        version: String? = nil,
        ignoreServerHeaders: Bool? = nil,
        retry: RetryConfig? = nil,
        timeouts: TransportTimeouts? = nil
    ) {
        self.strategy = strategy
        self.manifestTtl = manifestTtl
        self.segmentTtl = segmentTtl
        self.keyTtl = keyTtl
        self.headers = headers
        self.includeQueryString = includeQueryString
        self.cacheKey = cacheKey
        self.videoEvictionMode = videoEvictionMode
        self.chunkSizeBytes = chunkSizeBytes
        self.format = format
        self.resolveSignedUrl = resolveSignedUrl
        self.ttl = ttl
        self.tags = tags
        self.pinned = pinned
        self.priority = priority
        self.credentials = credentials
        self.version = version
        self.ignoreServerHeaders = ignoreServerHeaders
        self.retry = retry
        self.timeouts = timeouts
    }

    /// The member store a video player opens for an HLS source, carrying the
    /// player's `request` onto the parent entry so the video obeys the same
    /// TTL / tag / pin / priority / retry / timeout rules as a progressive play
    /// with the same options. GetOptions' non-optional defaults (`.normal`
    /// priority, `false` ignoreServerHeaders) map to `nil` here, so they
    /// inherit rather than override. Mirrors Kotlin `VideoMemberStoreConfig.forPlayer`.
    public static func forPlayer(request: GetOptions?,
                                 strategy: CacheStrategy,
                                 format: String?,
                                 cacheKey: String?,
                                 videoEvictionMode: VideoShape?,
                                 chunkSizeBytes: Int64) -> VideoMemberStoreConfig {
        VideoMemberStoreConfig(
            strategy: strategy,
            headers: request?.headers ?? [:],
            includeQueryString: request?.includeQueryString ?? true,
            cacheKey: cacheKey,
            videoEvictionMode: videoEvictionMode,
            chunkSizeBytes: chunkSizeBytes,
            format: format,
            resolveSignedUrl: request?.resolveSignedUrl,
            ttl: request?.ttl,
            tags: request?.tags ?? [],
            pinned: request?.pinned ?? false,
            priority: request.flatMap { $0.priority == .normal ? nil : $0.priority },
            version: request?.version,
            ignoreServerHeaders: request?.ignoreServerHeaders == true ? true : nil,
            retry: request?.retry,
            timeouts: request?.timeouts)
    }
}

/// Error thrown by ``VideoMemberStore/fetchThrough(url:kind:range:)`` on a
/// cache-only miss or a network error. `status` is the HTTP status (0 = no
/// HTTP client / transport error).
public enum VideoMemberError: Error, Sendable {
    case http(status: Int, message: String)
}

/// Stateful per-video member store (Swift mirror of C++ `VideoMemberStore`).
/// One per video; borrows the cache's composite/range storage + HTTP client, so
/// it MUST be released before its owning ``MediaCache``.
public final class VideoMemberStore: @unchecked Sendable {
    private let store: MCVideoMemberStore

    init(store: MCVideoMemberStore) {
        self.store = store
    }

    /// Underlying Obj-C++ store, for cache-level ops like
    /// ``MediaCache/warmVideoSection(_:url:fromSeconds:toSeconds:bitrate:)``.
    internal var nativeStore: MCVideoMemberStore { store }

    /// Note a request so the parent key / master manifest can be established.
    public func note(url: String, isManifest: Bool = false) {
        store.note(url, isManifest: isManifest)
    }

    /// Resolved parent key (empty until the first note/fetch).
    public var parentCacheKey: String { store.parentCacheKey() }

    /// Member id for `url` (+ optional half-open byte range).
    public func memberId(forUrl url: String, range: Range<Int64>? = nil) -> String {
        store.memberId(forUrl: url,
                       fromBytes: range?.lowerBound ?? -1,
                       toBytes: range?.upperBound ?? -1)
    }

    /// Cache read honouring strategy; `nil` on miss / network-first|only gate.
    public func read(url: String, range: Range<Int64>? = nil) -> Data? {
        store.read(url, fromBytes: range?.lowerBound ?? -1, toBytes: range?.upperBound ?? -1)
    }

    /// Persist a member (no-op for cache-only strategy).
    public func write(url: String, data: Data, kind: MemberKind = .segment,
                      range: Range<Int64>? = nil) {
        store.write(url, data: data,
                    kind: MCMemberKind(rawValue: kind.rawValue) ?? .segment,
                    fromBytes: range?.lowerBound ?? -1,
                    toBytes: range?.upperBound ?? -1)
    }

    /// Read-or-fetch a member honouring strategy. Fetches over the network on a
    /// miss (re-signing + retrying once on 401/403, writing fetched bytes back).
    /// Throws ``VideoMemberError`` on a cache-only miss / network error.
    public func fetchThrough(url: String, kind: MemberKind = .segment,
                             range: Range<Int64>? = nil) throws -> Data {
        do {
            return try store.fetchThrough(url,
                                          kind: MCMemberKind(rawValue: kind.rawValue) ?? .segment,
                                          fromBytes: range?.lowerBound ?? -1,
                                          toBytes: range?.upperBound ?? -1)
        } catch let error as NSError {
            throw VideoMemberError.http(status: error.code, message: error.localizedDescription)
        }
    }

    /// Mint the network fetch URL via the resolver (reuse-until-expiry). Returns
    /// `url` unchanged when no resolver is configured.
    public func signUrl(_ url: String, forceRefresh: Bool = false) -> String {
        store.signUrl(url, forceRefresh: forceRefresh)
    }

    /// Drop any cached signed URL for `url` so the next sign re-resolves.
    public func invalidateSignedUrl(_ url: String) {
        store.invalidateSignedUrl(url)
    }
}

extension MediaCache {
    /// Address the members of a composite entry (`one cache entry per video`).
    public func composite(_ parentCacheKey: String) -> CompositeEntry {
        CompositeEntry(native: native, parentCacheKey: parentCacheKey)
    }

    /// Build a per-video member store bound to this cache. Release it before the
    /// cache. A `nil` resolver on `config` inherits the cache-level resolver.
    public func createVideoMemberStore(_ config: VideoMemberStoreConfig = .init()) -> VideoMemberStore {
        let mc = MCVideoMemberStoreConfig()
        mc.strategy = config.strategy.type
        mc.manifestTtl = config.manifestTtl ?? -1
        mc.segmentTtl = config.segmentTtl ?? -1
        mc.keyTtl = config.keyTtl ?? -1
        mc.headers = config.headers
        mc.includeQueryString = config.includeQueryString
        mc.cacheKey = config.cacheKey
        mc.videoEvictionMode = config.videoEvictionMode.abiValue
        mc.chunkSizeBytes = config.chunkSizeBytes
        mc.format = config.format
        mc.ttl = config.ttl ?? -1
        mc.tags = config.tags
        mc.pinned = config.pinned
        mc.priority = config.priority?.rawValue ?? -1
        mc.credentials = config.credentials
        mc.version = config.version
        mc.ignoreServerHeaders = (config.ignoreServerHeaders == true) ? 1 : -1
        mc.retryConfigJson = config.retry?.toJsonString()
        mc.connectTimeoutMs = config.timeouts?.connectMs ?? 0
        mc.stallTimeoutMs = config.timeouts?.stallMs ?? 0
        if let resolver = config.resolveSignedUrl {
            let log = self.log
            mc.resolveSignedUrl = { cacheKey in bridgeAsyncResolver(resolver, cacheKey: cacheKey, log: log) }
        }
        return VideoMemberStore(store: native.createVideoMemberStore(mc))
    }

    /// Warm a time SECTION of an HLS/DASH video into the single composite entry
    /// that `store` owns - the control-plane mirror of the web get()/prefetch()
    /// composite warm path. Parses the manifest natively, picks a
    /// variant/representation per `bitrate` (default highest),
    /// windows its segments to `[fromSeconds, toSeconds)` (snap outward to whole segments;
    /// `fromSeconds < 0` OR `toSeconds <= fromSeconds` warms the whole video) and
    /// fetch-throughs the init/map, each distinct key, and the windowed segments
    /// as members. Bytes never leave native - a later player / `get(range:)` on
    /// the same video reuses them. Best-effort: a single failed segment is
    /// counted, not fatal.
    @discardableResult
    public func warmVideoSection(_ store: VideoMemberStore, url: String,
                                 fromSeconds: Double = -1, toSeconds: Double = -1,
                                 bitrate: String = "highest")
        -> WarmSectionResult {
        let (preference, maxBitrate) = BitrateOption.parse(bitrate)
        let r = native.warmVideoSection(store.nativeStore, url: url,
                                        fromSeconds: fromSeconds, toSeconds: toSeconds,
                                        variantPreference: preference,
                                        maxBitrate: maxBitrate)
        return WarmSectionResult(
            membersWarmed: r.count > 0 ? r[0].intValue : 0,
            membersFailed: r.count > 1 ? r[1].intValue : 0)
    }

    /// Canonical (Phase 4) explicit-window adaptive warm on the **cache** - the
    /// member store is implicit (auto-created from `options`, used, and released
    /// when it goes out of scope), matching `cache.warmVideoSection(url, opts)`
    /// on the JS core and the other SDKs. Pass `options.store` to reuse a member
    /// store across sections/renditions; the positional
    /// ``warmVideoSection(_:url:fromSeconds:toSeconds:bitrate:)`` overload stays available.
    @discardableResult
    public func warmVideoSection(_ url: String,
                                 options: WarmVideoSectionOptions = .init())
        -> WarmSectionResult {
        let req = options.request
        let store = options.store ?? createVideoMemberStore(
            VideoMemberStoreConfig(
                strategy: req.strategy ?? self.strategy,
                headers: req.headers,
                includeQueryString: req.includeQueryString ?? true,
                cacheKey: req.cacheKey,
                format: options.format,
                resolveSignedUrl: req.resolveSignedUrl,
                ttl: req.ttl,
                tags: req.tags,
                pinned: req.pinned,
                priority: req.priority,
                version: req.version,
                ignoreServerHeaders: req.ignoreServerHeaders,
                retry: req.retry,
                timeouts: req.timeouts))
        return warmVideoSection(store, url: url,
                                fromSeconds: options.fromSeconds, toSeconds: options.toSeconds,
                                bitrate: options.bitrate)
    }
}

/// Options for the canonical ``MediaCache/warmVideoSection(_:options:)`` - the
/// explicit `[fromSeconds, toSeconds)` adaptive (HLS/DASH) warm on the cache. Bundles
/// the window + rendition knobs with the full ``GetOptions`` request set; omit
/// the window to warm the whole video. Pass `store` to reuse an explicit member
/// store (default: implicit, auto-created/released).
public struct WarmVideoSectionOptions: Sendable {
    public var fromSeconds: Double
    public var toSeconds: Double
    public var bitrate: String
    /// Force the adaptive container; `nil` sniffs `.m3u8` → HLS / `.mpd` → DASH.
    public var format: String?
    /// Optional explicit member store (reuse across sections). Default implicit.
    public var store: VideoMemberStore?
    public var request: GetOptions

    public init(fromSeconds: Double = -1, toSeconds: Double = -1,
                bitrate: String = "highest", format: String? = nil,
                store: VideoMemberStore? = nil, request: GetOptions = .init()) {
        self.fromSeconds = fromSeconds
        self.toSeconds = toSeconds
        self.bitrate = bitrate
        self.format = format
        self.store = store
        self.request = request
    }
}

/// Parser for the public `bitrate` option - the single knob that drives both
/// warm/prefetch rendition selection and player ABR capping. Mirrors the web
/// `parseBitrate` / C++ core semantics, turning a `bitrate` string into the
/// native wire pair `(preference, maxBitrate)` the C-ABI expects (`0` = highest,
/// `1` = lowest, `2` = bits/sec cap).
enum BitrateOption {
    /// Native wire pair: `preference` (0/1/2) + `maxBitrate` bits/sec (`-1` when N/A).
    static func parse(_ bitrate: String?) -> (preference: Int32, maxBitrate: Int64) {
        guard let bitrate else { return (0, -1) }
        let s = bitrate.trimmingCharacters(in: .whitespaces).lowercased()
        if s.isEmpty || s == "highest" || s == "auto" { return (0, -1) }
        if s == "lowest" { return (1, -1) }
        if let bps = parseBps(s) { return (2, bps) }
        return (0, -1)
    }

    /// Bits/sec for a numeric string with optional `k`/`M`/`G` suffix, else `nil`.
    static func parseBps(_ s: String) -> Int64? {
        var str = s.trimmingCharacters(in: .whitespaces).lowercased()
        var mult = 1.0
        if let last = str.last {
            switch last {
            case "k": mult = 1_000; str.removeLast()
            case "m": mult = 1_000_000; str.removeLast()
            case "g": mult = 1_000_000_000; str.removeLast()
            default: break
            }
        }
        guard let n = Double(str.trimmingCharacters(in: .whitespaces)),
              n.isFinite, n > 0 else { return nil }
        return Int64(n * mult)
    }

    /// The `AVPlayerItem.preferredPeakBitRate` (bits/sec) for a `bitrate` string,
    /// or `nil` for `highest`/unset (leave AVPlayer's default). `lowest` clamps to
    /// a tiny value so AVPlayer prefers the smallest rendition.
    static func preferredPeakBitRate(_ bitrate: String?) -> Double? {
        let (preference, bps) = parse(bitrate)
        switch preference {
        case 1: return 1
        case 2: return Double(bps)
        default: return nil
        }
    }
}

/// Outcome of ``MediaCache/warmVideoSection(_:url:fromSeconds:toSeconds:bitrate:)``.
public struct WarmSectionResult: Sendable {
    public let membersWarmed: Int
    public let membersFailed: Int
}

// MARK: - Private Helpers

private func _entryFromObj(_ e: MCCacheEntryObj) -> CacheEntry {
    let strategy = e.requestStrategy.map { CacheStrategy(type: $0) }
    let priority: DownloadPriority? = (e.requestPriority >= 0)
        ? DownloadPriority(rawValue: e.requestPriority) : nil
    let ignoreServerHeaders: Bool? = (e.requestIgnoreServerHeaders >= 0)
        ? (e.requestIgnoreServerHeaders != 0) : nil
    let includeQueryString: Bool? = (e.requestIncludeQueryString >= 0)
        ? (e.requestIncludeQueryString != 0) : nil
    let defaults = RequestDefaults(
        strategy: strategy,
        priority: priority,
        ignoreServerHeaders: ignoreServerHeaders,
        includeQueryString: includeQueryString,
        credentials: e.credentials,
        naming: e.naming,
        version: e.version,
        headers: e.requestHeaders,
        retryConfigJson: e.retryConfigJson,
        refetchable: e.refetchable
    )
    return CacheEntry(
        cacheKey: e.cacheKey,
        url: e.url,
        totalSize: e.totalSize,
        cachedBytes: e.cachedBytes,
        complete: e.complete,
        pinned: e.pinned,
        chunkIndex: e.chunkIndex,
        chunkCount: Int(e.chunkCount),
        cachedChunkCount: Int(e.cachedChunkCount),
        videoEvictionMode: e.videoEvictionMode.flatMap(VideoShape.init(rawValue:)),
        filename: e.filename,
        tags: e.tags,
        createdAt: Date(timeIntervalSince1970: Double(e.createdAt) / 1000.0),
        lastAccessedAt: Date(timeIntervalSince1970: Double(e.lastAccessedAt) / 1000.0),
        expiresAt: e.expiresAt > 0 ? Date(timeIntervalSince1970: Double(e.expiresAt) / 1000.0) : nil,
        requestDefaults: defaults
    )
}

// MARK: - Background Sweep Scheduling

private let _sweepTaskIdentifier = "dev.mediacache.sweep"
private var _sweepConfigRegistry: [String: CacheConfig] = [:]
private var _sweepTaskRegistered = false

/// Scheduling is process-wide - one BGTask serves every registered cache - so
/// there is no single instance to log through. The loudest registered config
/// wins, on the grounds that someone who turned logging up wants to see this.
private func _sweepLog() -> MediaCacheLog {
    guard let config = _sweepConfigRegistry.values.min(by: {
        $0.logLevel.rawValue < $1.logLevel.rawValue
    }) else { return .silent }
    return MediaCacheLog(
        sink: config.logger ?? OSLogMediaCacheLogger(),
        threshold: config.logLevel,
        redactUrls: config.redactUrls
    )
}

#if os(iOS) || os(tvOS)
@available(iOS 13.0, tvOS 13.0, *)
private func _scheduleNextSweep() {
    var minInterval: Double = .infinity
    for (_, config) in _sweepConfigRegistry {
        if config.proactiveSweep.enabled {
            minInterval = min(minInterval, config.proactiveSweep.intervalHours)
        }
        if config.idleCacheDecay.enabled {
            minInterval = min(minInterval, config.idleCacheDecay.sweepIntervalHours)
        }
    }
    guard minInterval.isFinite else { return }

    let request = BGProcessingTaskRequest(identifier: _sweepTaskIdentifier)
    request.earliestBeginDate = Date(timeIntervalSinceNow: minInterval * 3600)
    request.requiresExternalPower = false
    request.requiresNetworkConnectivity = false
    do {
        try BGTaskScheduler.shared.submit(request)
    } catch {
        // Usually a missing BGTaskSchedulerPermittedIdentifiers entry, and the
        // symptom is that the cache quietly never sweeps in the background -
        // months later, on a device that is simply full.
        _sweepLog().warn(LogEvents.apiCallFailed, [
            LogFields.method: "registerBackgroundSweep",
            LogFields.reason: "bgtask_submit_failed",
            LogFields.error: String(describing: error),
        ])
    }
}
#endif
