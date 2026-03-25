import Foundation
import Capacitor
import AVFoundation
import AVKit
import MediaCacheKit

@objc(MediaCachePlugin)
public class MediaCachePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MediaCachePlugin"
    public let jsName = "MediaCache"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "create", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "destroy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "has", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "invalidate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "invalidateByTag", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getStats", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getMetrics", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetMetrics", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listAll", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sync", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "enqueueDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelDownload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "createStreamingSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "destroyStreamingSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestRange", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sessionPlayerIdle", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getBufferedRanges", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "playVideo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pauseVideo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resumeVideo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seekVideo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "destroyVideo", returnType: CAPPluginReturnPromise),
    ]

    private var caches: [String: MediaCacheKit.MediaCache] = [:]
    private var sessions: [String: MediaCacheKit.StreamingSession] = [:]
    private var sessionCaches: [String: String] = [:]
    private var playerHolders: [String: PlayerHolder] = [:]
    private var nextId = 1

    private struct PlayerHolder {
        let player: AVPlayer
        let playerLayer: AVPlayerLayer
        let containerView: UIView
    }

    private func genId(_ prefix: String) -> String {
        let id = "\(prefix)-\(nextId)"
        nextId += 1
        return id
    }

    // MARK: - Lifecycle

    @objc func create(_ call: CAPPluginCall) {
        guard let config = call.getObject("config") else {
            call.reject("config required")
            return
        }

        let name = config["name"] as? String ?? "mediacache"
        let basePath = config["basePath"] as? String ?? {
            let cachesDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
            return cachesDir.appendingPathComponent(name).path
        }()

        let cacheConfig = MediaCacheKit.CacheConfig(
            basePath: basePath,
            maxSizeBytes: config["maxSizeBytes"] as? Int64 ?? 500_000_000,
            defaultStrategy: mapStrategy(config["defaultStrategy"] as? String),
            defaultTTL: config["defaultTTL"] as? Int64 ?? 0,
            maxConcurrentDownloads: config["maxConcurrentDownloads"] as? Int ?? 6,
            cleanupIntervalMs: config["cleanupIntervalMs"] as? Int64 ?? 3_600_000,
            debug: config["debug"] as? Bool ?? false
        )

        let cache = MediaCacheKit.MediaCache(config: cacheConfig)
        let cacheId = genId("cache")
        caches[cacheId] = cache
        call.resolve(["cacheId": cacheId])
    }

    @objc func destroy(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId") else {
            call.reject("cacheId required")
            return
        }
        caches.removeValue(forKey: cacheId)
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
        let strategy = mapStrategy(opts["strategy"] as? String)
        let ttl = opts["ttl"] as? Int64 ?? 0

        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let result = try cache.get(url, strategy: strategy, ttl: ttl)
                call.resolve([
                    "uri": result.uri,
                    "fromCache": result.fromCache,
                    "sizeBytes": result.sizeBytes,
                    "key": result.key,
                ])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func has(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let key = call.getString("key") else {
            call.reject("cacheId and key required")
            return
        }
        call.resolve(["value": cache.has(key)])
    }

    // MARK: - Invalidation

    @objc func invalidate(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let key = call.getString("key") else {
            call.reject("cacheId and key required")
            return
        }
        cache.invalidate(key)
        call.resolve()
    }

    @objc func invalidateByTag(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let tag = call.getString("tag") else {
            call.reject("cacheId and tag required")
            return
        }
        let count = cache.invalidateByTag(tag)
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

    // MARK: - Stats / Metrics

    @objc func getStats(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let s = cache.stats
        call.resolve([
            "totalSize": s.totalSize,
            "maxSize": s.maxSize,
            "entryCount": s.entryCount,
            "usagePercent": s.usagePercent,
            "activeDownloads": s.activeDownloads,
            "queuedDownloads": s.queuedDownloads,
        ])
    }

    @objc func getMetrics(_ call: CAPPluginCall) {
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
            "failedDownloads": m.failedDownloads,
            "activeDownloads": m.activeDownloads,
            "completedDownloads": m.completedDownloads,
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

    // MARK: - List / Sync

    @objc func listAll(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId] else {
            call.reject("cacheId required")
            return
        }
        let entries = cache.entries.map { e -> [String: Any] in
            [
                "key": e.key,
                "url": e.url,
                "totalSize": e.totalSize,
                "cachedBytes": e.cachedBytes,
                "complete": e.complete,
                "createdAt": e.createdAt,
                "lastAccessedAt": e.lastAccessedAt,
                "expiresAt": e.expiresAt,
            ]
        }
        call.resolve(["entries": entries])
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
              let key = call.getString("key"),
              let url = call.getString("url") else {
            call.reject("cacheId, key, and url required")
            return
        }
        let priority = mapPriority(call.getString("priority") ?? "normal")
        cache.enqueueDownload(
            key: key,
            url: url,
            rangeStart: Int64(call.getInt("rangeStart") ?? -1),
            rangeEnd: Int64(call.getInt("rangeEnd") ?? -1),
            priority: priority
        )
        call.resolve()
    }

    @objc func cancelDownload(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let key = call.getString("key") else {
            call.reject("cacheId and key required")
            return
        }
        cache.cancelDownload(key)
        call.resolve()
    }

    // MARK: - Streaming

    @objc func createStreamingSession(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let key = call.getString("key"),
              let url = call.getString("url") else {
            call.reject("cacheId, key, and url required")
            return
        }
        let strategyStr = call.getString("prefetchStrategy") ?? "progressive"
        let strategy: MediaCacheKit.VideoPrefetchStrategy =
            strategyStr == "full" ? .full : .progressive

        let session = cache.createSession(key: key, url: url)
        let sessionId = genId("session")
        sessions[sessionId] = session
        sessionCaches[sessionId] = cacheId

        if strategy == .full {
            session.requestRange(start: 0, end: -1)
        }

        call.resolve(["sessionId": sessionId])
    }

    @objc func destroyStreamingSession(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId") else {
            call.reject("sessionId required")
            return
        }
        sessions.removeValue(forKey: sessionId)?.destroy()
        sessionCaches.removeValue(forKey: sessionId)
        call.resolve()
    }

    @objc func requestRange(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId"),
              let session = sessions[sessionId] else {
            call.reject("sessionId required")
            return
        }
        let start = Int64(call.getInt("start") ?? 0)
        let end = Int64(call.getInt("end") ?? -1)
        session.requestRange(start: start, end: end)
        call.resolve()
    }

    @objc func sessionPlayerIdle(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId"),
              let session = sessions[sessionId] else {
            call.reject("sessionId required")
            return
        }
        // StreamingSession manages idle state through its lifecycle
        call.resolve()
    }

    @objc func getBufferedRanges(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let key = call.getString("key") else {
            call.reject("cacheId and key required")
            return
        }
        let ranges = cache.bufferedRanges(for: key).map { r -> [String: Any] in
            ["start": r.start, "end": r.end]
        }
        call.resolve(["ranges": ranges])
    }

    // MARK: - Native video overlay

    @objc func playVideo(_ call: CAPPluginCall) {
        guard let cacheId = call.getString("cacheId"),
              let cache = caches[cacheId],
              let urlString = call.getString("url"),
              let url = URL(string: urlString) else {
            call.reject("cacheId and url required")
            return
        }

        let strategyStr = call.getString("prefetchStrategy") ?? "progressive"
        let strategy: MediaCacheKit.VideoPrefetchStrategy =
            strategyStr == "full" ? .full : .progressive

        let x = CGFloat(call.getInt("x") ?? 0)
        let y = CGFloat(call.getInt("y") ?? 0)
        let width = CGFloat(call.getInt("width") ?? 320)
        let height = CGFloat(call.getInt("height") ?? 180)

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }

            let playerItem = cache.playerItem(
                for: url,
                prefetchStrategy: strategy
            )
            let player = AVPlayer(playerItem: playerItem)
            let playerLayer = AVPlayerLayer(player: player)
            playerLayer.videoGravity = .resizeAspect

            let containerView = UIView(frame: CGRect(x: x, y: y, width: width, height: height))
            containerView.backgroundColor = .black
            playerLayer.frame = containerView.bounds
            containerView.layer.addSublayer(playerLayer)

            self.bridge?.viewController?.view.addSubview(containerView)
            player.play()

            let playerId = self.genId("player")
            self.playerHolders[playerId] = PlayerHolder(
                player: player,
                playerLayer: playerLayer,
                containerView: containerView
            )
            call.resolve(["playerId": playerId])
        }
    }

    @objc func pauseVideo(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              let holder = playerHolders[playerId] else {
            call.reject("playerId required")
            return
        }
        holder.player.pause()
        call.resolve()
    }

    @objc func resumeVideo(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              let holder = playerHolders[playerId] else {
            call.reject("playerId required")
            return
        }
        holder.player.play()
        call.resolve()
    }

    @objc func seekVideo(_ call: CAPPluginCall) {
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

    @objc func destroyVideo(_ call: CAPPluginCall) {
        guard let playerId = call.getString("playerId"),
              let holder = playerHolders.removeValue(forKey: playerId) else {
            call.reject("playerId required")
            return
        }
        DispatchQueue.main.async {
            holder.player.pause()
            holder.containerView.removeFromSuperview()
        }
        call.resolve()
    }

    // MARK: - Helpers

    private func mapStrategy(_ s: String?) -> MediaCacheKit.CacheStrategy {
        switch s {
        case "network-first": return .networkFirst
        case "stale-while-revalidate": return .staleWhileRevalidate
        case "cache-only": return .cacheOnly
        case "network-only": return .networkOnly
        default: return .cacheFirst
        }
    }

    private func mapPriority(_ s: String) -> MediaCacheKit.DownloadPriority {
        switch s {
        case "high": return .high
        case "low": return .low
        case "background": return .background
        default: return .normal
        }
    }
}
