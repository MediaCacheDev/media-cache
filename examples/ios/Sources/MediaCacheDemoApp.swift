import SwiftUI
import MediaCacheKit

@main
struct MediaCacheDemoApp: App {
    @StateObject private var cacheManager = CacheManager()

    var body: some Scene {
        WindowGroup {
            TabView {
                BasicCacheView(cache: cacheManager.cache)
                    .tabItem { Label("Cache", systemImage: "externaldrive") }
                StrategiesView(cache: cacheManager.cache)
                    .tabItem { Label("Strategies", systemImage: "arrow.triangle.swap") }
                DownloadsView(cache: cacheManager.cache)
                    .tabItem { Label("Downloads", systemImage: "arrow.down.circle") }
                EventsView(cache: cacheManager.cache)
                    .tabItem { Label("Events", systemImage: "bell") }
                VideoStreamingView(cache: cacheManager.cache)
                    .tabItem { Label("Video", systemImage: "play.circle") }
                AlphaVideoScreen(cache: cacheManager.cache)
                    .tabItem { Label("Alpha", systemImage: "sparkles") }
            }
        }
    }
}

@MainActor
final class CacheManager: ObservableObject {
    let cache: MediaCache

    init() {
        cache = MediaCache(config: CacheConfig(
            maxSizeBytes: 100_000_000,
            strategy: .cacheFirst,
            logLevel: .debug
        ))
        cache.registerRangeDataSource()
    }
}
