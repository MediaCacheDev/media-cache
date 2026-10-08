#include <mediacache/media_cache.h>
#include "platform_http_curl.h"
#include <iostream>
#include <iomanip>
#include <filesystem>

int main(int argc, char* argv[]) {
    std::cout << "=== MediaCache Desktop Example ===" << std::endl;

    std::string cacheDir = "/tmp/mediacache_example";
    std::filesystem::create_directories(cacheDir);

    mediacache::MediaCacheConfig config;
    config.basePath = cacheDir;
    config.maxSizeBytes = 100 * 1024 * 1024;
    config.maxConcurrentDownloads = 4;
    config.http = std::make_shared<mediacache::CurlPlatformHttp>();

    mediacache::MediaCache cache(config);

    auto unsub = cache.on(mediacache::EventType::CacheHit, [](const mediacache::CacheEvent& e) {
        std::cout << "[EVENT] Cache hit: " << e.cacheKey << " (" << e.sizeBytes << " bytes)" << std::endl;
    });

    cache.on(mediacache::EventType::CacheMiss, [](const mediacache::CacheEvent& e) {
        std::cout << "[EVENT] Cache miss: " << e.cacheKey << std::endl;
    });

    std::vector<std::string> urls = {
        "https://httpbin.org/bytes/1024",
        "https://httpbin.org/bytes/2048",
        "https://httpbin.org/bytes/4096",
    };

    std::cout << "\n--- First pass (cache cold) ---" << std::endl;
    for (const auto& url : urls) {
        auto result = cache.get(url);
        std::cout << "  " << url << std::endl;
        std::cout << "    URI: " << result.uri << std::endl;
        std::cout << "    From cache: " << (result.fromCache ? "yes" : "no") << std::endl;
        std::cout << "    Size: " << result.sizeBytes << " bytes" << std::endl;
    }

    std::cout << "\n--- Second pass (cache warm) ---" << std::endl;
    for (const auto& url : urls) {
        auto result = cache.get(url);
        std::cout << "  " << url << std::endl;
        std::cout << "    From cache: " << (result.fromCache ? "yes" : "no") << std::endl;
    }

    auto stats = cache.stats();
    std::cout << "\n--- Cache Stats ---" << std::endl;
    std::cout << "  Total size: " << stats.totalSizeBytes << " bytes" << std::endl;
    std::cout << "  Max size: " << stats.maxSizeBytes << " bytes" << std::endl;
    std::cout << "  Entries: " << stats.entryCount << std::endl;
    std::cout << "  Usage: " << std::fixed << std::setprecision(1) << stats.usagePercent << "%" << std::endl;

    auto metrics = cache.getMetrics();
    std::cout << "\n--- Metrics ---" << std::endl;
    std::cout << "  Total requests: " << metrics.totalRequests << std::endl;
    std::cout << "  Hits: " << metrics.cacheHits << std::endl;
    std::cout << "  Misses: " << metrics.cacheMisses << std::endl;
    std::cout << "  Hit rate: " << std::fixed << std::setprecision(1) << (metrics.hitRate * 100) << "%" << std::endl;

    auto entries = cache.listAll();
    std::cout << "\n--- Cached Entries ---" << std::endl;
    for (const auto& entry : entries) {
        std::cout << "  " << entry.cacheKey << std::endl;
        std::cout << "    Cached: " << entry.cachedBytes << "/" << entry.totalSize << " bytes" << std::endl;
        std::cout << "    Complete: " << (entry.complete ? "yes" : "no") << std::endl;
    }

    if (!urls.empty()) {
        std::cout << "\n--- Invalidating first URL ---" << std::endl;
        cache.invalidate(urls[0]);
        std::cout << "  has('" << urls[0] << "'): " << (cache.has(urls[0]) ? "yes" : "no") << std::endl;
    }

    auto syncResult = cache.sync();
    std::cout << "\n--- Sync ---" << std::endl;
    std::cout << "  Orphaned entries: " << syncResult.orphanedEntries.size() << std::endl;
    std::cout << "  Orphaned files: " << syncResult.orphanedFiles.size() << std::endl;
    std::cout << "  Repaired: " << syncResult.repairedEntries << std::endl;

    cache.clear();
    std::cout << "\n--- After clear ---" << std::endl;
    std::cout << "  Entries: " << cache.stats().entryCount << std::endl;

    unsub();
    std::filesystem::remove_all(cacheDir);

    std::cout << "\n=== Done ===" << std::endl;
    return 0;
}
