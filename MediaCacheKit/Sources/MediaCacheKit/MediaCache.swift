import Foundation
import CMediaCache
#if canImport(BackgroundTasks)
import BackgroundTasks
#endif

// MARK: - Enums

public enum CacheStrategy: Int32, Sendable {
    case cacheFirst = 0
    case networkFirst = 1
    case staleWhileRevalidate = 2
    case cacheOnly = 3
    case networkOnly = 4
}

public enum DownloadPriority: Int32, Sendable {
    case high = 0
    case normal = 1
    case low = 2
    case background = 3
}

public enum RetryBackoff: Int32, Sendable {
    case fixed = 0
    case exponential = 1
    case linear = 2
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
    case error = 13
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

public struct VideoChunkingConfig: Sendable {
    public let enabled: Bool
    public let chunkSizeBytes: Int64
    public let defaultEvictionGranularity: String

    public init(enabled: Bool = false, chunkSizeBytes: Int64 = 2 * 1024 * 1024,
                defaultEvictionGranularity: String = "video") {
        self.enabled = enabled
        self.chunkSizeBytes = chunkSizeBytes
        self.defaultEvictionGranularity = defaultEvictionGranularity
    }
}

public struct CacheConfig: @unchecked Sendable {
    public let basePath: String
    public let maxSizeBytes: Int64
    public let defaultStrategy: CacheStrategy
    public let defaultTTL: Int64
    public let maxConcurrentDownloads: Int
    public let cleanupIntervalMs: Int64
    public let debug: Bool
    public let retryEnabled: Bool
    public let retryMaxRetries: Int
    public let retryBackoff: RetryBackoff
    public let retryBackoffDelayMs: Int64
    public let retryOnReconnect: Bool
    public let evictionPolicy: EvictionPolicyProtocol
    public let proactiveSweep: ProactiveSweepConfig
    public let idleCacheDecay: IdleCacheDecayConfig
    public let videoChunking: VideoChunkingConfig

    public init(
        basePath: String? = nil,
        maxSizeBytes: Int64 = 500_000_000,
        defaultStrategy: CacheStrategy = .cacheFirst,
        defaultTTL: Int64 = 0,
        maxConcurrentDownloads: Int = 6,
        cleanupIntervalMs: Int64 = 3_600_000,
        debug: Bool = false,
        retryEnabled: Bool = false,
        retryMaxRetries: Int = 3,
        retryBackoff: RetryBackoff = .exponential,
        retryBackoffDelayMs: Int64 = 1000,
        retryOnReconnect: Bool = true,
        evictionPolicy: EvictionPolicyProtocol = DecayEvictionPolicy(),
        proactiveSweep: ProactiveSweepConfig = ProactiveSweepConfig(),
        idleCacheDecay: IdleCacheDecayConfig = IdleCacheDecayConfig(),
        videoChunking: VideoChunkingConfig = VideoChunkingConfig()
    ) {
        if let basePath {
            self.basePath = basePath
        } else {
            let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            self.basePath = caches.appendingPathComponent("MediaCache").path
        }
        self.maxSizeBytes = maxSizeBytes
        self.defaultStrategy = defaultStrategy
        self.defaultTTL = defaultTTL
        self.maxConcurrentDownloads = maxConcurrentDownloads
        self.cleanupIntervalMs = cleanupIntervalMs
        self.debug = debug
        self.retryEnabled = retryEnabled
        self.retryMaxRetries = retryMaxRetries
        self.retryBackoff = retryBackoff
        self.retryBackoffDelayMs = retryBackoffDelayMs
        self.retryOnReconnect = retryOnReconnect
        self.evictionPolicy = evictionPolicy
        self.proactiveSweep = proactiveSweep
        self.idleCacheDecay = idleCacheDecay
        self.videoChunking = videoChunking
    }
}

// MARK: - Errors

public struct CacheOnlyMissError: Error, CustomStringConvertible, Sendable {
    public let key: String
    public let message: String
    public var description: String { message }
}

// MARK: - Result Types

public struct CacheResult: Sendable {
    public let uri: String
    public let fromCache: Bool
    public let sizeBytes: Int64
    public let key: String
}

public struct SignedUrlResult: Sendable {
    public let url: String
    public let expiresAt: Int64  // epoch ms, 0 = unknown

    public init(url: String, expiresAt: Int64 = 0) {
        self.url = url
        self.expiresAt = expiresAt
    }
}

public typealias SignedUrlResolver = @Sendable (String) -> SignedUrlResult

public struct GetOptions: Sendable {
    public let strategy: CacheStrategy
    public let ttl: Int64
    public let cacheKey: String?
    public let ignoreServerHeaders: Bool
    public let integrity: String?
    public let tags: [String]
    public let headers: [String: String]
    public let resolveSignedUrl: SignedUrlResolver?

    public init(
        strategy: CacheStrategy = .cacheFirst,
        ttl: Int64 = 0,
        cacheKey: String? = nil,
        ignoreServerHeaders: Bool = false,
        integrity: String? = nil,
        tags: [String] = [],
        headers: [String: String] = [:],
        resolveSignedUrl: SignedUrlResolver? = nil
    ) {
        self.strategy = strategy
        self.ttl = ttl
        self.cacheKey = cacheKey
        self.ignoreServerHeaders = ignoreServerHeaders
        self.integrity = integrity
        self.tags = tags
        self.headers = headers
        self.resolveSignedUrl = resolveSignedUrl
    }
}

public struct CacheStats: Sendable {
    public let totalSize: Int64
    public let maxSize: Int64
    public let entryCount: Int
    public let usagePercent: Double
    public let activeDownloads: Int
    public let queuedDownloads: Int
}

public struct CacheEntry: Sendable, Identifiable {
    public var id: String { key }
    public let key: String
    public let url: String
    public let totalSize: Int64
    public let cachedBytes: Int64
    public let complete: Bool
    public let pinned: Bool
    public let chunkIndex: Int64
    public let chunkCount: Int
    public let cachedChunkCount: Int
    public let evictionGranularity: String?
    public let filename: String?
    public let createdAt: Date
    public let lastAccessedAt: Date
    public let expiresAt: Date?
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
    public let failedDownloads: Int64
    public let activeDownloads: Int
    public let completedDownloads: Int
}

public struct SyncResult: Sendable {
    public let orphanedEntries: Int
    public let orphanedFiles: Int
    public let removedFiles: Int
}

public struct CacheEvent: Sendable {
    public let type: EventType
    public let key: String
    public let sizeBytes: Int64
    public let percent: Double
}

public typealias Cancellable = @Sendable () -> Void

// MARK: - MediaCache

/// Thread-safe media cache backed by a C++ core with disk-backed range storage,
/// priority download queue, and LRU eviction.
public final class MediaCache: @unchecked Sendable {
    private let native: mc_cache_t
    private let lock = NSLock()
    private var activeListeners: [(listenerId: Int32, context: UnsafeMutableRawPointer)] = []
    private var connectivityObserver: UnsafeMutableRawPointer?
    public let defaultStrategy: CacheStrategy

    /// Creates a cache instance with a URLSession-based HTTP backend.
    public init(config: CacheConfig = CacheConfig()) {
        var observer: UnsafeMutableRawPointer?
        if config.retryEnabled && config.retryOnReconnect {
            observer = mc_create_connectivity_observer()
        }

        native = config.basePath.withCString { cPath in
            config.videoChunking.defaultEvictionGranularity.withCString { cGranularity in
                var c = mc_config_t()
                c.base_path = cPath
                c.max_size_bytes = config.maxSizeBytes
                c.default_strategy = config.defaultStrategy.rawValue
                c.default_ttl = config.defaultTTL
                c.max_concurrent_downloads = Int32(config.maxConcurrentDownloads)
                c.cleanup_interval_ms = config.cleanupIntervalMs
                c.debug = config.debug ? 1 : 0
                c.http = nil
                c.retry.enabled = config.retryEnabled ? 1 : 0
                c.retry.max_retries = Int32(config.retryMaxRetries)
                c.retry.backoff = config.retryBackoff.rawValue
                c.retry.backoff_delay_ms = config.retryBackoffDelayMs
                c.retry.retry_on_reconnect = config.retryOnReconnect ? 1 : 0
                c.connectivity = observer
                if let builtIn = config.evictionPolicy as? BuiltInEvictionPolicyProtocol {
                    c.eviction_policy = builtIn.nativeType
                    c.decay_half_life_ms = builtIn.decayHalfLifeMs
                    c.size_weight = builtIn.sizeWeight
                    c.age_weight = builtIn.ageWeight
                } else {
                    c.eviction_policy = 2 // Decay default for custom (C++ side)
                }
                c.proactive_sweep_enabled = config.proactiveSweep.enabled ? 1 : 0
                c.proactive_sweep_target_pct = config.proactiveSweep.targetPercent
                c.proactive_sweep_interval_hours = config.proactiveSweep.intervalHours
                c.idle_decay_enabled = config.idleCacheDecay.enabled ? 1 : 0
                c.idle_decay_half_life_days = config.idleCacheDecay.halfLifeDays
                c.idle_decay_min_budget_bytes = config.idleCacheDecay.minBudgetBytes
                c.idle_decay_sweep_interval_hours = config.idleCacheDecay.sweepIntervalHours
                if config.videoChunking.enabled {
                    c.video_chunking_enabled = 1
                    c.video_chunk_size_bytes = config.videoChunking.chunkSizeBytes
                    c.video_chunk_default_eviction_granularity = cGranularity
                }
                return mc_create_with_urlsession(&c)
            }
        }
        connectivityObserver = observer
        defaultStrategy = config.defaultStrategy
    }

    deinit {
        lock.lock()
        for (listenerId, context) in activeListeners {
            mc_remove_event(native, listenerId)
            Unmanaged<_EventContext>.fromOpaque(context).release()
        }
        activeListeners.removeAll()
        lock.unlock()
        if let obs = connectivityObserver {
            mc_destroy_connectivity_observer(obs)
        }
        mc_destroy(native)
    }

    // MARK: Get / Has

    /// Retrieve media through the cache using the given strategy.
    /// Returns immediately with a local URI when cached, otherwise downloads first.
    /// Throws `CacheOnlyMissError` if strategy is `.cacheOnly` and the item is not cached.
    public func get(_ url: String, strategy: CacheStrategy = .cacheFirst, ttl: Int64 = 0) throws -> CacheResult {
        try get(url, options: GetOptions(strategy: strategy, ttl: ttl))
    }

    public func get(_ url: URL, strategy: CacheStrategy = .cacheFirst, ttl: Int64 = 0) throws -> CacheResult {
        try get(url.absoluteString, strategy: strategy, ttl: ttl)
    }

    /// Get with full options (cacheKey, ignoreServerHeaders, integrity, headers, tags, resolveSignedUrl).
    public func get(_ url: String, options: GetOptions) throws -> CacheResult {
        var tagPtrs = options.tags.map { strdup($0) }
        var headerKeyPtrs = options.headers.keys.map { strdup($0) }
        var headerValPtrs = options.headers.values.map { strdup($0) }
        defer {
            tagPtrs.forEach { free($0) }
            headerKeyPtrs.forEach { free($0) }
            headerValPtrs.forEach { free($0) }
        }

        var cOpts = mc_get_options_t()
        cOpts.strategy = options.strategy.rawValue
        cOpts.ttl = options.ttl
        cOpts.ignore_server_headers = options.ignoreServerHeaders ? 1 : 0
        cOpts.tag_count = Int32(tagPtrs.count)
        cOpts.header_count = Int32(headerKeyPtrs.count)

        var resolverBox: _SignedUrlResolverBox? = nil
        if let resolver = options.resolveSignedUrl {
            resolverBox = _SignedUrlResolverBox(resolver: resolver)
            let unmanaged = Unmanaged.passRetained(resolverBox!)
            cOpts.resolve_signed_url = { key, urlOut, urlOutSize, ctx in
                guard let ctx = ctx, let key = key else { return -1 }
                let box = Unmanaged<_SignedUrlResolverBox>.fromOpaque(ctx).takeUnretainedValue()
                let result = box.resolver(String(cString: key))
                let cStr = result.url.utf8CString
                let len = min(cStr.count, Int(urlOutSize) - 1)
                cStr.withUnsafeBufferPointer { buf in
                    urlOut?.update(from: buf.baseAddress!, count: len)
                }
                urlOut?[len] = 0
                return result.expiresAt
            }
            cOpts.resolve_signed_url_ctx = unmanaged.toOpaque()
        }

        let r: mc_get_result_t = withOptionalCString(options.cacheKey) { cKey in
            withOptionalCString(options.integrity) { cIntegrity in
                cOpts.cache_key = cKey
                cOpts.integrity = cIntegrity
                return tagPtrs.withUnsafeMutableBufferPointer { tagsP in
                    cOpts.tags = tagsP.count > 0
                        ? UnsafeMutableRawPointer(tagsP.baseAddress!).assumingMemoryBound(to: UnsafePointer<CChar>?.self)
                        : nil
                    return headerKeyPtrs.withUnsafeMutableBufferPointer { hkP in
                        headerValPtrs.withUnsafeMutableBufferPointer { hvP in
                            cOpts.header_keys = hkP.count > 0
                                ? UnsafeMutableRawPointer(hkP.baseAddress!).assumingMemoryBound(to: UnsafePointer<CChar>?.self)
                                : nil
                            cOpts.header_values = hvP.count > 0
                                ? UnsafeMutableRawPointer(hvP.baseAddress!).assumingMemoryBound(to: UnsafePointer<CChar>?.self)
                                : nil
                            return mc_get(native, url, &cOpts)
                        }
                    }
                }
            }
        }

        if let resolverBox = resolverBox {
            Unmanaged.passUnretained(resolverBox).release()
        }

        if let errPtr = r.error {
            let msg = String(cString: errPtr)
            throw CacheOnlyMissError(key: _string(r.key), message: msg)
        }
        return CacheResult(
            uri: _string(r.uri),
            fromCache: r.from_cache != 0,
            sizeBytes: r.size_bytes,
            key: _string(r.key)
        )
    }

    public func get(_ url: URL, options: GetOptions) throws -> CacheResult {
        try get(url.absoluteString, options: options)
    }

    public func has(_ key: String) -> Bool {
        mc_has(native, key) != 0
    }

    // MARK: Connectivity

    public func setOnline(_ online: Bool) {
        if let obs = connectivityObserver {
            mc_set_online(obs, online ? 1 : 0)
        }
    }

    // MARK: Invalidation

    public func invalidate(_ key: String) {
        mc_invalidate(native, key)
    }

    @discardableResult
    public func invalidateByTag(_ tag: String) -> Int {
        Int(mc_invalidate_by_tag(native, tag))
    }

    public func clear() {
        mc_clear(native)
    }

    // MARK: Stats & Metrics

    public var stats: CacheStats {
        let s = mc_get_stats(native)
        let cap = max(s.max_size, 1)
        return CacheStats(
            totalSize: s.total_size,
            maxSize: s.max_size,
            entryCount: Int(s.entry_count),
            usagePercent: Double(s.total_size) / Double(cap) * 100.0,
            activeDownloads: Int(s.active_downloads),
            queuedDownloads: Int(s.queued_downloads)
        )
    }

    public var metrics: CacheMetrics {
        let m = mc_get_metrics(native)
        return CacheMetrics(
            totalRequests: m.total_requests,
            cacheHits: m.cache_hits,
            cacheMisses: m.cache_misses,
            hitRate: m.hit_rate,
            totalBytesDownloaded: m.total_bytes_downloaded,
            totalBytesServedFromCache: m.total_bytes_served_from_cache,
            bandwidthSaved: m.bandwidth_saved,
            bandwidthSavedPercent: m.bandwidth_saved_percent,
            avgCacheLatencyMs: m.avg_cache_latency_ms,
            avgNetworkLatencyMs: m.avg_network_latency_ms,
            totalErrors: m.total_errors,
            failedDownloads: m.failed_downloads,
            activeDownloads: Int(m.active_downloads),
            completedDownloads: Int(m.completed_downloads)
        )
    }

    public func resetMetrics() {
        mc_reset_metrics(native)
    }

    // MARK: Entries

    public var entries: [CacheEntry] {
        let count = max(Int(mc_entry_count(native)), 0)
        guard count > 0 else { return [] }

        let bufSize = count + 16
        var raw = [mc_entry_t](repeating: mc_entry_t(), count: bufSize)
        let actual = Int(mc_list_all(native, &raw, Int32(bufSize)))

        return raw.prefix(actual).map { e in
            CacheEntry(
                key: _string(e.key),
                url: _string(e.url),
                totalSize: e.total_size,
                cachedBytes: e.cached_bytes,
                complete: e.complete != 0,
                pinned: e.pinned != 0,
                chunkIndex: e.chunk_index,
                chunkCount: Int(e.chunk_count),
                cachedChunkCount: Int(e.cached_chunk_count),
                evictionGranularity: e.eviction_granularity.map { String(cString: $0) },
                filename: e.filename.map { String(cString: $0) },
                createdAt: Date(timeIntervalSince1970: Double(e.created_at) / 1000.0),
                lastAccessedAt: Date(timeIntervalSince1970: Double(e.last_accessed_at) / 1000.0),
                expiresAt: e.expires_at > 0 ? Date(timeIntervalSince1970: Double(e.expires_at) / 1000.0) : nil
            )
        }
    }

    // MARK: Sync

    @discardableResult
    public func sync(removeOrphans: Bool = true) -> SyncResult {
        let r = mc_sync(native, removeOrphans ? 1 : 0)
        return SyncResult(
            orphanedEntries: Int(r.orphaned_entries),
            orphanedFiles: Int(r.orphaned_files),
            removedFiles: Int(r.removed_files)
        )
    }

    // MARK: Events

    /// Subscribe to cache events. Returns a cancellation closure that removes the listener.
    @discardableResult
    public func on(_ eventType: EventType, handler: @escaping @Sendable (CacheEvent) -> Void) -> Cancellable {
        let ctx = _EventContext(handler: handler)
        let ptr = Unmanaged.passRetained(ctx).toOpaque()

        let lid = mc_on_event(
            native,
            eventType.rawValue,
            { rawType, keyPtr, sizeBytes, percent, userData in
                guard let userData else { return }
                let ctx = Unmanaged<_EventContext>.fromOpaque(userData).takeUnretainedValue()
                let event = CacheEvent(
                    type: EventType(rawValue: rawType) ?? .error,
                    key: keyPtr.map { String(cString: $0) } ?? "",
                    sizeBytes: sizeBytes,
                    percent: percent
                )
                ctx.handler(event)
            },
            ptr
        )

        lock.lock()
        activeListeners.append((listenerId: lid, context: ptr))
        lock.unlock()

        let ptrBits = Int(bitPattern: ptr)
        return { [weak self] in
            guard let self else { return }
            mc_remove_event(self.native, lid)
            self.lock.lock()
            self.activeListeners.removeAll { $0.listenerId == lid }
            self.lock.unlock()
            if let raw = UnsafeMutableRawPointer(bitPattern: ptrBits) {
                Unmanaged<_EventContext>.fromOpaque(raw).release()
            }
        }
    }

    // MARK: Buffered Ranges

    public struct ByteRange: Sendable {
        public let start: Int64
        public let end: Int64
        public var length: Int64 { end - start }
    }

    public func bufferedRanges(for key: String) -> [ByteRange] {
        let maxRanges = 256
        var flat = [Int64](repeating: 0, count: maxRanges * 2)
        let count = Int(mc_get_buffered_ranges(native, key, &flat, Int32(maxRanges)))
        return (0..<count).map { ByteRange(start: flat[$0 * 2], end: flat[$0 * 2 + 1]) }
    }

    // MARK: Downloads

    public func enqueueDownload(key: String, url: String,
                                rangeStart: Int64 = -1, rangeEnd: Int64 = -1,
                                priority: DownloadPriority = .normal) {
        mc_enqueue_download(native, key, url, rangeStart, rangeEnd, priority.rawValue)
    }

    public func cancelDownload(_ key: String) {
        mc_cancel_download(native, key)
    }

    // MARK: Streaming

    /// Read a byte range synchronously, blocking until data is available or timeout.
    public func readBlocking(key: String, start: Int64, end: Int64) -> Data? {
        let length = Int(end - start)
        guard length > 0 else { return nil }
        var buffer = [UInt8](repeating: 0, count: length)
        let n = mc_read_blocking(native, key, start, end, &buffer, buffer.count)
        guard n > 0 else { return nil }
        return Data(buffer.prefix(Int(n)))
    }

    /// Create a streaming session for progressive download / playback.
    public func createSession(key: String, url: String,
                              strategy: CacheStrategy? = nil) -> StreamingSession {
        let resolvedStrategy = strategy ?? defaultStrategy
        return StreamingSession(cache: native, key: key, url: url, cacheStrategy: resolvedStrategy)
    }

    // MARK: Sweep & Activity

    /// Reset the idle decay timer. Called automatically on cache operations.
    public func markActive() {
        mc_mark_active(native)
    }

    /// Run a proactive sweep on demand. Returns number of entries evicted.
    @discardableResult
    public func runProactiveSweep() -> Int {
        Int(mc_run_proactive_sweep(native))
    }

    /// Run an idle decay sweep on demand. Returns number of entries evicted.
    @discardableResult
    public func runIdleSweep() -> Int {
        Int(mc_run_idle_sweep(native))
    }

    /// Run both proactive and idle sweeps. Used by background tasks.
    @discardableResult
    public func runBackgroundSweep() -> Int {
        Int(mc_run_background_sweep(native))
    }

    public func pin(_ key: String) {
        mc_pin(native, key)
    }

    public func unpin(_ key: String) {
        mc_unpin(native, key)
    }

    public func setEvictionGranularity(_ key: String, granularity: String) {
        key.withCString { k in
            granularity.withCString { g in
                mc_set_video_eviction_granularity(native, k, g)
            }
        }
    }

    public func listChunks(_ key: String) -> [CacheEntry] {
        key.withCString { cKey in
            var entries = [mc_entry_t](repeating: mc_entry_t(), count: 500)
            let count = mc_list_chunks(native, cKey, &entries, Int32(entries.count))
            return (0..<Int(count)).map { i in
                let e = entries[i]
                return CacheEntry(
                    key: _string(e.key),
                    url: _string(e.url),
                    totalSize: e.total_size,
                    cachedBytes: e.cached_bytes,
                    complete: e.complete != 0,
                    pinned: e.pinned != 0,
                    chunkIndex: e.chunk_index,
                    chunkCount: Int(e.chunk_count),
                    cachedChunkCount: Int(e.cached_chunk_count),
                    evictionGranularity: e.eviction_granularity.map { String(cString: $0) },
                    filename: e.filename.map { String(cString: $0) },
                    createdAt: Date(timeIntervalSince1970: Double(e.created_at) / 1000.0),
                    lastAccessedAt: Date(timeIntervalSince1970: Double(e.last_accessed_at) / 1000.0),
                    expiresAt: e.expires_at > 0 ? Date(timeIntervalSince1970: Double(e.expires_at) / 1000.0) : nil
                )
            }
        }
    }

    /// Register a BGProcessingTask for background sweeps (iOS 13+).
    /// Call once per cache instance, typically in `application(_:didFinishLaunchingWithOptions:)`.
    /// The app's Info.plist must include `com.mediacache.sweep` in
    /// `BGTaskSchedulerPermittedIdentifiers`.
    /// Multiple caches can register; the single BGTask will sweep all of them.
    public static func registerBackgroundSweep(config: CacheConfig) {
        guard config.proactiveSweep.enabled || config.idleCacheDecay.enabled else { return }
        _sweepConfigRegistry[config.basePath] = config
        if #available(iOS 13.0, *) {
            if !_sweepTaskRegistered {
                _sweepTaskRegistered = true
                BGTaskScheduler.shared.register(
                    forTaskWithIdentifier: _sweepTaskIdentifier, using: nil
                ) { task in
                    guard let task = task as? BGProcessingTask else { return }
                    let configs = _sweepConfigRegistry
                    guard !configs.isEmpty else {
                        task.setTaskCompleted(success: false)
                        return
                    }
                    for (_, cfg) in configs {
                        let cache = MediaCache(config: cfg)
                        cache.runBackgroundSweep()
                    }
                    task.setTaskCompleted(success: true)
                    _scheduleNextSweep()
                }
            }
            _scheduleNextSweep()
        }
    }

    /// Unregister a cache from background sweeps.
    public static func unregisterBackgroundSweep(basePath: String) {
        _sweepConfigRegistry.removeValue(forKey: basePath)
    }

    // MARK: Native Access

    /// Raw C pointer for advanced interop (e.g. `CacheResourceLoaderDelegate`).
    public var nativePointer: mc_cache_t { native }

    /// Connectivity observer pointer for use with `NWPathConnectivityBridge`.
    /// Returns `nil` if retry-on-reconnect is not enabled.
    public var connectivityObserverPointer: UnsafeMutableRawPointer? { connectivityObserver }
}

// MARK: - StreamingSession

/// Wraps a `mc_session_t` handle for range-request-driven playback.
public final class StreamingSession: @unchecked Sendable {
    private let cache: mc_cache_t
    private let session: mc_session_t
    public let key: String

    init(cache: mc_cache_t, key: String, url: String,
         prefetchStrategy: Int32 = 0, cacheStrategy: CacheStrategy = .cacheFirst) {
        self.cache = cache
        self.key = key
        self.session = mc_create_session(cache, key, url, prefetchStrategy, cacheStrategy.rawValue)
    }

    deinit {
        mc_destroy_session(session)
    }

    public func requestRange(start: Int64, end: Int64) {
        mc_request_range(session, start, end)
    }

    public func read(start: Int64, end: Int64) -> Data? {
        let length = Int(end - start)
        guard length > 0 else { return nil }
        var buffer = [UInt8](repeating: 0, count: length)
        let n = mc_read_blocking(cache, key, start, end, &buffer, buffer.count)
        guard n > 0 else { return nil }
        return Data(buffer.prefix(Int(n)))
    }
}

// MARK: - Private Helpers

private func _string(_ ptr: UnsafePointer<CChar>!) -> String {
    guard let ptr else { return "" }
    return String(cString: ptr)
}

private final class _SignedUrlResolverBox: @unchecked Sendable {
    let resolver: SignedUrlResolver
    init(resolver: @escaping SignedUrlResolver) {
        self.resolver = resolver
    }
}

private final class _EventContext: @unchecked Sendable {
    let handler: @Sendable (CacheEvent) -> Void
    init(handler: @escaping @Sendable (CacheEvent) -> Void) {
        self.handler = handler
    }
}

private func withOptionalCString<R>(_ string: String?, _ body: (UnsafePointer<CChar>?) -> R) -> R {
    if let string = string {
        return string.withCString { body($0) }
    }
    return body(nil)
}

// MARK: - Background Sweep Scheduling

private let _sweepTaskIdentifier = "com.mediacache.sweep"
private var _sweepConfigRegistry: [String: CacheConfig] = [:]
private var _sweepTaskRegistered = false

@available(iOS 13.0, *)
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
    try? BGTaskScheduler.shared.submit(request)
}
