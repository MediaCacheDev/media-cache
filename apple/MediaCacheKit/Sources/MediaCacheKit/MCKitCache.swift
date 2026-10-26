import AVFoundation
import CMediaCache
import Foundation

/// `@objc` facade over a MediaCacheKit ``MediaCache`` for ObjC/ObjC++ framework
/// bridges (e.g. the React Native module + player view) that can't reference the
/// pure-Swift ``MediaCache`` type directly.
///
/// Ownership model (Android parity): the bridge builds the C++
/// `mediacache::MediaCache*` itself (keeping its rich ObjC++ config logic), then
/// **transfers ownership** to this facade via ``init(adoptingHandle:)``.
/// MediaCacheKit then owns the native cache; the bridge stores this facade and
/// **borrows** ``cppHandle`` for the hot paths (the JSI `InstanceRegistry`, the
/// imperative C++ calls, and the player). One C++ instance, many borrowers.
@objc(MCKitCache)
public final class MCKitCache: NSObject {
    /// The owned SDK cache. A stable identity (not a throwaway), so the HLS proxy
    /// - a refcounted singleton that retains its bound cache - stays valid for the
    /// lifetime of this facade.
    public let cache: MediaCache

    /// Adopt a C++ `mediacache::MediaCache*` (cast to a raw pointer), taking
    /// ownership.
    @objc public init(adoptingHandle handle: UnsafeMutableRawPointer) {
        let native = MCNativeCache(adoptingHandle: handle)
        self.cache = MediaCache(adopting: native)
        super.init()
    }

    /// Create **and own** the native cache from a single JSON config document
    /// (the canonical JS/RN config shape parsed by the shared C++
    /// `parseMediaCacheConfigJson`). This is the "SDK creates *and* owns the
    /// cache" path: framework bridges pass their config as JSON instead of
    /// hand-building a `MediaCacheConfig` in ObjC++ and adopting the handle. The
    /// SDK creates the platform HTTP client and a connectivity observer
    /// internally.
    ///
    /// A cache-level signed-URL resolver is intentionally NOT exposed here: it
    /// can't be a plain-JSON value, and surfacing the ObjC `MCSignedUrlResolverBlock`
    /// typedef through this `@objc` Swift facade leaks it into the generated
    /// `MediaCacheKit-Swift.h` where framework TUs can't see it. The hybrid
    /// bridges (RN/Flutter) resolve signed URLs per `VideoMemberStore` instead, so
    /// none need a cache-level resolver here. Callers that genuinely need one can
    /// use `MCNativeCache(configJSON:resolveSignedUrl:)` directly.
    ///
    /// Returns nil if `configJSON` is non-empty but not a parseable JSON object.
    @objc public init?(configJSON: String) {
        guard let native = MCNativeCache(configJSON: configJSON,
                                         resolveSignedUrl: nil) else {
            return nil
        }
        self.cache = MediaCache(adopting: native)
        super.init()
    }

    /// As above, with somewhere for the core's log records to go.
    ///
    /// The level and the redaction flag travel inside `configJSON`; the sink
    /// cannot, so bridges whose host installed a logger - a JavaScript one in
    /// React Native, a Dart one in Flutter - hand it over here. With no handler
    /// the core writes to the unified log itself, which is what `logLevel`
    /// alone should give you.
    ///
    /// Note for ObjC++ callers: this puts `MCLogHandler` in the generated
    /// `MediaCacheKit-Swift.h`, which declares no dependency on CMediaCache that
    /// survives with modules off. Include a CMediaCache header *before* the
    /// generated one, as the bridges do.
    @objc public init?(configJSON: String,
                       logHandler: MCLogHandler?,
                       forwardTrace: Bool) {
        guard let native = MCNativeCache(configJSON: configJSON,
                                         resolveSignedUrl: nil,
                                         logHandler: logHandler,
                                         forwardTrace: forwardTrace) else {
            return nil
        }
        self.cache = MediaCache(
            adopting: native,
            // The Swift SDK's records join the core's rather than going only to
            // the unified log, so the host's one sink covers the whole stack.
            logSink: logHandler.map(BlockMediaCacheLogger.init)
        )
        super.init()
    }

    /// Borrow a C++ `mediacache::MediaCache*` WITHOUT taking ownership - for
    /// cross-plugin use where the native cache is owned elsewhere (e.g. Flutter's
    /// cache plugin owns the `cachePtr`; its player plugin borrows it). The caller
    /// must keep `handle` alive for this facade's lifetime.
    @objc public init(borrowingHandle handle: UnsafeMutableRawPointer) {
        let native = MCNativeCache(borrowingHandle: handle)
        self.cache = MediaCache(adopting: native)
        super.init()
    }

    /// Borrowed `mediacache::MediaCache*` for the C++ hot paths (JSI host
    /// functions, imperative calls, player). Owned by this facade - do not free.
    @objc public var cppHandle: UnsafeMutableRawPointer {
        cache.nativeWrapper.cppHandle()
    }

    /// Build an `AVPlayerItem` routed through the cache. Progressive uses the
    /// `mediacache://` resource-loader path; HLS (`isHLS` or a `.m3u8` URL) uses
    /// the local HLS proxy + per-video `VideoMemberStore`. `strategy` is a
    /// strategy type (nil or empty = the cache level); `optionsJSON` is the same
    /// per-request bundle the JS / Dart view serializes (the `get()` request
    /// fields plus the streaming knobs). The signed-URL resolver is inherited
    /// from the cache-level config the bridge set on the C++ cache.
    @objc public func makePlayerItem(forURL url: URL,
                                     cacheKey: String?,
                                     isHLS: Bool,
                                     strategy: String?,
                                     downloadMode: String?,
                                     videoEvictionMode: String?,
                                     optionsJSON: String?) -> AVPlayerItem {
        let strat = strategy.flatMap { $0.isEmpty ? nil : CacheStrategy(type: $0) } ?? cache.strategy
        let options = MCKitCache.parseOptions(optionsJSON,
                                              strategy: strat,
                                              downloadMode: downloadMode,
                                              videoEvictionMode: videoEvictionMode,
                                              log: cache.log)
        return cache.playerItem(for: url, cacheKey: cacheKey, strategy: strat, isHLS: isHLS, options: options)
    }

    /// Release this player's HLS proxy reference. Call on player teardown (no-op
    /// for progressive playback).
    @objc public func releaseHlsProxy() {
        cache.releaseHlsProxy()
    }

    /// Registers the cache with range-source under `name`, for alpha-video and
    /// alpha-video-gpu (``MediaCache/registerRangeDataSource(name:options:keyFor:)``).
    /// `optionsJSON` is the bundle ``makePlayerItem(forURL:cacheKey:isHLS:strategy:downloadMode:videoEvictionMode:optionsJSON:)``
    /// takes, and its `strategy` (a type, or a descriptor with one) picks the strategy.
    /// Returns false if the app doesn't have range-source.
    @objc public func registerRangeDataSource(name: String, downloadMode: String?, optionsJSON: String?) -> Bool {
        let parsed = optionsJSON?.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let type = parsed?["strategy"] as? String ?? (parsed?["strategy"] as? [String: Any])?["type"] as? String
        let strategy = type.flatMap { $0.isEmpty ? nil : CacheStrategy(type: $0) } ?? cache.strategy
        let options = MCKitCache.parseOptions(optionsJSON,
                                              strategy: strategy,
                                              downloadMode: downloadMode,
                                              videoEvictionMode: nil,
                                              log: cache.log)
        return cache.registerRangeDataSource(name: name, options: options)
    }

    /// Undoes ``registerRangeDataSource(name:downloadMode:optionsJSON:)``.
    @objc public func unregisterRangeDataSource(name: String) {
        cache.unregisterRangeDataSource(name: name)
    }

    /// Undoes every registration. A bridge that frees the cache by dropping this facade calls
    /// it first: range-source's registry holds the registrations, and they hold the native cache.
    @objc public func unregisterRangeDataSources() {
        cache.unregisterRangeDataSources()
    }

    /// Parse the JS-serialized streaming-options bundle into a
    /// ``StreamingSessionOptions``. The per-call `strategy` always wins; a `nil`
    /// `resolveSignedUrl` here inherits the cache-level resolver downstream.
    static func parseOptions(_ json: String?,
                                     strategy: CacheStrategy,
                                     downloadMode: String?,
                                     videoEvictionMode: String?,
                                     log: MediaCacheLog) -> StreamingSessionOptions {
        var obj: [String: Any] = [:]
        if let json, !json.isEmpty, let data = json.data(using: .utf8) {
            if let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                obj = parsed
            } else {
                // Playback proceeds on defaults, which is the confusing part:
                // headers, cache key and prefetch settings the JS side thought
                // it sent are all missing, and nothing else says so.
                log.warn(LogEvents.bridgeCallFailed, [
                    LogFields.method: "makePlayerItem",
                    LogFields.reason: "options_json_unparseable",
                ])
            }
        }

        var headers: [String: String] = [:]
        if let hk = obj["headerKeys"] as? [String], let hv = obj["headerValues"] as? [String] {
            for (k, v) in zip(hk, hv) { headers[k] = v }
        } else if let h = obj["headers"] as? [String: String] {
            headers = h
        }

        let includeQS = obj["includeQueryString"] as? Bool
        // Explicit cacheKey (the Flutter/Capacitor `options.cacheKey`) becomes the
        // composite parent identity for HLS so distinct manifest URLs can share
        // one video entry; nil → the store derives the parent from the manifest
        // URL (legacy). `hlsAsset` reads it off `options.request.cacheKey`.
        let cacheKey = (obj["cacheKey"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        // Same wire shape Kotlin `GetOptions.fromJsonString` reads: ttl `-1` =
        // unset, int `ignoreServerHeaders` and `priority`, retry as a JSON string.
        let ttl = ((obj["ttl"] as? NSNumber)?.int64Value).flatMap { $0 < 0 ? nil : $0 }
        let priority = (obj["priority"] as? NSNumber)
            .flatMap { DownloadPriority(rawValue: $0.int32Value) } ?? .normal
        let retry = (obj["retryConfigJson"] as? String)
            .flatMap { $0.data(using: .utf8) }
            .flatMap { try? JSONDecoder().decode(RetryConfig.self, from: $0) }
        let req = GetOptions(strategy: strategy,
                             ttl: ttl,
                             cacheKey: cacheKey,
                             ignoreServerHeaders: (obj["ignoreServerHeaders"] as? NSNumber)?.boolValue ?? false,
                             tags: obj["tags"] as? [String] ?? [],
                             headers: headers,
                             pinned: (obj["pinned"] as? NSNumber)?.boolValue ?? false,
                             includeQueryString: includeQS,
                             version: obj["version"] as? String,
                             retry: retry,
                             timeouts: TransportTimeouts(dictionary: obj["timeouts"]),
                             maxInMemoryBodyBytes: (obj["maxInMemoryBodyBytes"] as? NSNumber)?.int64Value,
                             priority: priority)

        // Explicit args (separate view props) win over anything in the JSON bundle.
        let full = (downloadMode ?? (obj["downloadMode"] as? String)) == "full"
        let evictionMode = (videoEvictionMode ?? (obj["videoEvictionMode"] as? String))
            .flatMap(VideoShape.init(rawValue:))
        // One-shot head warm (bytes wins over seconds) - previously dropped here,
        // so a per-video prefetchBytes/prefetchSeconds override never reached the
        // native session on the Flutter player path.
        let prefetchBytes = (obj["prefetchBytes"] as? NSNumber)?.int64Value ?? 0
        let prefetchSeconds = (obj["prefetchSeconds"] as? NSNumber)?.int64Value ?? 0
        let fetchAhead = (obj["fetchAheadSeconds"] as? NSNumber)?.int64Value ?? 0
        let storageMode = (obj["videoStorageMode"] as? String).flatMap(VideoShape.init(rawValue:))
        let chunkSize = (obj["chunkSizeBytes"] as? NSNumber)?.int64Value ?? 0
        let bitrate = (obj["bitrate"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        return StreamingSessionOptions(request: req,
                                       downloadMode: full ? .full : .progressive,
                                       prefetchBytes: prefetchBytes,
                                       prefetchSeconds: prefetchSeconds,
                                       fetchAheadSeconds: fetchAhead,
                                       videoStorageMode: storageMode,
                                       videoEvictionMode: evictionMode,
                                       chunkSizeBytes: chunkSize,
                                       bitrate: bitrate)
    }
}
