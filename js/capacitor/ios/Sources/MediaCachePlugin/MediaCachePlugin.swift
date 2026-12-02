import Foundation
import Capacitor
import AVFoundation
import AVKit
import MediaCacheKit

@objc(MediaCachePlugin)
public class MediaCachePlugin: CAPPlugin, CAPBridgedPlugin {
    /// Largest stored body `get` sends over the bridge (as base64) when no file
    /// holds it and neither the request nor the cache sets
    /// `maxInMemoryBodyBytes`; the same as the core's default.
    static let defaultMaxInMemoryBodyBytes: Int64 = 100 * 1024 * 1024

    /// A request's `maxInMemoryBodyBytes`; absent or non-positive inherits.
    static func requestMaxInMemoryBodyBytes(_ opts: [String: Any]) -> Int64? {
        guard let cap = (opts["maxInMemoryBodyBytes"] as? NSNumber)?.int64Value, cap > 0 else { return nil }
        return cap
    }

    public let identifier = "MediaCachePlugin"
    public let jsName = "MediaCache"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "create", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "destroy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getEntry", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "has", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "put", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "putFromPath", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getFailure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearFailure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearFailures", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "invalidate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "invalidateMany", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "invalidateByTag", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "revalidate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pin", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unpin", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stats", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "metrics", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetMetrics", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listAll", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listChunks", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVideoEvictionMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getTotalSize", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sync", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "enqueueDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelAllDownloads", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "release", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPriority", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setProgressCadence", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearProgressCadence", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resolveCacheKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "markActive", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "flushIndex", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkStoragePressure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "runProactiveSweep", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "runIdleSweep", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "runBackgroundSweep", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "on", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeCacheListener", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "createStreamingSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prefetchStream", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "destroyStreamingSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestRange", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sessionPlayerIdle", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getBufferedRanges", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "compositeWriteMember", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "compositeReadMember", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "compositeHasMember", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "compositeListMembers", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "compositeEvictMember", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "compositeWriteChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "compositeReadChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readRange", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "compositeGetRanges", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "compositeEvictChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "createVideoMemberStore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "destroyVideoMemberStore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "videoMemberNote", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "videoMemberParentCacheKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "videoMemberId", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "videoMemberRead", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "videoMemberWrite", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "videoMemberFetchThrough", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "videoMemberSignUrl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "videoMemberInvalidateSignedUrl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "warmVideoSection", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "createPlayer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updatePlayerBounds", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playerPlay", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playerPause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playerSeek", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playerSetRate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playerSetVolume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playerSetMuted", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playerSetLoop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playerSetFullscreen", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "destroyPlayer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPlayerTouchEnabled", returnType: CAPPluginReturnPromise),
    ]

    private var caches: [String: MediaCacheKit.MediaCache] = [:]
    /// Each cache's configured `maxInMemoryBodyBytes`, for sizing what `get` bridges.
    private var maxInMemoryBodyBytes: [String: Int64] = [:]
    private var sessions: [String: MediaCacheKit.StreamingSession] = [:]
    private var sessionCaches: [String: String] = [:]
    private var playerHolders: [String: PlayerHolder] = [:]
    // Per-video member stores, keyed by an opaque storeId handed back to JS.
    // Borrow the owning cache's storage + HTTP client, so they MUST be
    // released (destroyVideoMemberStore) before the cache.
    private var videoStores: [String: MediaCacheKit.VideoMemberStore] = [:]
    private var videoStoreNextId = 1

    // Refcounted shared event subscriptions keyed by (cacheId, eventType).
    // First JS subscriber for the pair installs the underlying
    // MediaCacheKit.on() listener; subsequent subscribers share it and
    // bump the refcount. Ensures each real C++ event produces exactly
    // one notifyListeners() call regardless of JS subscriber count,
    // avoiding the K-fold fan-out that Capacitor's broadcast semantics
    // would otherwise produce.
    private class SharedEventSub {
        let cancel: MediaCacheKit.Cancellable
        var refCount: Int
        init(cancel: @escaping @Sendable () -> Void, refCount: Int) {
            self.cancel = cancel
            self.refCount = refCount
        }
    }
    private var sharedSubs: [String: [MediaCacheKit.EventType: SharedEventSub]] = [:]
    private var listenerTypeMap: [String: (cacheId: String, eventType: MediaCacheKit.EventType)] = [:]
    private var listenerCaches: [String: String] = [:]
    private let eventLock = NSLock()
    private var nextId = 1
    private var touchPassthroughView: TouchPassthroughWebView?
    private var playerTouchEnabled: [String: Bool] = [:]
    private var webViewTransparencyConfigured = false

    private struct PlayerHolder {
        let player: AVPlayer
        let playerLayer: AVPlayerLayer
        let containerView: UIView
        let cacheKey: String
        let isBehind: Bool
        let isHLS: Bool
        var timeObserverToken: Any?
        var statusObservation: NSKeyValueObservation?
        // Cancels the push-based core CacheProgress subscription (streaming tier).
        // Invoked on teardown before the backing cache is released.
        var cacheProgressCancel: (() -> Void)?
        var isFullscreen = false
        var savedFrame: CGRect = .zero
        // Desired playback speed, applied on play() (AVPlayer.play() forces 1.0).
        var playbackRate: Double = 1.0
        // Looping is implemented via an end-of-item observer that re-seeks.
        var loop = false
        var loopObserver: NSObjectProtocol?
    }

    private func genId(_ prefix: String) -> String {
        let id = "\(prefix)-\(nextId)"
        nextId += 1
        return id
    }

    // MARK: - Hole-punch: transparent WebView setup

    public override func load() {
        super.load()
    }

    // MARK: - Platform config resolution

    /**
     * Merge platform overrides into the base config.
     * Resolution: shared ← native ← ios.
     */
    private func resolveIOSConfig(_ raw: [String: Any]) -> [String: Any] {
        var merged = raw

        if let nativeOverrides = raw["native"] as? [String: Any] {
            for (key, value) in nativeOverrides { merged[key] = value }
        }
        if let iosOverrides = raw["ios"] as? [String: Any] {
            for (key, value) in iosOverrides { merged[key] = value }
        }

        merged.removeValue(forKey: "web")
        merged.removeValue(forKey: "native")
        merged.removeValue(forKey: "ios")
        merged.removeValue(forKey: "android")

        return merged
    }

    // MARK: - Lifecycle

    @objc func create(_ call: CAPPluginCall) {
        guard let rawConfig = call.getObject("config") else {
            call.reject("config required")
            return
        }

        let config = resolveIOSConfig(rawConfig)

        // `location` resolves through MediaCacheKit, same as React Native and
        // Flutter. Until it did, this hardcoded Caches, so an Ionic app that
        // wanted its media to survive iOS reclaiming the caches directory had
        // no way to say so short of computing an absolute path itself. The SDK
        // also excludes the persistent locations from backup, which matters
        // more here than on Android: Apple asks for it on re-downloadable
        // content and reviews against it.
        let name = config["name"] as? String ?? MCDefaultCacheName
        let basePath = config["basePath"] as? String
            ?? CacheLocation.resolveBasePath(
                location: CacheLocation(rawValue: config["location"] as? String ?? "cache") ?? .cache,
                name: name
            )

        let decayHalfLifeMs = config["decayHalfLifeMs"] as? Int64 ?? 604_800_000
        let sizeWeight = config["sizeWeight"] as? Double ?? 0.0
        let ageWeight = config["ageWeight"] as? Double ?? 0.0

        let evictionPolicy: MediaCacheKit.EvictionPolicy
        if let policyObj = config["evictionPolicy"] as? [String: Any],
           let policyType = policyObj["type"] as? String {
            var policyConfig: [String: Any] = [:]
            for (k, v) in policyObj where k != "type" {
                if let s = v as? String { policyConfig[k] = s }
                else if let b = v as? Bool { policyConfig[k] = b }
                else if let d = v as? Double { policyConfig[k] = d }
                else if let n = v as? NSNumber { policyConfig[k] = n }
            }
            switch policyType {
            case "lru":
                evictionPolicy = LRUEvictionPolicy()
            case "lfu":
                evictionPolicy = LFUEvictionPolicy()
            case "decay":
                evictionPolicy = DecayEvictionPolicy(DecayEvictionConfig(
                    decayHalfLifeMs: (policyConfig["decayHalfLifeMs"] as? NSNumber).map { $0.int64Value } ?? decayHalfLifeMs,
                    sizeWeight: (policyConfig["sizeWeight"] as? NSNumber)?.doubleValue ?? sizeWeight,
                    ageWeight: (policyConfig["ageWeight"] as? NSNumber)?.doubleValue ?? ageWeight
                ))
            default:
                if mc_has_eviction_policy_factory(policyType) != 0 {
                    evictionPolicy = NativeCustomEvictionPolicy(type: policyType, config: policyConfig)
                } else {
                    evictionPolicy = DecayEvictionPolicy()
                }
            }
        } else {
            let evictionPolicyStr = config["evictionPolicy"] as? String ?? "decay"
            switch evictionPolicyStr {
            case "lru":
                evictionPolicy = LRUEvictionPolicy()
            case "lfu":
                evictionPolicy = LFUEvictionPolicy()
            case "decay":
                evictionPolicy = DecayEvictionPolicy(DecayEvictionConfig(
                    decayHalfLifeMs: decayHalfLifeMs,
                    sizeWeight: sizeWeight,
                    ageWeight: ageWeight
                ))
            default:
                if mc_has_eviction_policy_factory(evictionPolicyStr) != 0 {
                    evictionPolicy = NativeCustomEvictionPolicy(type: evictionPolicyStr)
                } else {
                    evictionPolicy = DecayEvictionPolicy(DecayEvictionConfig(
                        decayHalfLifeMs: decayHalfLifeMs,
                        sizeWeight: sizeWeight,
                        ageWeight: ageWeight
                    ))
                }
            }
        }

        let proactiveSweepObj = config["proactiveSweep"] as? [String: Any]
        let proactiveSweep = ProactiveSweepConfig(
            enabled: proactiveSweepObj?["enabled"] as? Bool ?? false,
            targetPercent: proactiveSweepObj?["targetPercent"] as? Double ?? 50.0,
            intervalHours: proactiveSweepObj?["intervalHours"] as? Double ?? 24.0
        )

        let idleDecayObj = config["idleCacheDecay"] as? [String: Any]
        let idleCacheDecay = IdleCacheDecayConfig(
            enabled: idleDecayObj?["enabled"] as? Bool ?? false,
            halfLifeDays: idleDecayObj?["halfLifeDays"] as? Double ?? 7.0,
            minBudgetBytes: idleDecayObj?["minBudgetBytes"] as? Int64 ?? 0,
            sweepIntervalHours: idleDecayObj?["sweepIntervalHours"] as? Double ?? 12.0
        )

        // A shape the caller did not choose stays nil: only an explicit `whole`
        // refuses a chunk-eviction request rather than promoting storage to
        // satisfy it, so defaulting here would turn every cache into a choice.
        let videoStorageMode = (config["videoStorageMode"] as? String).flatMap(VideoShape.init(rawValue:))
        let videoEvictionMode = (config["videoEvictionMode"] as? String).flatMap(VideoShape.init(rawValue:))
        let chunkSizeBytes = (config["chunkSizeBytes"] as? NSNumber)?.int64Value ?? (4 * 1024 * 1024)

        let prefetchObj = config["videoPrefetch"] as? [String: Any]
        let videoPrefetch = VideoPrefetchConfig(
            downloadMode: (prefetchObj?["downloadMode"] as? String) == "full" ? .full : .progressive,
            prefetchBytes: (prefetchObj?["prefetchBytes"] as? NSNumber)?.int64Value ?? 0,
            prefetchSeconds: (prefetchObj?["prefetchSeconds"] as? NSNumber)?.int64Value ?? 0,
            fetchAheadSeconds: (prefetchObj?["fetchAheadSeconds"] as? NSNumber)?.int64Value ?? 0
        )

        var plugins: [NativeCustomCachePlugin] = []
        if let pluginsArr = config["plugins"] as? [Any] {
            for entry in pluginsArr {
                if let s = entry as? String, !s.isEmpty {
                    plugins.append(NativeCustomCachePlugin(type: s))
                } else if let dict = entry as? [String: Any],
                          let t = dict["type"] as? String, !t.isEmpty {
                    var cfg: [String: Any] = [:]
                    for (k, v) in dict where k != "type" {
                        if v is String || v is Bool || v is NSNumber {
                            cfg[k] = v
                        }
                    }
                    plugins.append(NativeCustomCachePlugin(type: t, config: cfg))
                }
            }
        }

        let retry = parseRetryConfig(config["retry"])
        let negativeCache = parseNegativeCacheConfig(config["negativeCache"])

        // Pluggable storage/index backends (design §11): forward a type name +
        // scalar map. MediaCacheKit serialises the map to JSON at the bridge -
        // only a name + scalars cross, never bytes.
        let storageAdapterType = (config["storageAdapterType"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let storageAdapterConfig = config["storageAdapterConfig"] as? [String: Any]
        let indexAdapterType = (config["indexAdapterType"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let indexAdapterConfig = config["indexAdapterConfig"] as? [String: Any]

        // Index write cadence + cross-realm coherence (index-persistence §5).
        let indexPersistence = (config["indexPersistence"] as? [String: Any]).map { m in
            MediaCacheKit.IndexPersistenceConfig(
                mode: m["mode"] as? String ?? "auto",
                debounceMs: (m["debounceMs"] as? NSNumber)?.int64Value ?? 100,
                maxDelayMs: (m["maxDelayMs"] as? NSNumber)?.int64Value ?? 1000,
                maxBatch: (m["maxBatch"] as? NSNumber)?.intValue ?? 256
            )
        }
        let indexCoherence = (config["indexCoherence"] as? [String: Any]).map { m in
            MediaCacheKit.IndexCoherenceConfig(
                shared: m["shared"] as? Bool ?? false,
                readThrough: m["readThrough"] as? Bool ?? false,
                staleMs: (m["staleMs"] as? NSNumber)?.int64Value ?? 0
            )
        }

        // Opt-in storage-pressure eviction (storage-pressure design).
        let storagePressure = (config["storagePressure"] as? [String: Any]).map { m in
            MediaCacheKit.StoragePressureConfig(
                enabled: m["enabled"] as? Bool ?? false,
                thresholdBytes: (m["thresholdBytes"] as? NSNumber)?.int64Value ?? 1024 * 1024 * 1024,
                targetFreeBytes: (m["targetFreeBytes"] as? NSNumber)?.int64Value ?? 2 * 1024 * 1024 * 1024,
                minBudgetBytes: (m["minBudgetBytes"] as? NSNumber)?.int64Value ?? 10 * 1024 * 1024,
                aggressiveness: m["aggressiveness"] as? String ?? "moderate",
                cooldownMs: (m["cooldownMs"] as? NSNumber)?.int64Value ?? 60_000
            )
        }

        // Index sync. Absent = the Swift defaults, which are the same ones the
        // web half applies, so an app that never mentions `sync` gets identical
        // behaviour on both.
        let syncConfig = (config["sync"] as? [String: Any]).map { m in
            MediaCacheKit.SyncConfig(
                onStartup: m["onStartup"] as? Bool ?? true,
                periodic: m["periodic"] as? Bool ?? false,
                intervalMs: (m["intervalMs"] as? NSNumber)?.int64Value ?? 3_600_000,
                removeOrphanedFiles: m["removeOrphanedFiles"] as? Bool ?? false
            )
        } ?? MediaCacheKit.SyncConfig()

        // Allocated before the cache is built so the logger can tag the records
        // the initializer itself emits.
        let cacheId = genId("cache")
        let cacheConfig = MediaCacheKit.CacheConfig(
            basePath: basePath,
            maxSizeBytes: config["maxSizeBytes"] as? Int64 ?? 500 * 1024 * 1024,
            strategy: mapStrategy(config["strategy"]),
            strategies: ((config["strategies"] as? [Any]) ?? []).compactMap { mapRequestStrategy($0) },
            ttl: config["ttl"] as? Int64,
            maxConcurrentDownloads: config["maxConcurrentDownloads"] as? Int ?? 0,
            cleanupIntervalMs: config["cleanupIntervalMs"] as? Int64 ?? 3_600_000,
            downloadProgressIntervalMs: config["downloadProgressIntervalMs"] as? Int ?? 100,
            downloadProgressMinBytes: config["downloadProgressMinBytes"] as? Int64 ?? 0,
            cacheProgressIntervalMs: config["cacheProgressIntervalMs"] as? Int ?? 100,
            cacheProgressMinBytes: config["cacheProgressMinBytes"] as? Int64 ?? 0,
            logLevel: Self.resolveLogLevel(config),
            logger: logForwarder(cacheId: cacheId, config: config),
            forwardTrace: config["forwardTrace"] as? Bool ?? false,
            redactUrls: config["redactUrls"] as? Bool ?? true,
            retry: retry,
            timeouts: MediaCacheKit.TransportTimeouts(dictionary: config["timeouts"]),
            negativeCache: negativeCache,
            evictionPolicy: evictionPolicy,
            proactiveSweep: proactiveSweep,
            idleCacheDecay: idleCacheDecay,
            videoStorageMode: videoStorageMode,
            videoEvictionMode: videoEvictionMode,
            chunkSizeBytes: chunkSizeBytes,
            videoPrefetch: videoPrefetch,
            includeQueryString: config["includeQueryString"] as? Bool ?? true,
            layout: config["layout"] as? String ?? "mirror",
            naming: config["naming"] as? String ?? "original",
            ignoreServerHeaders: config["ignoreServerHeaders"] as? Bool ?? false,
            cookies: config["cookies"] as? Bool ?? true,
            // JS layer normalizes staleIfError to a number (-1 unlimited / 0 never / >0 s).
            staleIfError: (config["staleIfError"] as? NSNumber)?.int64Value,
            maxInMemoryBodyBytes: (config["maxInMemoryBodyBytes"] as? NSNumber)?.int64Value,
            plugins: plugins,
            storageAdapterType: storageAdapterType,
            storageAdapterConfig: storageAdapterConfig,
            indexAdapterType: indexAdapterType,
            indexAdapterConfig: indexAdapterConfig,
            indexPersistence: indexPersistence,
            indexCoherence: indexCoherence,
            storagePressure: storagePressure,
            sync: syncConfig
        )

        let cache = MediaCacheKit.MediaCache(config: cacheConfig)
        caches[cacheId] = cache
        if let cap = cacheConfig.maxInMemoryBodyBytes, cap > 0 { maxInMemoryBodyBytes[cacheId] = cap }
        call.resolve(["cacheId": cacheId])
    }

    @objc func destroy(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId") else {
            call.reject("cacheId required")
            return
        }
        let orphanedSessionIds = sessionCaches.filter { $0.value == cacheId }.map { $0.key }
        for sessionId in orphanedSessionIds {
            sessions.removeValue(forKey: sessionId)
            sessionCaches.removeValue(forKey: sessionId)
        }
        cleanupListenersForCache(cacheId)
        caches.removeValue(forKey: cacheId)
        maxInMemoryBodyBytes.removeValue(forKey: cacheId)
        call.resolve()
    }

    // MARK: - Get / Has

    @objc func get(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let url = call.getString("url") else {
            call.reject("cacheId and url required")
            return
        }

        let opts = call.getObject("options") ?? [:]
        let strategy = mapRequestStrategy(opts["strategy"])
        // JSObject bridges JS numbers as `NSNumber`, not `Int64`. Casting
        // `JSValue?` directly to `Int64?` always fails (compiler warns
        // `cast … always fails`), so coerce via NSNumber instead.
        let ttl = (opts["ttl"] as? NSNumber)?.int64Value ?? -1
        let pinned = opts["pinned"] as? Bool ?? false
        let cacheKey = opts["cacheKey"] as? String
        let ignoreServerHeaders = opts["ignoreServerHeaders"] as? Bool ?? false
        let tags: [String] = (opts["tags"] as? [String]) ?? []
        var headers: [String: String] = [:]
        if let h = opts["headers"] as? [String: String] {
            headers = h
        }
        let includeQueryString = opts["includeQueryString"] as? Bool
        let retry = parseRetryConfig(opts["retry"])
        let timeouts = MediaCacheKit.TransportTimeouts(dictionary: opts["timeouts"])
        let negativeCache = parseNegativeCacheConfig(opts["negativeCache"])
        let requestCap = Self.requestMaxInMemoryBodyBytes(opts)
        let bridgeCap = requestCap ?? maxInMemoryBodyBytes[cacheId] ?? Self.defaultMaxInMemoryBodyBytes
        let priority = mapPriority(opts["priority"] as? String ?? "normal")
        // Change-detection re-render stamp on the entry (parity with put()); the
        // C++ core writes it via applyRequestDefaultsToEntry on every resolve.
        let version = opts["version"] as? String
        // Byte-range slice get() - {fromBytes, toBytes}, toBytes exclusive. Absent ⇒ nil ⇒
        // whole-resource get. Routed into the C++ composite offset path
        // natively (bytes stay native-side; read back with readRange).
        var range: Range<Int64>?
        var rangeSeconds: Range<Double>?
        if let r = opts["range"] as? [String: Any] {
            if let fromBytes = (r["fromBytes"] as? NSNumber)?.int64Value,
               let toBytes = (r["toBytes"] as? NSNumber)?.int64Value,
               toBytes > fromBytes {
                range = fromBytes..<toBytes
            } else if let from = (r["fromSeconds"] as? NSNumber)?.doubleValue,
                      let to = (r["toSeconds"] as? NSNumber)?.doubleValue,
                      to > from {
                // Progressive-MP4 seconds window - native resolves it via the moov.
                rangeSeconds = from..<to
            }
        }

        // Top-level (not inside `options`) because it identifies the caller, not
        // the request - see the JS `getLive`.
        let requestId = UInt64(call.getInt("requestId") ?? 0)

        // `cache.get(...).value` is async, but `DispatchQueue.global().async`
        // expects a synchronous closure. Use a detached `Task` so the
        // structured-concurrency runtime hosts the await; pin to
        // `.userInitiated` to mirror the original QoS intent.
        Task.detached(priority: .userInitiated) {
            do {
                let result = try await cache.get(url, options: GetOptions(
                    strategy: strategy,
                    ttl: ttl,
                    cacheKey: cacheKey,
                    ignoreServerHeaders: ignoreServerHeaders,
                    tags: tags,
                    headers: headers,
                    pinned: pinned,
                    includeQueryString: includeQueryString,
                    version: version,
                    retry: retry,
                    timeouts: timeouts,
                    negativeCache: negativeCache,
                    maxInMemoryBodyBytes: requestCap,
                    priority: priority,
                    range: range,
                    rangeSeconds: rangeSeconds,
                    // Identity of the JS handle behind this fetch, so its
                    // `cancel()` withdraws one caller instead of stopping a
                    // download sibling handles are still waiting for. Absent ⇒ 0
                    // ⇒ no identity (a plain `get` has no handle here).
                    requestId: requestId
                )).value
                var reply: [String: Any] = [
                    "fromCache": result?.fromCache ?? false,
                    "sizeBytes": result?.sizeBytes ?? 0,
                    "cacheKey": result?.cacheKey ?? "",
                ]
                // A body with no file (network-only, or stored by an adapter
                // that keeps no files) has nothing for the webview to load, so
                // it crosses as base64 and the JS side wraps it in a blob: URL.
                // A ranged one, or one too large to cross, keeps the empty src.
                if let result, result.isInMemory {
                    reply["src"] = ""
                    reply["body"] = try result.data().base64EncodedString()
                } else if let result, !result.hasSrc, result.sizeBytes <= bridgeCap,
                          let stored = try? result.data() {
                    reply["src"] = ""
                    reply["body"] = stored.base64EncodedString()
                } else {
                    reply["src"] = result?.src ?? ""
                }
                call.resolve(reply)
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func has(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        call.resolve(["value": cache.has(cacheKey)])
    }

    @objc func put(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        // url MAY be nil - that signals a key-only put. The JS proxy
        // already guards `cacheKey` for url-less puts but we re-check
        // here so any direct native invocation gets the same error
        // shape every other SDK enforces.
        let url = call.getString("url")
        let opts = call.getObject("options") ?? [:]
        let cacheKey = opts["cacheKey"] as? String
        if (url?.isEmpty ?? true) && (cacheKey?.isEmpty ?? true) {
            call.reject("put: cacheKey is required when url is null")
            return
        }
        let dataB64 = call.getString("data") ?? ""
        let data = Data(base64Encoded: dataB64) ?? Data()

        let strategy = mapStrategy(opts["strategy"])
        // See `get(...)` - JSObject bridges JS numbers as NSNumber, not Int64.
        let ttl = (opts["ttl"] as? NSNumber)?.int64Value
        let pinned = opts["pinned"] as? Bool ?? false
        let ignoreServerHeaders = opts["ignoreServerHeaders"] as? Bool ?? false
        let tags: [String] = (opts["tags"] as? [String]) ?? []
        let headers: [String: String] = (opts["headers"] as? [String: String]) ?? [:]
        let includeQueryString = opts["includeQueryString"] as? Bool
        let retry = parseRetryConfig(opts["retry"])
        let priority = mapPriority(opts["priority"] as? String ?? "normal")
        let credentials = opts["credentials"] as? String
        let naming = opts["naming"] as? String
        let filename = opts["filename"] as? String
        let version = opts["version"] as? String

        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let cacheKey = try cache.put(url, data: data, options: PutOptions(
                    strategy: strategy,
                    ttl: ttl,
                    cacheKey: cacheKey,
                    ignoreServerHeaders: ignoreServerHeaders,
                    tags: tags,
                    headers: headers,
                    pinned: pinned,
                    includeQueryString: includeQueryString,
                    priority: priority,
                    retry: retry,
                    credentials: credentials,
                    naming: naming,
                    filename: filename,
                    version: version
                ))
                if cacheKey.isEmpty {
                    call.reject("put: native returned empty key")
                } else {
                    call.resolve(["cacheKey": cacheKey])
                }
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func putFromPath(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let url = call.getString("url")
        let opts = call.getObject("options") ?? [:]
        let cacheKey = opts["cacheKey"] as? String
        if (url?.isEmpty ?? true) && (cacheKey?.isEmpty ?? true) {
            call.reject("putFromPath: cacheKey is required when url is null")
            return
        }
        guard let srcPath = call.getString("srcPath"), !srcPath.isEmpty else {
            call.reject("putFromPath: srcPath is required")
            return
        }
        let move = call.getBool("move") ?? false

        let strategy = mapStrategy(opts["strategy"])
        // See `get(...)` - JSObject bridges JS numbers as NSNumber, not Int64.
        let ttl = (opts["ttl"] as? NSNumber)?.int64Value
        let pinned = opts["pinned"] as? Bool ?? false
        let ignoreServerHeaders = opts["ignoreServerHeaders"] as? Bool ?? false
        let tags: [String] = (opts["tags"] as? [String]) ?? []
        let headers: [String: String] = (opts["headers"] as? [String: String]) ?? [:]
        let includeQueryString = opts["includeQueryString"] as? Bool
        let retry = parseRetryConfig(opts["retry"])
        let priority = mapPriority(opts["priority"] as? String ?? "normal")
        let credentials = opts["credentials"] as? String
        let naming = opts["naming"] as? String
        let filename = opts["filename"] as? String
        let version = opts["version"] as? String

        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let cacheKey = try cache.put(url, filePath: srcPath, move: move, options: PutOptions(
                    strategy: strategy,
                    ttl: ttl,
                    cacheKey: cacheKey,
                    ignoreServerHeaders: ignoreServerHeaders,
                    tags: tags,
                    headers: headers,
                    pinned: pinned,
                    includeQueryString: includeQueryString,
                    priority: priority,
                    retry: retry,
                    credentials: credentials,
                    naming: naming,
                    filename: filename,
                    version: version
                ))
                if cacheKey.isEmpty {
                    call.reject("putFromPath: native returned empty key")
                } else {
                    call.resolve(["cacheKey": cacheKey])
                }
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func getEntry(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        if let entry = cache.getEntry(for: cacheKey) {
            call.resolve(serializeCacheEntry(entry))
        } else {
            call.resolve()
        }
    }

    // MARK: - Negative cache

    @objc func getFailure(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let urlOrCacheKey = call.getString("urlOrCacheKey") else {
            call.reject("cacheId and urlOrCacheKey required")
            return
        }
        // `record` is always present, `null` when nothing is known: a bare
        // `null` cannot be a Capacitor result, so the shape has to be a wrapper.
        guard let r = cache.getFailure(urlOrCacheKey) else {
            call.resolve(["record": NSNull()])
            return
        }
        call.resolve(["record": [
            "status": r.status,
            "errorCode": r.errorCode,
            "reason": r.reason,
            "firstFailedAt": r.firstFailedAt,
            "lastFailedAt": r.lastFailedAt,
            "consecutive": r.consecutive,
            "suppressUntil": r.suppressUntil,
            "suppressedHits": r.suppressedHits,
        ]])
    }

    @objc func clearFailure(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let urlOrCacheKey = call.getString("urlOrCacheKey") else {
            call.reject("cacheId and urlOrCacheKey required")
            return
        }
        call.resolve(["cleared": cache.clearFailure(urlOrCacheKey)])
    }

    @objc func clearFailures(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        call.resolve(["count": cache.clearFailures()])
    }

    // MARK: - Invalidation

    @objc func invalidate(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        cache.invalidate(cacheKey, mode: Self.invalidationMode(call))
        call.resolve()
    }

    private static func invalidationMode(_ call: CAPPluginCall) -> MediaCacheKit.InvalidationMode {
        (call.getBool("soft") ?? false) ? .soft : .hard
    }

    @objc func revalidate(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        let force = call.getBool("force") ?? false
        Task.detached(priority: .userInitiated) {
            let r = await cache.revalidate(cacheKey, force: force)
            var out: [String: Any] = ["status": r.status.rawValue, "cacheKey": r.cacheKey]
            if let error = r.error { out["error"] = error }
            if let errorCode = r.errorCode { out["errorCode"] = errorCode }
            if let reason = r.reason { out["reason"] = reason }
            call.resolve(out)
        }
    }

    @objc func invalidateMany(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let cacheKeys = (call.getArray("cacheKeys") as? [String]) ?? []
        call.resolve(["count": cache.invalidateMany(cacheKeys, mode: Self.invalidationMode(call))])
    }

    @objc func invalidateByTag(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let tag = call.getString("tag") else {
            call.reject("cacheId and tag required")
            return
        }
        let count = cache.invalidateByTag(tag, mode: Self.invalidationMode(call))
        call.resolve(["count": count])
    }

    @objc func clear(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        cache.clear()
        call.resolve()
    }

    // MARK: - Pin / Unpin

    @objc func pin(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        cache.pin(cacheKey)
        call.resolve()
    }

    @objc func unpin(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        cache.unpin(cacheKey)
        call.resolve()
    }

    // MARK: - Stats / Metrics

    @objc func stats(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let s = cache.stats
        call.resolve([
            "totalSizeBytes": s.totalSizeBytes,
            "maxSizeBytes": s.maxSizeBytes,
            "entryCount": s.entryCount,
            "usagePercent": s.usagePercent,
            "activeDownloads": s.activeDownloads,
            "queuedDownloads": s.queuedDownloads,
        ])
    }

    @objc func metrics(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let m = cache.metrics
        call.resolve([
            "totalRequests": m.totalRequests,
            "cacheHits": m.cacheHits,
            "cacheMisses": m.cacheMisses,
            "hitRate": m.hitRate,
            "totalBytesDownloaded": m.totalBytesDownloaded,
            "totalBytesServedFromCache": m.totalBytesServedFromCache,
            "bandwidthSaved": m.bandwidthSaved,
            "bandwidthSavedPercent": m.bandwidthSavedPercent,
            "avgCacheLatencyMs": m.avgCacheLatencyMs,
            "avgNetworkLatencyMs": m.avgNetworkLatencyMs,
            "totalErrors": m.totalErrors,
            "totalRetries": m.totalRetries,
            "failedDownloads": m.failedDownloads,
            "activeDownloads": m.activeDownloads,
            "queuedDownloads": m.queuedDownloads,
            "completedDownloads": m.completedDownloads,
            "suppressedRequests": m.suppressedRequests,
            "activeFailures": m.activeFailures,
        ])
    }

    @objc func resetMetrics(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        cache.resetMetrics()
        call.resolve()
    }

    // MARK: - List / Sync / Chunks

    @objc func listAll(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let entries = cache.entries.map { serializeCacheEntry($0) }
        call.resolve(["entries": entries])
    }

    @objc func listChunks(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        let chunks = cache.listChunks(cacheKey).map { serializeCacheEntry($0) }
        call.resolve(["entries": chunks])
    }

    @objc func setVideoEvictionMode(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey"),
              let mode = (call.getString("mode")).flatMap(VideoShape.init(rawValue:)) else {
            call.reject("cacheId, cacheKey, and mode ('whole' | 'chunk') required")
            return
        }
        call.resolve(["value": cache.setVideoEvictionMode(cacheKey, mode: mode)])
    }

    @objc func getTotalSize(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        let size = cache.entries.first(where: { $0.cacheKey == cacheKey })?.totalSize ?? -1
        call.resolve(["size": size])
    }

    @objc func sync(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let removeOrphans = call.getBool("removeOrphans") ?? true
        let r = cache.sync(removeOrphans: removeOrphans)
        call.resolve([
            "orphanedEntries": r.orphanedEntries,
            "orphanedFiles": r.orphanedFiles,
            "removedFiles": r.removedFiles,
        ])
    }

    // MARK: - Downloads

    @objc func enqueueDownload(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey"),
              let url = call.getString("url") else {
            call.reject("cacheId, cacheKey, and url required")
            return
        }
        let priority = mapPriority(call.getString("priority") ?? "normal")
        cache.enqueueDownload(
            cacheKey: cacheKey,
            url: url,
            fromBytes: Int64(call.getInt("fromBytes") ?? -1),
            toBytes: Int64(call.getInt("toBytes") ?? -1),
            priority: priority
        )
        call.resolve()
    }

    /// `requestId` present ⇒ one caller withdrawing (a JS handle's `cancel()`),
    /// which stops the download only if nobody else is waiting on it. Absent or 0
    /// ⇒ the unconditional `cancelDownload(cacheKey)`.
    @objc func cancelDownload(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        let requestId = UInt64(call.getInt("requestId") ?? 0)
        if requestId != 0 {
            cache.cancelDownload(cacheKey, requestId: requestId)
        } else {
            cache.cancelDownload(cacheKey)
        }
        call.resolve()
    }

    @objc func cancelAllDownloads(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        cache.cancelAllDownloads()
        call.resolve()
    }

    /// Release the resources backing a resolved `src` - a web-only effect
    /// (revokes blob URLs minted by the web shim's `get()`). On iOS the
    /// resolved src is a `file://` path owned by the cache index, so there
    /// is nothing to free: resolve as a no-op so cross-platform code can
    /// call `release()` unconditionally.
    @objc func release(_ call: CAPPluginCall) {
        call.resolve()
    }

    /// Reprioritise an in-flight download. Args: `cacheId`, `cacheKey`,
    /// `priority` (0=high, 1=normal, 2=low, 3=background - same int
    /// mapping the rest of the cross-platform bindings use).
    /// No-op when the key has no in-flight download (engine guard).
    /// Used by `Handle.setPriority(...)` from the JS proxy.
    @objc func setPriority(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        let priority = call.getInt("priority") ?? 1
        let prio = DownloadPriority(rawValue: Int32(priority)) ?? .normal
        cache.setPriority(forCacheKey: cacheKey, priority: prio)
        call.resolve()
    }

    /// Subscription-driven producer cadence (design §10). The JS aggregator
    /// (`NativeProgressCadence`) computed the finest `everyMs` across live
    /// subscribers of `(kind, key)` and pushes the resolved value here; the
    /// MediaCacheKit facade forwards it to the C++ coalescer. `kind`: 0 =
    /// downloadProgress, 1 = cacheProgress; `cacheKey` = cache key or `"*"`.
    @objc func setProgressCadence(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        let kind = call.getInt("kind") ?? 0
        let intervalMs = call.getInt("intervalMs") ?? -1
        let minBytes = Int64(call.getInt("minBytes") ?? -1)
        cache.setProgressCadence(kind: kind, cacheKey: cacheKey, intervalMs: intervalMs, minBytes: minBytes)
        call.resolve()
    }

    /// Relax a cadence override set via `setProgressCadence` back to the
    /// configured default once the finest observer unsubscribes.
    @objc func clearProgressCadence(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        let kind = call.getInt("kind") ?? 0
        cache.clearProgressCadence(kind: kind, cacheKey: cacheKey)
        call.resolve()
    }

    /// Resolve the cache key for `(url, options)` *without* dispatching
    /// a fetch. Lets the JS `Handle` install per-key listeners *before*
    /// calling `get()` so a fast cache-hit can't fire events between the
    /// two calls. Honours the explicit-cacheKey precedence and the
    /// `includeQueryString` cache-default fallback exactly as
    /// `cache.get(...)` does.
    @objc func resolveCacheKey(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let url = call.getString("url") else {
            call.reject("cacheId and url required")
            return
        }
        // `GetOptions` exposes its fields as `let` properties (the type
        // is `Sendable`), so build the value once with the call's args
        // rather than mutating after construction.
        let ckRaw = call.getString("cacheKey")
        let cacheKey: String? = (ckRaw?.isEmpty == false) ? ckRaw : nil
        let opts = GetOptions(
            cacheKey: cacheKey,
            includeQueryString: call.getBool("includeQueryString")
        )
        let resolved = cache.cacheKey(forUrl: url, options: opts)
        call.resolve(["cacheKey": resolved])
    }

    // MARK: - Sweep / Activity

    @objc func markActive(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        cache.markActive()
        call.resolve()
    }

    @objc func flushIndex(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        cache.flushIndex()
        call.resolve()
    }

    @objc func checkStoragePressure(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let deviceFreeBytes = (call.getValue("deviceFreeBytes") as? NSNumber)?.int64Value ?? -1
        let signalled = call.getBool("signalled") ?? false
        let evicted = cache.checkStoragePressure(
            deviceFreeBytes: deviceFreeBytes, signalled: signalled)
        call.resolve(["evictedBytes": evicted])
    }

    @objc func runProactiveSweep(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let evicted = cache.runProactiveSweep()
        call.resolve(["evicted": evicted])
    }

    @objc func runIdleSweep(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let evicted = cache.runIdleSweep()
        call.resolve(["evicted": evicted])
    }

    @objc func runBackgroundSweep(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let evicted = cache.runBackgroundSweep()
        call.resolve(["evicted": evicted])
    }

    // MARK: - Events

    @objc func on(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let eventTypeStr = call.getString("eventType") else {
            call.reject("cacheId and eventType required")
            return
        }
        let eventType = mapEventType(eventTypeStr)

        // Decide under the lock whether we're the first subscriber for
        // this (cacheId, eventType) pair. If so, we'll register the
        // underlying MediaCacheKit.on() after dropping the lock (since
        // cache.on may acquire its own locks). Subsequent subscribers
        // simply bump the refcount.
        var needsNativeRegistration = false
        let listenerId = genId("listener")
        eventLock.lock()
        var typeMap = sharedSubs[cacheId] ?? [:]
        if let existing = typeMap[eventType] {
            existing.refCount += 1
        } else {
            needsNativeRegistration = true
        }
        listenerTypeMap[listenerId] = (cacheId, eventType)
        listenerCaches[listenerId] = cacheId
        sharedSubs[cacheId] = typeMap
        eventLock.unlock()

        if needsNativeRegistration {
            let cancel = cache.on(eventType) { [weak self] event in
                var data: [String: Any] = [
                    "cacheId": cacheId,
                    "type": self?.reverseEventType(event.type) ?? "error",
                    "cacheKey": event.cacheKey,
                    "sizeBytes": event.sizeBytes,
                    "percent": event.percent,
                    // Carried so the JS-side `Handle` can byte-delta gate
                    // its throttler without a second round-trip. Mirrors
                    // the field on every cross-platform `CacheEvent`.
                    "bytesReceived": event.bytesReceived,
                    "totalBytes": event.totalBytes,
                ]
                // Set only on the event types that carry them - JS
                // zero-defaults what is absent, so the common progress
                // payload keeps its old wire shape. `reason` is the failure
                // discriminant on the negative-cache types and the cause on
                // an eviction; the trio is negative-cache only.
                if let reason = event.reason { data["reason"] = reason }
                if event.httpStatus != 0 { data["httpStatus"] = event.httpStatus }
                if event.consecutiveFailures != 0 {
                    data["consecutiveFailures"] = event.consecutiveFailures
                }
                if event.suppressUntil != 0 {
                    data["suppressUntil"] = event.suppressUntil
                }
                self?.notifyListeners("MediaCacheEvent", data: data)
            }
            var cancelToDrop: MediaCacheKit.Cancellable? = nil
            eventLock.lock()
            typeMap = sharedSubs[cacheId] ?? [:]
            if let winner = typeMap[eventType] {
                // Lost the race – adopt the winning sub, drop ours.
                winner.refCount += 1
                cancelToDrop = cancel
            } else {
                typeMap[eventType] = SharedEventSub(cancel: cancel, refCount: 1)
                sharedSubs[cacheId] = typeMap
            }
            eventLock.unlock()
            cancelToDrop?()
        }

        call.resolve(["listenerId": listenerId])
    }

    @objc func removeCacheListener(_ call: CAPPluginCall) {
        guard let _ = call.getString("cacheId"),
              let listenerId = call.getString("listenerId") else {
            call.reject("cacheId and listenerId required")
            return
        }

        var cancelToCall: MediaCacheKit.Cancellable? = nil
        eventLock.lock()
        if let pair = listenerTypeMap.removeValue(forKey: listenerId) {
            listenerCaches.removeValue(forKey: listenerId)
            if var typeMap = sharedSubs[pair.cacheId], let sub = typeMap[pair.eventType] {
                sub.refCount -= 1
                if sub.refCount <= 0 {
                    cancelToCall = sub.cancel
                    typeMap.removeValue(forKey: pair.eventType)
                    sharedSubs[pair.cacheId] = typeMap
                }
            }
        }
        eventLock.unlock()
        cancelToCall?()
        call.resolve()
    }

    // MARK: - Streaming

    @objc func createStreamingSession(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey"),
              let url = call.getString("url") else {
            call.reject("cacheId, cacheKey, and url required")
            return
        }
        // Single streaming option bundle (StreamingSessionOptions) → first-class
        // cache entry. Signed-URL resolvers can't cross the Capacitor bridge, so
        // streaming threads the serializable subset; callers needing signed
        // streaming resolve the URL in JS and pass the resolved `url`.
        let opts = call.getObject("options") ?? [:]
        let session = cache.createSession(cacheKey: cacheKey, url: url,
                                          options: buildStreamingOptions(opts))
        let sessionId = genId("session")
        sessions[sessionId] = session
        sessionCaches[sessionId] = cacheId

        call.resolve(["sessionId": sessionId])
    }

    @objc func prefetchStream(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let url = call.getString("url") else {
            call.reject("cacheId and url required")
            return
        }
        let opts = call.getObject("options") ?? [:]
        let streamOpts = buildStreamingOptions(opts)
        // Url-first: the cache key comes from options.cacheKey (falling back
        // to the URL).
        cache.prefetchStream(url, options: streamOpts)
        call.resolve()
    }

    @objc func destroyStreamingSession(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId") else {
            call.reject("sessionId required")
            return
        }
        sessions.removeValue(forKey: sessionId)
        sessionCaches.removeValue(forKey: sessionId)
        call.resolve()
    }

    @objc func requestRange(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId"),
              let session = sessions[sessionId] else {
            call.reject("sessionId required")
            return
        }
        let fromBytes = Int64(call.getInt("fromBytes") ?? 0)
        let toBytes = Int64(call.getInt("toBytes") ?? -1)
        session.requestRange(fromBytes: fromBytes, toBytes: toBytes)
        call.resolve()
    }

    @objc func sessionPlayerIdle(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId"),
              let session = sessions[sessionId] else {
            call.reject("sessionId required")
            return
        }
        session.playerIdle()
        call.resolve()
    }

    @objc func getBufferedRanges(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId and cacheKey required")
            return
        }
        let ranges = cache.bufferedRanges(for: cacheKey).map { r -> [String: Any] in
            ["fromBytes": r.fromBytes, "toBytes": r.toBytes]
        }
        call.resolve(["ranges": ranges])
    }

    // MARK: - Inline video player
    //
    // Supports two positioning modes controlled by the `playerPosition` option:
    // - "overlay" (default): native view above the WebView as a positioned overlay.
    // - "behind": native view below a transparent WebView (hole-punch pattern).
    // JS sends updatePlayerBounds on scroll/resize to keep them aligned.

    /// Undo the JS half's `toWebViewSrc`, which routes the core's bare path
    /// through `Capacitor.convertFileSrc` so an `<img>`/`fetch()` can load it.
    /// That shape is wrong for a media player: `capacitor://localhost/…` is a
    /// custom scheme only the WKWebView's handler understands, so AVFoundation
    /// cannot open it. The outbound counterpart of `stripFileUriScheme` on the
    /// `put()` side.
    ///
    /// Only a bridge URL is rewritten. A streaming proxy URL, or a path a
    /// `cacheWillRead` plugin chose, is handed back untouched.
    private func localPathFromWebViewSrc(_ src: String) -> String {
        if src.hasPrefix("file://") {
            return URL(string: src)?.path ?? String(src.dropFirst("file://".count))
        }
        let bridgePrefix = "/_capacitor_file_"
        // `URLComponents.path` is already percent-decoded, which is what
        // `URL(fileURLWithPath:)` wants - `toWebViewSrc` encodes each segment.
        guard let comps = URLComponents(string: src),
              comps.path.hasPrefix(bridgePrefix) else { return src }
        return String(comps.path.dropFirst(bridgePrefix.count))
    }

    @objc func createPlayer(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let urlString = call.getString("url"),
              let url = URL(string: urlString) else {
            call.reject("cacheId and url required")
            return
        }

        let rawPosition = call.getString("playerPosition")
        let isBehind = rawPosition == "behind"
        // Download-then-play (simple tier): caller already ran get(); `localSrc`
        // is the finished local file. Play it with a plain AVPlayerItem - no
        // resource loader / cache data source - but reuse the same overlay
        // (hole-punch) stacking as streaming.
        let isDownload = call.getString("playbackMode") == "download"
        let localSrc = call.getString("localSrc")
        // Streaming tier only: the single StreamingSessionOptions bundle carries
        // the `get()` request shape plus the streaming-only fields (downloadMode,
        // prefetch*, fetchAheadSeconds, videoStorageMode, videoEvictionMode,
        // chunkSizeBytes) and makes the streamed video a first-class cache entry.
        // Signed-URL resolvers can't cross the bridge - resolve in JS and pass
        // the resolved `url`.
        var streamOptions: StreamingSessionOptions?
        if !isDownload {
            streamOptions = buildStreamingOptions(call.getObject("options") ?? [:])
        }
        // Explicit format override (parity with Android `options.format` / RN): wins
        // over URL-extension sniffing for signed manifest URLs with no extension.
        // DASH isn't supported on iOS, so only `"hls"` is meaningful.
        let formatOverride = (call.getObject("options")?["format"] as? String)?.lowercased()
        let muted = call.getBool("muted") ?? false
        let loop = call.getBool("loop") ?? false
        let volume = call.getDouble("volume") ?? 1.0
        let rate = call.getDouble("rate") ?? 1.0
        logFor(cacheId).debug(LogEvents.videoPlaybackState, [
            LogFields.reason: "player-created",
            LogFields.cacheKey: urlString,
            LogFields.mode: isBehind ? "behind" : "overlay",
        ])

        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let rootView = self.bridge?.viewController?.view,
                  let webView = self.bridge?.webView else {
                call.reject("Unable to access view hierarchy")
                return
            }

            // Resolve the cache key exactly as get()/put() do: an explicit
            // options.cacheKey wins, else the URL is normalised honoring
            // includeQueryString. Keys the streaming write/read path and the
            // CacheProgress subscription identically to the rest of the API, so a
            // user-supplied cacheKey is honored for video too.
            let keyOpts = call.getObject("options") ?? [:]
            let ckRaw = keyOpts["cacheKey"] as? String
            let explicitCacheKey: String? = (ckRaw?.isEmpty == false) ? ckRaw : nil
            let cacheKey = isDownload
                ? url.absoluteString
                : cache.cacheKey(forUrl: urlString, options: GetOptions(
                    cacheKey: explicitCacheKey,
                    includeQueryString: keyOpts["includeQueryString"] as? Bool))
            let isHLS: Bool
            if let fmt = formatOverride, !fmt.isEmpty {
                isHLS = fmt == "hls"
            } else {
                let ext = url.pathExtension.lowercased()
                isHLS = ext == "m3u8" || ext == "m3u"
            }
            let playerItem: AVPlayerItem
            if isDownload {
                let fileSrc = localPathFromWebViewSrc(localSrc ?? urlString)
                let fileURL: URL
                if fileSrc.contains("://") {
                    fileURL = URL(string: fileSrc) ?? URL(fileURLWithPath: fileSrc)
                } else {
                    fileURL = URL(fileURLWithPath: fileSrc)
                }
                playerItem = AVPlayerItem(url: fileURL)
            } else {
                playerItem = cache.playerItem(
                    for: url,
                    cacheKey: cacheKey,
                    isHLS: isHLS,
                    options: streamOptions ?? StreamingSessionOptions()
                )
            }
            let player = AVPlayer(playerItem: playerItem)
            player.isMuted = muted
            player.volume = Float(volume)
            let playerLayer = AVPlayerLayer(player: player)
            playerLayer.videoGravity = .resizeAspect

            let containerView = UIView(frame: .zero)
            containerView.backgroundColor = .black
            containerView.clipsToBounds = true
            playerLayer.frame = containerView.bounds
            containerView.layer.addSublayer(playerLayer)

            if isBehind {
                if !self.webViewTransparencyConfigured {
                    webView.isOpaque = false
                    webView.backgroundColor = .clear
                    webView.scrollView.backgroundColor = .clear
                    self.webViewTransparencyConfigured = true
                }
                rootView.insertSubview(containerView, belowSubview: webView)
            } else {
                rootView.addSubview(containerView)
            }

            let playerId = self.genId("player")
            self.playerTouchEnabled[playerId] = true

            // Playhead loop: AVPlayer position isn't event-driven, so the playback
            // tick (currentTime/duration/isPlaying) stays a light poll. Cache
            // progress is NOT polled here - it rides the push subscription below.
            let timeToken = player.addPeriodicTimeObserver(
                forInterval: CMTime(seconds: 0.25, preferredTimescale: 600),
                queue: .main
            ) { [weak self, weak player] time in
                guard let self = self, let player = player else { return }
                let ct = time.seconds.isNaN ? 0 : time.seconds
                let dur = player.currentItem?.duration.seconds ?? 0
                let validDur = dur.isNaN ? 0 : dur
                self.notifyListeners("videoPlaybackEvent", data: [
                    "playerId": playerId,
                    "currentTime": ct,
                    "duration": validDur,
                    "isPlaying": player.rate > 0,
                    "cacheKey": cacheKey,
                ])
            }

            // Cache progress (byte ranges) - streaming tier only; the download
            // tier plays a finished local file with no live cache. Push-based:
            // the core emits coalesced .cacheProgress as bytes land, keyed by the
            // resolved cacheKey (no polling).
            var cacheProgressCancel: (() -> Void)?
            if !isDownload {
                cacheProgressCancel = cache.onCacheProgress(for: cacheKey) { [weak self] progress in
                    guard let self = self else { return }
                    let ranges = progress.ranges.map { ["fromBytes": $0.fromBytes, "toBytes": $0.toBytes] }
                    self.notifyListeners("videoCacheProgress", data: [
                        "playerId": playerId,
                        "cachedBytes": progress.cachedBytes,
                        "totalSize": progress.totalSize,
                        "percent": progress.percent,
                        "ranges": ranges,
                        "cacheKey": cacheKey,
                    ])
                }
            }

            let statusObs = playerItem.observe(\.status, options: [.new]) { [weak self, weak player] item, _ in
                guard let self = self, let player = player else { return }
                if item.status == .readyToPlay {
                    let dur = item.duration.seconds
                    self.notifyListeners("videoPlaybackEvent", data: [
                        "playerId": playerId,
                        "currentTime": 0,
                        "duration": dur.isNaN ? 0 : dur,
                        "isPlaying": player.rate > 0,
                        "cacheKey": cacheKey,
                    ])
                } else if item.status == .failed {
                    // Also logged, not only broadcast: createPlayer() has long
                    // since resolved, so a host that registered no listener
                    // would otherwise see the video stop for no stated reason.
                    self.logFor(cacheId).error(LogEvents.videoSessionFailed, [
                        LogFields.cacheKey: cacheKey,
                        LogFields.reason: "player-item-failed",
                        LogFields.error: item.error?.localizedDescription ?? "unknown",
                    ])
                    self.notifyListeners("videoPlaybackEvent", data: [
                        "playerId": playerId,
                        "error": item.error?.localizedDescription ?? "Unknown error",
                        "cacheKey": cacheKey,
                    ])
                }
            }

            self.playerHolders[playerId] = PlayerHolder(
                player: player,
                playerLayer: playerLayer,
                containerView: containerView,
                cacheKey: cacheKey,
                isBehind: isBehind,
                isHLS: isHLS,
                timeObserverToken: timeToken,
                statusObservation: statusObs,
                cacheProgressCancel: cacheProgressCancel,
                playbackRate: rate
            )
            if loop { self.setPlayerLoop(playerId: playerId, enabled: true) }

            call.resolve(["playerId": playerId, "cacheKey": cacheKey])
        }
    }

    @objc func updatePlayerBounds(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              let holder = playerHolders[playerId] else {
            call.reject("playerId required")
            return
        }

        if holder.isFullscreen {
            call.resolve()
            return
        }

        let dpr = CGFloat(bridge?.webView?.window?.screen.scale ?? UIScreen.main.scale)
        let rawX = CGFloat(call.getFloat("x") ?? 0)
        let rawY = CGFloat(call.getFloat("y") ?? 0)
        let rawW = CGFloat(call.getFloat("width") ?? 0)
        let rawH = CGFloat(call.getFloat("height") ?? 0)
        let x = rawX / dpr
        let y = rawY / dpr
        let width = rawW / dpr
        let height = rawH / dpr
        let clipTop:   CGFloat? = call.getFloat("clipTop").map   { CGFloat($0) / dpr }
        let clipBottom: CGFloat? = call.getFloat("clipBottom").map { CGFloat($0) / dpr }
        let clipLeft:  CGFloat? = call.getFloat("clipLeft").map  { CGFloat($0) / dpr }
        let clipRight: CGFloat? = call.getFloat("clipRight").map { CGFloat($0) / dpr }

        DispatchQueue.main.async {
            holder.containerView.frame = CGRect(x: x, y: y, width: width, height: height)
            holder.playerLayer.frame = holder.containerView.bounds

            if holder.isBehind {
                // Compute visible rect of the container (intersection with clip edges)
                var maskX: CGFloat = 0
                var maskY: CGFloat = 0
                var maskW: CGFloat = width
                var maskH: CGFloat = height

                if let ct = clipTop, y < ct {
                    let overflow = ct - y
                    maskY = overflow
                    maskH -= overflow
                }
                if let cb = clipBottom, y + height > cb {
                    maskH -= (y + height - cb)
                }
                if let cl = clipLeft, x < cl {
                    let overflow = cl - x
                    maskX = overflow
                    maskW -= overflow
                }
                if let cr = clipRight, x + width > cr {
                    maskW -= (x + width - cr)
                }

                if maskW <= 0 || maskH <= 0 {
                    holder.containerView.isHidden = true
                } else {
                    holder.containerView.isHidden = false
                    let mask = CAShapeLayer()
                    mask.path = UIBezierPath(rect: CGRect(x: maskX, y: maskY, width: maskW, height: maskH)).cgPath
                    holder.containerView.layer.mask = mask
                }
            }
        }
        call.resolve()
    }

    /// Wire (or tear down) the end-of-item loop observer for a player. Looping
    /// re-seeks to zero and resumes at the configured rate.
    private func setPlayerLoop(playerId: String, enabled: Bool) {
        guard var holder = playerHolders[playerId] else { return }
        if enabled {
            if holder.loopObserver == nil {
                holder.loopObserver = NotificationCenter.default.addObserver(
                    forName: .AVPlayerItemDidPlayToEndTime,
                    object: holder.player.currentItem,
                    queue: .main
                ) { [weak self] _ in
                    guard let self = self, let h = self.playerHolders[playerId] else { return }
                    h.player.seek(to: .zero)
                    if h.playbackRate > 0 { h.player.rate = Float(h.playbackRate) } else { h.player.play() }
                }
            }
        } else if let obs = holder.loopObserver {
            NotificationCenter.default.removeObserver(obs)
            holder.loopObserver = nil
        }
        holder.loop = enabled
        playerHolders[playerId] = holder
    }

    @objc func playerPlay(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              let holder = playerHolders[playerId] else {
            call.reject("playerId required")
            return
        }
        if holder.playbackRate > 0 {
            holder.player.rate = Float(holder.playbackRate)
        } else {
            holder.player.play()
        }
        call.resolve()
    }

    @objc func playerSetMuted(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              let holder = playerHolders[playerId] else {
            call.reject("playerId required")
            return
        }
        holder.player.isMuted = call.getBool("muted") ?? false
        call.resolve()
    }

    @objc func playerSetVolume(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              let holder = playerHolders[playerId] else {
            call.reject("playerId required")
            return
        }
        let volume = call.getDouble("volume") ?? 1.0
        holder.player.volume = Float(max(0.0, min(1.0, volume)))
        call.resolve()
    }

    @objc func playerSetRate(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              var holder = playerHolders[playerId] else {
            call.reject("playerId required")
            return
        }
        let rate = call.getDouble("rate") ?? 1.0
        holder.playbackRate = rate > 0 ? rate : 1.0
        playerHolders[playerId] = holder
        // Only change the live rate if currently playing (avoid forcing playback).
        if holder.player.rate > 0 {
            holder.player.rate = Float(holder.playbackRate)
        }
        call.resolve()
    }

    @objc func playerSetLoop(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              playerHolders[playerId] != nil else {
            call.reject("playerId required")
            return
        }
        setPlayerLoop(playerId: playerId, enabled: call.getBool("loop") ?? false)
        call.resolve()
    }

    @objc func playerPause(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              let holder = playerHolders[playerId] else {
            call.reject("playerId required")
            return
        }
        holder.player.pause()
        call.resolve()
    }

    @objc func playerSeek(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              let holder = playerHolders[playerId] else {
            call.reject("playerId required")
            return
        }
        let positionMs = call.getInt("positionMs") ?? 0
        let time = CMTime(value: Int64(positionMs), timescale: 1000)
        holder.player.seek(to: time)
        call.resolve()
    }

    @objc func playerSetFullscreen(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              var holder = playerHolders[playerId] else {
            call.reject("playerId required")
            return
        }
        let fullscreen = call.getBool("fullscreen") ?? false

        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let rootView = self.bridge?.viewController?.view,
                  let webView = self.bridge?.webView else { return }

            if fullscreen && !holder.isFullscreen {
                holder.savedFrame = holder.containerView.frame
                holder.isFullscreen = true
                self.playerHolders[playerId] = holder

                rootView.insertSubview(holder.containerView, aboveSubview: webView)
                holder.containerView.frame = rootView.bounds
                holder.playerLayer.frame = holder.containerView.bounds
            } else if !fullscreen && holder.isFullscreen {
                holder.isFullscreen = false
                self.playerHolders[playerId] = holder

                if holder.isBehind {
                    rootView.insertSubview(holder.containerView, belowSubview: webView)
                } else {
                    rootView.addSubview(holder.containerView)
                }
                holder.containerView.frame = holder.savedFrame
                holder.playerLayer.frame = holder.containerView.bounds
            }
        }
        call.resolve()
    }

    @objc func destroyPlayer(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              var holder = playerHolders.removeValue(forKey: playerId) else {
            call.reject("playerId required")
            return
        }
        playerTouchEnabled.removeValue(forKey: playerId)
        if let token = holder.timeObserverToken {
            holder.player.removeTimeObserver(token)
            holder.timeObserverToken = nil
        }
        holder.statusObservation?.invalidate()
        holder.statusObservation = nil
        // Drop the push subscription before the cache it targets is torn down.
        holder.cacheProgressCancel?()
        holder.cacheProgressCancel = nil
        if let obs = holder.loopObserver {
            NotificationCenter.default.removeObserver(obs)
            holder.loopObserver = nil
        }

        let wasHLS = holder.isHLS
        let cacheId = call.getString("cacheId")

        DispatchQueue.main.async { [weak self] in
            holder.player.pause()
            holder.containerView.removeFromSuperview()

            if wasHLS, let cacheId = cacheId, let cache = self?.caches[cacheId] {
                cache.releaseHlsProxy()
            }
        }
        call.resolve()
    }

    @objc func setPlayerTouchEnabled(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId") else {
            call.reject("playerId required")
            return
        }
        playerTouchEnabled[playerId] = call.getBool("enabled") ?? true
        call.resolve()
    }

    /// Returns the player container view if the point falls within its bounds
    /// and touch passthrough is enabled for that player.
    func playerView(at point: CGPoint) -> UIView? {
        for (playerId, holder) in playerHolders {
            guard playerTouchEnabled[playerId] == true else { continue }
            guard !holder.isFullscreen else { continue }
            if holder.containerView.frame.contains(point) {
                return holder.containerView
            }
        }
        return nil
    }

    // MARK: - Helpers

    // Marshals a [MediaCacheKit.CacheEntry] (the cache index/listing
    // metadata record - `cacheKey`, `url`, `totalSize`, `cachedBytes`, …) into
    // the JS-side wire format. NOT the resolved [MediaCacheKit.CachedMedia]
    // returned by `(try await cache.get().value)`, which only carries `{ src, fromCache,
    // sizeBytes, key }`.
    private func serializeCacheEntry(_ e: MediaCacheKit.CacheEntry) -> [String: Any] {
        var obj: [String: Any] = [
            "cacheKey": e.cacheKey,
            "url": e.url,
            "totalSize": e.totalSize,
            "cachedBytes": e.cachedBytes,
            "complete": e.complete,
            "createdAt": Int64(e.createdAt.timeIntervalSince1970 * 1000),
            "lastAccessedAt": Int64(e.lastAccessedAt.timeIntervalSince1970 * 1000),
            "expiresAt": e.expiresAt.map { Int64($0.timeIntervalSince1970 * 1000) } ?? 0,
            "pinned": e.pinned,
            "chunkIndex": e.chunkIndex,
            "chunkCount": e.chunkCount,
            "cachedChunkCount": e.cachedChunkCount,
        ]
        if let m = e.videoEvictionMode { obj["videoEvictionMode"] = m.rawValue }
        if let f = e.filename { obj["filename"] = f }
        // Top-level rather than in the envelope below: an item carries tags
        // regardless of what request shape created it, which is how both cores
        // store them.
        obj["tags"] = e.tags
        // ── requestDefaults envelope ──────────────────────────────────
        // Mirrors the wire shape emitted by the Android plugin and the
        // RN/Flutter bridges. Surfaces persistable [PutOptions] /
        // [GetOptions] so JS-side consumers can replay the same request
        // shape on a refetch.
        var rd: [String: Any] = ["refetchable": e.requestDefaults.refetchable]
        if let s = e.requestDefaults.strategy {
            rd["strategy"] = s.type
        }
        if let p = e.requestDefaults.priority {
            rd["priority"] = priorityToWireString(p)
        }
        if let b = e.requestDefaults.ignoreServerHeaders { rd["ignoreServerHeaders"] = b }
        if let b = e.requestDefaults.includeQueryString { rd["includeQueryString"] = b }
        if let s = e.requestDefaults.credentials { rd["credentials"] = s }
        if let s = e.requestDefaults.naming { rd["naming"] = s }
        if let s = e.requestDefaults.version { rd["version"] = s }
        if let h = e.requestDefaults.headers, !h.isEmpty { rd["headers"] = h }
        // MediaCacheKit keeps this as the JSON string the C ABI handed it;
        // decoded here so the JS side receives the same object shape it passes
        // in, rather than a string it would have to parse itself.
        if let js = e.requestDefaults.retryConfigJson,
           let data = js.data(using: .utf8),
           let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            rd["retry"] = parsed
        }
        obj["requestDefaults"] = rd
        return obj
    }

    private func priorityToWireString(_ p: MediaCacheKit.DownloadPriority) -> String {
        switch p {
        case .high: return "high"
        case .normal: return "normal"
        case .low: return "low"
        case .background: return "background"
        }
    }

    private func cleanupListenersForCache(_ cacheId: String) {
        var cancels: [MediaCacheKit.Cancellable] = []
        eventLock.lock()
        if let typeMap = sharedSubs.removeValue(forKey: cacheId) {
            for (_, sub) in typeMap { cancels.append(sub.cancel) }
        }
        // Drop any JS-side listenerIds that pointed at this cache.
        let lidsToRemove = listenerCaches.filter { $0.value == cacheId }.keys
        for lid in lidsToRemove {
            listenerCaches.removeValue(forKey: lid)
            listenerTypeMap.removeValue(forKey: lid)
        }
        eventLock.unlock()
        for c in cancels { c() }
    }

    // MARK: - Composite members (control-plane + opt-in Layer-2 bytes)

    @objc func compositeWriteMember(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId],
              let parentCacheKey = call.getString("parentCacheKey"),
              let memberId = call.getString("memberId") else {
            call.reject("cacheId, parentCacheKey, memberId required"); return
        }
        let data = Data(base64Encoded: call.getString("data") ?? "") ?? Data()
        let ttl = (call.getObject("options")?["ttlSec"] as? NSNumber)?.int64Value
            ?? Int64(call.getInt("ttlSec") ?? -1)
        DispatchQueue.global(qos: .userInitiated).async {
            cache.composite(parentCacheKey).write(memberId: memberId, data: data, ttl: ttl)
            call.resolve()
        }
    }

    @objc func compositeReadMember(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId],
              let parentCacheKey = call.getString("parentCacheKey"),
              let memberId = call.getString("memberId") else {
            call.reject("cacheId, parentCacheKey, memberId required"); return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let bytes = cache.composite(parentCacheKey).read(memberId: memberId)
            call.resolve(["data": bytes?.base64EncodedString() as Any? ?? NSNull()])
        }
    }

    @objc func compositeHasMember(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId],
              let parentCacheKey = call.getString("parentCacheKey"),
              let memberId = call.getString("memberId") else {
            call.reject("cacheId, parentCacheKey, memberId required"); return
        }
        call.resolve(["value": cache.composite(parentCacheKey).has(memberId: memberId)])
    }

    @objc func compositeListMembers(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId],
              let parentCacheKey = call.getString("parentCacheKey") else {
            call.reject("cacheId, parentCacheKey required"); return
        }
        let members = cache.composite(parentCacheKey).list().map { m -> [String: Any] in
            ["id": m.id, "offset": m.offset, "length": m.length, "present": m.present]
        }
        call.resolve(["members": members])
    }

    @objc func compositeEvictMember(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId],
              let parentCacheKey = call.getString("parentCacheKey"),
              let memberId = call.getString("memberId") else {
            call.reject("cacheId, parentCacheKey, memberId required"); return
        }
        cache.composite(parentCacheKey).evict(memberId: memberId)
        call.resolve()
    }

    // MARK: - Composite Layer-1 offset chunks (opt-in byte read/write)

    @objc func compositeWriteChunk(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId, cacheKey required"); return
        }
        let data = Data(base64Encoded: call.getString("data") ?? "") ?? Data()
        let offset = Int64(call.getInt("offset") ?? -1)
        DispatchQueue.global(qos: .userInitiated).async {
            cache.composite(cacheKey).writeChunk(offset: offset, data: data)
            call.resolve()
        }
    }

    @objc func compositeReadChunk(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId, cacheKey required"); return
        }
        let offset = Int64(call.getInt("offset") ?? -1)
        let length = Int64(call.getInt("length") ?? -1)
        DispatchQueue.global(qos: .userInitiated).async {
            let bytes = cache.composite(cacheKey).readChunk(offset: offset, length: length)
            call.resolve(["data": bytes?.base64EncodedString() as Any? ?? NSNull()])
        }
    }

    /// `[fromBytes, toBytes)` of an entry's bytes, across chunk boundaries.
    /// Waits up to 10 s for bytes a download is still writing; `data` is null
    /// if the window is not complete by then.
    @objc func readRange(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId, cacheKey required"); return
        }
        let fromBytes = Int64(call.getInt("fromBytes") ?? -1)
        let toBytes = Int64(call.getInt("toBytes") ?? -1)
        guard fromBytes >= 0, toBytes > fromBytes else {
            call.reject("fromBytes >= 0 and toBytes > fromBytes required"); return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let bytes = cache.readRange(cacheKey: cacheKey, fromBytes: fromBytes, toBytes: toBytes)
            call.resolve(["data": bytes?.base64EncodedString() as Any? ?? NSNull()])
        }
    }

    @objc func compositeGetRanges(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId, cacheKey required"); return
        }
        let ranges = cache.composite(cacheKey).ranges().map { r -> [String: Any] in
            ["fromBytes": r.fromBytes, "toBytes": r.toBytes]
        }
        call.resolve(["ranges": ranges])
    }

    @objc func compositeEvictChunk(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId],
              let cacheKey = call.getString("cacheKey") else {
            call.reject("cacheId, cacheKey required"); return
        }
        let offset = Int64(call.getInt("offset") ?? -1)
        let length = Int64(call.getInt("length") ?? -1)
        DispatchQueue.global(qos: .userInitiated).async {
            cache.composite(cacheKey).evictChunk(offset: offset, length: length)
            call.resolve()
        }
    }

    // MARK: - VideoMemberStore (per-video control-plane)

    @objc func createVideoMemberStore(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId] else {
            call.reject("cacheId required"); return
        }
        let cfg = call.getObject("config") ?? [:]
        var config = VideoMemberStoreConfig()
        config.strategy = mapRequestStrategy(cfg["strategy"]) ?? cache.strategy
        config.manifestTtl = (cfg["manifestTtl"] as? NSNumber)?.int64Value
        config.segmentTtl = (cfg["segmentTtl"] as? NSNumber)?.int64Value
        config.keyTtl = (cfg["keyTtl"] as? NSNumber)?.int64Value
        if let h = cfg["headers"] as? [String: String] { config.headers = h }
        config.includeQueryString = cfg["includeQueryString"] as? Bool ?? true
        if let ck = cfg["cacheKey"] as? String, !ck.isEmpty { config.cacheKey = ck }
        config.videoEvictionMode = (cfg["videoEvictionMode"] as? String).flatMap(VideoShape.init(rawValue:))
        config.chunkSizeBytes = (cfg["chunkSizeBytes"] as? NSNumber)?.int64Value ?? 0
        config.format = cfg["format"] as? String
        // Parent-entry request defaults (mirror the get() options mapping).
        config.ttl = (cfg["ttl"] as? NSNumber)?.int64Value
        if let tags = cfg["tags"] as? [String] { config.tags = tags }
        config.pinned = cfg["pinned"] as? Bool ?? false
        if let p = cfg["priority"] as? String { config.priority = mapPriority(p) }
        config.credentials = cfg["credentials"] as? String
        config.version = cfg["version"] as? String
        config.ignoreServerHeaders = cfg["ignoreServerHeaders"] as? Bool
        config.retry = parseRetryConfig(cfg["retry"])
        config.timeouts = MediaCacheKit.TransportTimeouts(dictionary: cfg["timeouts"])
        // Resolver inherits the cache-level resolver (per-store JS resolvers are
        // a documented follow-up on the Capacitor bridge).
        let store = cache.createVideoMemberStore(config)
        let storeId = "vms-\(videoStoreNextId)"
        videoStoreNextId += 1
        videoStores[storeId] = store
        call.resolve(["storeId": storeId])
    }

    @objc func destroyVideoMemberStore(_ call: CAPPluginCall) {
        if let storeId = call.getString("storeId") { videoStores.removeValue(forKey: storeId) }
        call.resolve()
    }

    // Warm a SECTION of an HLS/DASH video into the store's composite entry -
    // the native control-plane: bytes never cross the bridge. `fromSeconds`/`toSeconds`
    // omitted (or toSeconds <= fromSeconds) warm the whole video.
    @objc func warmVideoSection(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"), let cache = caches[cacheId] else {
            call.reject("cacheId required"); return
        }
        // The member store is optional - omit `storeId` for the implicit-store form.
        guard let url = call.getString("url") else {
            call.reject("url required"); return
        }
        let fromSeconds = call.getDouble("fromSeconds") ?? -1
        let toSeconds = call.getDouble("toSeconds") ?? -1
        let bitrate = Self.parseBitrate(call.getString("bitrate"),
                                        cap: call.getDouble("bitrate"))
        let format = call.getString("format")
        let store = call.getString("storeId").flatMap { videoStores[$0] }
        DispatchQueue.global(qos: .userInitiated).async {
            let r: WarmSectionResult
            if let store = store {
                r = cache.warmVideoSection(store, url: url, fromSeconds: fromSeconds,
                                           toSeconds: toSeconds, bitrate: bitrate)
            } else {
                r = cache.warmVideoSection(url, options: WarmVideoSectionOptions(
                    fromSeconds: fromSeconds, toSeconds: toSeconds, bitrate: bitrate, format: format))
            }
            call.resolve([
                "membersWarmed": r.membersWarmed,
                "membersFailed": r.membersFailed,
            ])
        }
    }

    /// Read the JS `bitrate` option into the string form
    /// `MediaCache.warmVideoSection` takes (`'highest'`/`'lowest'`/`'auto'` or a
    /// bits/sec cap). A numeric `bitrate` (older callers) is coerced to its string.
    private static func parseBitrate(_ name: String?, cap: Double?) -> String {
        if let cap = cap { return String(Int64(cap)) }
        return name ?? "highest"
    }

    // (fromBytes < 0 or toBytes <= fromBytes) → no range; otherwise a closed
    // half-open `[fromBytes, toBytes)`. The Capacitor tier supports closed byte
    // ranges only - open-ended (`#fromBytes-`) member ids are a documented follow-up
    // (native players address segments with closed ranges).
    private func rangeFromInts(_ call: CAPPluginCall) -> Range<Int64>? {
        let s = Int64(call.getInt("fromBytes") ?? -1)
        let e = Int64(call.getInt("toBytes") ?? -1)
        guard s >= 0, e > s else { return nil }
        return s..<e
    }

    @objc func videoMemberNote(_ call: CAPPluginCall) {
        guard let store = videoStores[call.getString("storeId") ?? ""],
              let url = call.getString("url") else { call.reject("storeId, url required"); return }
        store.note(url: url, isManifest: call.getBool("isManifest") ?? false)
        call.resolve()
    }

    @objc func videoMemberParentCacheKey(_ call: CAPPluginCall) {
        guard let store = videoStores[call.getString("storeId") ?? ""] else {
            call.reject("storeId required"); return
        }
        call.resolve(["parentCacheKey": store.parentCacheKey])
    }

    @objc func videoMemberId(_ call: CAPPluginCall) {
        guard let store = videoStores[call.getString("storeId") ?? ""],
              let url = call.getString("url") else { call.reject("storeId, url required"); return }
        call.resolve(["memberId": store.memberId(forUrl: url, range: rangeFromInts(call))])
    }

    @objc func videoMemberRead(_ call: CAPPluginCall) {
        guard let store = videoStores[call.getString("storeId") ?? ""],
              let url = call.getString("url") else { call.reject("storeId, url required"); return }
        let range = rangeFromInts(call)
        DispatchQueue.global(qos: .userInitiated).async {
            let bytes = store.read(url: url, range: range)
            call.resolve(["data": bytes?.base64EncodedString() as Any? ?? NSNull()])
        }
    }

    @objc func videoMemberWrite(_ call: CAPPluginCall) {
        guard let store = videoStores[call.getString("storeId") ?? ""],
              let url = call.getString("url") else { call.reject("storeId, url required"); return }
        let data = Data(base64Encoded: call.getString("data") ?? "") ?? Data()
        let kind = mapMemberKind(call.getString("kind"))
        let range = rangeFromInts(call)
        DispatchQueue.global(qos: .userInitiated).async {
            store.write(url: url, data: data, kind: kind, range: range)
            call.resolve()
        }
    }

    @objc func videoMemberFetchThrough(_ call: CAPPluginCall) {
        guard let store = videoStores[call.getString("storeId") ?? ""],
              let url = call.getString("url") else { call.reject("storeId, url required"); return }
        let kind = mapMemberKind(call.getString("kind"))
        let range = rangeFromInts(call)
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let bytes = try store.fetchThrough(url: url, kind: kind, range: range)
                call.resolve(["data": bytes.base64EncodedString()])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func videoMemberSignUrl(_ call: CAPPluginCall) {
        guard let store = videoStores[call.getString("storeId") ?? ""],
              let url = call.getString("url") else { call.reject("storeId, url required"); return }
        call.resolve(["url": store.signUrl(url, forceRefresh: call.getBool("forceRefresh") ?? false)])
    }

    @objc func videoMemberInvalidateSignedUrl(_ call: CAPPluginCall) {
        guard let store = videoStores[call.getString("storeId") ?? ""],
              let url = call.getString("url") else { call.reject("storeId, url required"); return }
        store.invalidateSignedUrl(url)
        call.resolve()
    }

    private func mapMemberKind(_ s: String?) -> MediaCacheKit.MemberKind {
        switch s {
        case "manifest": return .manifest
        case "key": return .key
        default: return .segment
        }
    }

    /// The log for a cache - the cache's own, so plugin-side records share its
    /// sink, threshold and redaction. Silent for calls naming a cache that is
    /// already gone, which teardown races produce and which must not crash.
    private func logFor(_ cacheId: String?) -> MediaCacheKit.MediaCacheLog {
        guard let cacheId, let cache = caches[cacheId] else { return .silent }
        return cache.log
    }

    /// `logLevel` as the JS layer sends it; `warn` when unset or unrecognised.
    private static func resolveLogLevel(_ config: [String: Any]) -> MediaCacheKit.LogLevel {
        switch (config["logLevel"] as? String)?.lowercased() {
        case "trace": return .trace
        case "debug": return .debug
        case "info": return .info
        case "warn": return .warn
        case "error": return .error
        case "silent": return .silent
        default: return .warn
        }
    }

    /// The name JavaScript knows a level by.
    private static func levelName(_ level: MediaCacheKit.LogLevel) -> String {
        switch level {
        case .trace: return "trace"
        case .debug: return "debug"
        case .info: return "info"
        case .warn: return "warn"
        case .error: return "error"
        case .silent: return "silent"
        @unknown default: return "info"
        }
    }

    /// A sink that carries records from the Swift SDK and the C++ core under it
    /// up to the app's WebView logger, so one sink installed in JavaScript covers
    /// the whole stack rather than just its WebView third.
    ///
    /// Nil when the host installed no JS logger: the SDK and core then write to
    /// the unified log themselves and nothing is serialized into the WebView.
    ///
    /// Called from arbitrary threads. Levelling and URL redaction already
    /// happened before the record got here.
    private func logForwarder(cacheId: String, config: [String: Any]) -> MediaCacheKit.MediaCacheLogger? {
        guard config["forwardLogs"] as? Bool ?? false else { return nil }
        return MediaCacheKit.ClosureMediaCacheLogger { [weak self] level, event, context in
            self?.notifyListeners("MediaCacheLogEvent", data: [
                "cacheId": cacheId,
                "level": Self.levelName(level),
                "event": event,
                // Capacitor serializes this dictionary to JSON; anything that is
                // not a JSON scalar goes across as its description rather than
                // being dropped along with the whole record.
                "context": context.mapValues { value -> Any in
                    switch value {
                    case let v as String: return v
                    case let v as Bool: return v
                    case let v as NSNumber: return v
                    default: return String(describing: value)
                    }
                },
            ])
        }
    }

    private func mapStrategy(_ value: Any?) -> MediaCacheKit.CacheStrategy {
        mapRequestStrategy(value) ?? .cacheFirst
    }

    /// A type string or a `{ type, …options }` object. `nil` when JS omitted
    /// the strategy, so the engine falls through to the entry's strategy, then
    /// the cache default.
    private func mapRequestStrategy(_ value: Any?) -> MediaCacheKit.CacheStrategy? {
        if let type = value as? String {
            return type.isEmpty ? nil : MediaCacheKit.CacheStrategy(type: type)
        }
        guard let descriptor = value as? [String: Any],
              let type = descriptor["type"] as? String, !type.isEmpty else { return nil }
        var config: [String: MediaCacheKit.StrategyOption] = [:]
        for (key, option) in descriptor where key != "type" {
            if let option = strategyOption(option) { config[key] = option }
        }
        return MediaCacheKit.CacheStrategy(type: type, config: config)
    }

    /// `nil` for anything that isn't a scalar.
    private func strategyOption(_ value: Any) -> MediaCacheKit.StrategyOption? {
        switch value {
        case let n as NSNumber where CFGetTypeID(n) == CFBooleanGetTypeID():
            return .bool(n.boolValue)
        case let n as NSNumber where CFNumberIsFloatType(n):
            return .double(n.doubleValue)
        case let n as NSNumber:
            return .int(n.int64Value)
        case let s as String:
            return .string(s)
        default:
            return nil
        }
    }

    /// Build a ``StreamingSessionOptions`` from a JS-facing streaming option
    /// bundle (the `get()` request shape - strategy/priority as strings, headers
    /// as an object, retry as an object - plus the streaming-only fields
    /// `downloadMode`/`prefetchBytes`/`prefetchSeconds`/`fetchAheadSeconds`/
    /// `videoStorageMode`/`videoEvictionMode`/`chunkSizeBytes`). Shared by
    /// `createStreamingSession`, `prefetchStream`, and the `createPlayer`
    /// streaming tier. An absent strategy stays nil (MediaCacheKit resolves it
    /// to the cache default). An absent video shape stays nil rather than becoming
    /// `whole`, which the core reads as a deliberate refusal of chunk eviction.
    private func buildStreamingOptions(_ opts: [String: Any]) -> StreamingSessionOptions {
        let downloadModeStr = opts["downloadMode"] as? String ?? "progressive"
        let downloadMode: MediaCacheKit.VideoDownloadMode = downloadModeStr == "full" ? .full : .progressive
        let request = GetOptions(
            strategy: mapRequestStrategy(opts["strategy"]),
            ttl: (opts["ttl"] as? NSNumber)?.int64Value ?? -1,
            cacheKey: opts["cacheKey"] as? String,
            ignoreServerHeaders: opts["ignoreServerHeaders"] as? Bool ?? false,
            tags: (opts["tags"] as? [String]) ?? [],
            headers: (opts["headers"] as? [String: String]) ?? [:],
            pinned: opts["pinned"] as? Bool ?? false,
            includeQueryString: opts["includeQueryString"] as? Bool,
            retry: parseRetryConfig(opts["retry"]),
            timeouts: MediaCacheKit.TransportTimeouts(dictionary: opts["timeouts"]),
            maxInMemoryBodyBytes: Self.requestMaxInMemoryBodyBytes(opts),
            priority: mapPriority(opts["priority"] as? String ?? "normal")
        )
        return StreamingSessionOptions(
            request: request,
            downloadMode: downloadMode,
            prefetchBytes: (opts["prefetchBytes"] as? NSNumber)?.int64Value ?? 0,
            prefetchSeconds: (opts["prefetchSeconds"] as? NSNumber)?.int64Value ?? 0,
            fetchAheadSeconds: (opts["fetchAheadSeconds"] as? NSNumber)?.int64Value ?? 0,
            videoStorageMode: (opts["videoStorageMode"] as? String).flatMap(VideoShape.init(rawValue:)),
            videoEvictionMode: (opts["videoEvictionMode"] as? String).flatMap(VideoShape.init(rawValue:)),
            chunkSizeBytes: (opts["chunkSizeBytes"] as? NSNumber)?.int64Value ?? 0,
            bitrate: opts["bitrate"] as? String
        )
    }

    /// Parse a Capacitor-serialised retry dict (mirrors the two-lane
    /// `RetryConfig` in the JS definitions) into a strongly-typed
    /// ``RetryConfig``. `nil` fields are preserved so the native layer can
    /// sparse-merge each lane onto cache defaults.
    private func parseRetryConfig(_ raw: Any?) -> MediaCacheKit.RetryConfig? {
        guard let obj = raw as? [String: Any] else { return nil }

        func parseBackoff(_ lane: [String: Any]) -> MediaCacheKit.RetryBackoff? {
            guard let s = lane["backoff"] as? String else { return nil }
            switch s {
            case "fixed": return .fixed
            case "linear": return .linear
            case "exponential": return .exponential
            default: return nil
            }
        }

        var http: MediaCacheKit.HttpRetryConfig?
        if let lane = obj["http"] as? [String: Any] {
            let perStatus: [Int: StatusCodeRetryConfig]? = {
                guard let raw = lane["perStatusCode"] as? [String: Any] else { return nil }
                var out: [Int: StatusCodeRetryConfig] = [:]
                for (k, v) in raw {
                    guard let code = Int(k), let entry = v as? [String: Any] else { continue }
                    out[code] = StatusCodeRetryConfig(
                        retry: entry["retry"] as? Bool,
                        backoffMs: (entry["backoffMs"] as? NSNumber)?.int64Value,
                        maxRetries: entry["maxRetries"] as? Int
                    )
                }
                return out.isEmpty ? nil : out
            }()
            http = HttpRetryConfig(
                enabled: lane["enabled"] as? Bool,
                maxRetries: lane["maxRetries"] as? Int,
                backoff: parseBackoff(lane),
                backoffDelayMs: (lane["backoffDelayMs"] as? NSNumber)?.int64Value,
                maxBackoffDelayMs: (lane["maxBackoffDelayMs"] as? NSNumber)?.int64Value,
                backoffJitter: lane["backoffJitter"] as? Double,
                perStatusCode: perStatus
            )
        }

        var transport: MediaCacheKit.TransportRetryConfig?
        if let lane = obj["transport"] as? [String: Any] {
            transport = TransportRetryConfig(
                enabled: lane["enabled"] as? Bool,
                maxRetries: lane["maxRetries"] as? Int,
                waitForReconnect: lane["waitForReconnect"] as? Bool,
                reconnectWaitMs: (lane["reconnectWaitMs"] as? NSNumber)?.int64Value,
                backoff: parseBackoff(lane),
                backoffDelayMs: (lane["backoffDelayMs"] as? NSNumber)?.int64Value,
                maxBackoffDelayMs: (lane["maxBackoffDelayMs"] as? NSNumber)?.int64Value,
                backoffJitter: lane["backoffJitter"] as? Double
            )
        }

        if http == nil && transport == nil { return nil }
        return RetryConfig(transport: transport, http: http)
    }

    private func parseNegativeCacheConfig(_ raw: Any?) -> MediaCacheKit.NegativeCacheConfig? {
        guard let obj = raw as? [String: Any] else { return nil }

        let perStatus: [Int: StatusNegativeCacheConfig]? = {
            guard let raw = obj["perStatusCode"] as? [String: Any] else { return nil }
            var out: [Int: StatusNegativeCacheConfig] = [:]
            for (k, v) in raw {
                guard let code = Int(k), let entry = v as? [String: Any] else { continue }
                out[code] = StatusNegativeCacheConfig(
                    remember: entry["remember"] as? Bool,
                    after: entry["after"] as? Int,
                    ttlSeconds: (entry["ttlSeconds"] as? NSNumber)?.int64Value,
                    maxTtlSeconds: (entry["maxTtlSeconds"] as? NSNumber)?.int64Value
                )
            }
            return out.isEmpty ? nil : out
        }()

        let backoff: MediaCacheKit.RetryBackoff? = {
            switch obj["backoff"] as? String {
            case "fixed": return .fixed
            case "linear": return .linear
            case "exponential": return .exponential
            default: return nil
            }
        }()

        return NegativeCacheConfig(
            enabled: obj["enabled"] as? Bool,
            consult: obj["consult"] as? Bool,
            remember: obj["remember"] as? Bool,
            after: obj["after"] as? Int,
            ttlSeconds: (obj["ttlSeconds"] as? NSNumber)?.int64Value,
            maxTtlSeconds: (obj["maxTtlSeconds"] as? NSNumber)?.int64Value,
            backoff: backoff,
            honorServerHeaders: obj["honorServerHeaders"] as? Bool,
            transport: obj["transport"] as? Bool,
            perStatusCode: perStatus,
            maxEntries: obj["maxEntries"] as? Int,
            retainAfterExpirySeconds: (obj["retainAfterExpirySeconds"] as? NSNumber)?.int64Value
        )
    }

    private func mapPriority(_ s: String) -> MediaCacheKit.DownloadPriority {
        switch s {
        case "high": return .high
        case "low": return .low
        case "background": return .background
        default: return .normal
        }
    }

    private func mapEventType(_ s: String) -> MediaCacheKit.EventType {
        switch s {
        case "mediaRequested": return .mediaRequested
        case "downloadStarted": return .downloadStarted
        case "downloadProgress": return .downloadProgress
        case "downloadCompleted": return .downloadCompleted
        case "downloadFailed": return .downloadFailed
        case "downloadCancelled": return .downloadCancelled
        case "cacheHit": return .cacheHit
        case "cacheMiss": return .cacheMiss
        case "cacheStored": return .cacheStored
        case "cacheEvicted": return .cacheEvicted
        case "cacheExpired": return .cacheExpired
        case "cacheInvalidated": return .cacheInvalidated
        case "cacheCleared": return .cacheCleared
        case "cacheSyncOrphaned": return .cacheSyncOrphaned
        case "cacheSyncCompleted": return .cacheSyncCompleted
        case "entryRevalidated": return .entryRevalidated
        case "fetchSuppressed": return .fetchSuppressed
        case "failureRemembered": return .failureRemembered
        case "failureCleared": return .failureCleared
        default: return .error
        }
    }

    private func reverseEventType(_ t: MediaCacheKit.EventType) -> String {
        switch t {
        case .mediaRequested: return "mediaRequested"
        case .downloadStarted: return "downloadStarted"
        case .downloadProgress: return "downloadProgress"
        case .downloadCompleted: return "downloadCompleted"
        case .downloadFailed: return "downloadFailed"
        case .downloadCancelled: return "downloadCancelled"
        case .cacheHit: return "cacheHit"
        case .cacheMiss: return "cacheMiss"
        case .cacheStored: return "cacheStored"
        case .cacheEvicted: return "cacheEvicted"
        case .cacheExpired: return "cacheExpired"
        case .cacheInvalidated: return "cacheInvalidated"
        case .cacheCleared: return "cacheCleared"
        case .cacheSyncOrphaned: return "cacheSyncOrphaned"
        case .cacheSyncCompleted: return "cacheSyncCompleted"
        case .error: return "error"
        case .entryRevalidated: return "entryRevalidated"
        case .fetchSuppressed: return "fetchSuppressed"
        case .failureRemembered: return "failureRemembered"
        case .failureCleared: return "failureCleared"
        @unknown default: return "error"
        }
    }
}

// MARK: - Touch passthrough

import WebKit

/// Transparent overlay that sits above the WebView and routes touches:
/// - If the touch lands in a native player region → forward to the player
/// - Otherwise → forward to the WebView (return nil so it passes through)
class TouchPassthroughWebView: UIView {
    weak var plugin: MediaCachePlugin?
    weak var originalWebView: WKWebView?

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard let plugin = plugin else {
            return nil
        }

        if let playerView = plugin.playerView(at: point) {
            let converted = convert(point, to: playerView)
            return playerView.hitTest(converted, with: event) ?? playerView
        }

        // Pass through to the WebView below
        return nil
    }
}
