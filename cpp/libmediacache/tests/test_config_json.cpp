#include <gtest/gtest.h>

#include "mediacache/config_json.h"
#include "mediacache/eviction_policy.h"
#include "mediacache/cache_plugin.h"

using namespace mediacache;

// ── Empty / malformed handling ──────────────────────────────────────────────

TEST(ConfigJson, EmptyStringIsNoOpSuccess) {
    MediaCacheConfig cfg;
    const MediaCacheConfig defaults;  // struct defaults
    std::string err = "untouched";
    EXPECT_TRUE(parseMediaCacheConfigJson("", cfg, &err));
    EXPECT_EQ(err, "untouched");
    EXPECT_EQ(cfg.maxSizeBytes, defaults.maxSizeBytes);
    EXPECT_EQ(cfg.includeQueryString, defaults.includeQueryString);
    EXPECT_EQ(cfg.layout, defaults.layout);
    // No eviction policy set by a no-op parse (caller/core supplies the default).
    EXPECT_EQ(cfg.evictionPolicy, nullptr);
}

TEST(ConfigJson, WhitespaceIsNoOpSuccess) {
    MediaCacheConfig cfg;
    EXPECT_TRUE(parseMediaCacheConfigJson("   \n\t ", cfg, nullptr));
    EXPECT_EQ(cfg.evictionPolicy, nullptr);
}

TEST(ConfigJson, EmptyObjectLeavesEverythingAlone) {
    MediaCacheConfig cfg;
    std::string err;
    EXPECT_TRUE(parseMediaCacheConfigJson("{}", cfg, &err));
    EXPECT_TRUE(err.empty());
    // Absent is not the same as default. EvictionManager supplies Decay when
    // nobody chose, so there is nothing to gain from choosing it here - and a
    // great deal to lose, because this parser also runs over *partial*
    // documents layered on a config the caller already filled in.
    EXPECT_EQ(cfg.evictionPolicy, nullptr);
}

// The Apple SDK sends its index-tuning groups as a small document on top of a
// struct that already carries the strategy, layout and eviction policy. Every
// field this parser writes unconditionally is one the caller silently loses.
TEST(ConfigJson, PartialDocumentDoesNotResetUnmentionedFields) {
    MediaCacheConfig cfg;
    cfg.strategy = CacheStrategy::NetworkFirst;
    cfg.layout = StorageLayout::Hashed;
    cfg.evictionPolicy = createEvictionPolicy(EvictionPolicyType::LRU);

    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"sync":{"onStartup":false},"indexCoherence":{"shared":true}})", cfg,
        nullptr));

    EXPECT_EQ(cfg.strategy, CacheStrategy::NetworkFirst);
    EXPECT_EQ(cfg.layout, StorageLayout::Hashed);
    ASSERT_NE(cfg.evictionPolicy, nullptr);
    EXPECT_EQ(cfg.evictionPolicy->type(), "lru");
    // And the group it did carry still applies.
    EXPECT_FALSE(cfg.sync.onStartup);
}

TEST(ConfigJson, MentionedFieldsStillApply) {
    MediaCacheConfig cfg;
    cfg.strategy = CacheStrategy::NetworkFirst;
    cfg.layout = StorageLayout::Hashed;
    cfg.evictionPolicy = createEvictionPolicy(EvictionPolicyType::LRU);

    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"strategy":"cache-first","layout":"flat","evictionPolicy":{"type":"lfu"}})",
        cfg, nullptr));

    EXPECT_EQ(cfg.strategy, CacheStrategy::CacheFirst);
    EXPECT_EQ(cfg.layout, StorageLayout::Flat);
    ASSERT_NE(cfg.evictionPolicy, nullptr);
    EXPECT_EQ(cfg.evictionPolicy->type(), "lfu");
}

TEST(ConfigJson, MalformedReturnsFalse) {
    MediaCacheConfig cfg;
    std::string err;
    EXPECT_FALSE(parseMediaCacheConfigJson("{ not json", cfg, &err));
    EXPECT_FALSE(err.empty());
}

TEST(ConfigJson, NonObjectReturnsFalse) {
    MediaCacheConfig cfg;
    EXPECT_FALSE(parseMediaCacheConfigJson("[1,2,3]", cfg, nullptr));
    EXPECT_FALSE(parseMediaCacheConfigJson("42", cfg, nullptr));
}

// ── Progress event coalescing knobs ─────────────────────────────────────────

TEST(ConfigJson, ProgressCoalescingDefaults) {
    MediaCacheConfig cfg;
    const MediaCacheConfig defaults;
    ASSERT_TRUE(parseMediaCacheConfigJson("{}", cfg, nullptr));
    EXPECT_EQ(cfg.cacheProgressIntervalMs, defaults.cacheProgressIntervalMs);
    EXPECT_EQ(cfg.cacheProgressMinBytes, defaults.cacheProgressMinBytes);
    EXPECT_EQ(cfg.downloadProgressIntervalMs, defaults.downloadProgressIntervalMs);
    EXPECT_EQ(cfg.downloadProgressMinBytes, defaults.downloadProgressMinBytes);
}

TEST(ConfigJson, ProgressCoalescingParsed) {
    MediaCacheConfig cfg;
    const char* j = R"({
        "cacheProgressIntervalMs": 250,
        "cacheProgressMinBytes": 4096,
        "downloadProgressIntervalMs": 500,
        "downloadProgressMinBytes": 8192
    })";
    ASSERT_TRUE(parseMediaCacheConfigJson(j, cfg, nullptr));
    EXPECT_EQ(cfg.cacheProgressIntervalMs, 250);
    EXPECT_EQ(cfg.cacheProgressMinBytes, 4096);
    EXPECT_EQ(cfg.downloadProgressIntervalMs, 500);
    EXPECT_EQ(cfg.downloadProgressMinBytes, 8192);
}

// ── Core scalars ────────────────────────────────────────────────────────────

TEST(ConfigJson, CoreScalars) {
    MediaCacheConfig cfg;
    const char* j = R"({
        "basePath": "/tmp/mc",
        "maxSizeBytes": 12345678,
        "strategy": "stale-while-revalidate",
        "ttl": 60,
        "maxConcurrentDownloads": 4,
        "cleanupIntervalMs": 999,
        "logLevel": "debug",
        "name": "thumbs",
        "ignoreServerHeaders": true,
        "includeQueryString": false,
        "layout": "hashed",
        "naming": "uuid"
    })";
    ASSERT_TRUE(parseMediaCacheConfigJson(j, cfg, nullptr));
    EXPECT_EQ(cfg.basePath, "/tmp/mc");
    EXPECT_EQ(cfg.maxSizeBytes, 12345678);
    EXPECT_EQ(cfg.strategy, CacheStrategy::StaleWhileRevalidate);
    EXPECT_EQ(cfg.ttl, 60);
    EXPECT_EQ(cfg.maxConcurrentDownloads, 4);
    EXPECT_EQ(cfg.cleanupIntervalMs, 999);
    EXPECT_EQ(cfg.logLevel, MC_LOG_DEBUG);
    EXPECT_EQ(cfg.name, "thumbs");
    EXPECT_TRUE(cfg.ignoreServerHeaders);
    EXPECT_FALSE(cfg.includeQueryString);
    EXPECT_EQ(cfg.layout, StorageLayout::Hashed);
    EXPECT_EQ(cfg.naming, "uuid");
}

TEST(ConfigJson, NumbersAcceptedAsIntOrDouble) {
    MediaCacheConfig cfg;
    // JS routinely sends integral values as JSON doubles.
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"maxSizeBytes": 2048.0, "cleanupIntervalMs": 1000.0})", cfg, nullptr));
    EXPECT_EQ(cfg.maxSizeBytes, 2048);
    EXPECT_EQ(cfg.cleanupIntervalMs, 1000);
}

TEST(ConfigJson, BoolAcceptedAsZeroOne) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"ignoreServerHeaders": 1, "includeQueryString": 0})", cfg, nullptr));
    EXPECT_TRUE(cfg.ignoreServerHeaders);
    EXPECT_FALSE(cfg.includeQueryString);
}

TEST(ConfigJson, GuardsPreserveDefaults) {
    MediaCacheConfig cfg;
    const MediaCacheConfig defaults;
    // Zero / negative guarded fields must NOT clobber defaults.
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"maxSizeBytes": 0, "maxConcurrentDownloads": 0, "cleanupIntervalMs": -5})",
        cfg, nullptr));
    EXPECT_EQ(cfg.maxSizeBytes, defaults.maxSizeBytes);
    EXPECT_EQ(cfg.maxConcurrentDownloads, defaults.maxConcurrentDownloads);
    EXPECT_EQ(cfg.cleanupIntervalMs, defaults.cleanupIntervalMs);
}

TEST(ConfigJson, LayoutVariants) {
    for (auto [s, expected] : std::vector<std::pair<const char*, StorageLayout>>{
             {"flat", StorageLayout::Flat},
             {"hashed", StorageLayout::Hashed},
             {"mirror", StorageLayout::Mirror},
             {"bogus", StorageLayout::Mirror}}) {
        MediaCacheConfig cfg;
        std::string j = std::string("{\"layout\":\"") + s + "\"}";
        ASSERT_TRUE(parseMediaCacheConfigJson(j, cfg, nullptr));
        EXPECT_EQ(cfg.layout, expected) << s;
    }
}

TEST(ConfigJson, EmptyNamingKeepsDefault) {
    MediaCacheConfig cfg;
    const MediaCacheConfig defaults;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"naming":""})", cfg, nullptr));
    EXPECT_EQ(cfg.naming, defaults.naming);
}

// ── Eviction policy ─────────────────────────────────────────────────────────

TEST(ConfigJson, EvictionAsString) {
    for (auto [s, t] : std::vector<std::pair<const char*, const char*>>{
             {"lru", "lru"}, {"lfu", "lfu"}, {"decay", "decay"}}) {
        MediaCacheConfig cfg;
        std::string j = std::string("{\"evictionPolicy\":\"") + s + "\"}";
        ASSERT_TRUE(parseMediaCacheConfigJson(j, cfg, nullptr));
        ASSERT_NE(cfg.evictionPolicy, nullptr);
        EXPECT_EQ(cfg.evictionPolicy->type(), t);
    }
}

TEST(ConfigJson, EvictionAsObjectDecayWithParams) {
    MediaCacheConfig cfg;
    const char* j = R"({"evictionPolicy":{"type":"decay","decayHalfLifeMs":123,"sizeWeight":0.5,"ageWeight":0.25}})";
    ASSERT_TRUE(parseMediaCacheConfigJson(j, cfg, nullptr));
    ASSERT_NE(cfg.evictionPolicy, nullptr);
    EXPECT_EQ(cfg.evictionPolicy->type(), "decay");
}

TEST(ConfigJson, EvictionTopLevelDecayParams) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"decayHalfLifeMs":5000,"sizeWeight":1.0,"ageWeight":2.0})", cfg, nullptr));
    ASSERT_NE(cfg.evictionPolicy, nullptr);
    EXPECT_EQ(cfg.evictionPolicy->type(), "decay");
}

TEST(ConfigJson, EvictionUnknownFactoryFallsBackToDecay) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"evictionPolicy":{"type":"nonexistent_policy"}})", cfg, nullptr));
    ASSERT_NE(cfg.evictionPolicy, nullptr);
    EXPECT_EQ(cfg.evictionPolicy->type(), "decay");
}

// ── Proactive sweep / idle decay ────────────────────────────────────────────

TEST(ConfigJson, ProactiveSweep) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"proactiveSweepEnabled":true,"proactiveSweepTargetPct":30.0,"proactiveSweepIntervalHours":6.0})",
        cfg, nullptr));
    EXPECT_TRUE(cfg.proactiveSweep.enabled);
    EXPECT_DOUBLE_EQ(cfg.proactiveSweep.targetPercent, 30.0);
    EXPECT_DOUBLE_EQ(cfg.proactiveSweep.intervalHours, 6.0);
}

TEST(ConfigJson, ProactiveSweepDisabledKeepsDefaults) {
    MediaCacheConfig cfg;
    const MediaCacheConfig defaults;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"proactiveSweepTargetPct":30.0})", cfg, nullptr));
    EXPECT_FALSE(cfg.proactiveSweep.enabled);
    EXPECT_DOUBLE_EQ(cfg.proactiveSweep.targetPercent, defaults.proactiveSweep.targetPercent);
}

TEST(ConfigJson, IdleDecay) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"idleDecayEnabled":true,"idleDecayHalfLifeDays":3.0,"idleDecayMinBudgetBytes":1024,"idleDecaySweepIntervalHours":8.0})",
        cfg, nullptr));
    EXPECT_TRUE(cfg.idleCacheDecay.enabled);
    EXPECT_DOUBLE_EQ(cfg.idleCacheDecay.halfLifeDays, 3.0);
    EXPECT_EQ(cfg.idleCacheDecay.minBudgetBytes, 1024);
    EXPECT_DOUBLE_EQ(cfg.idleCacheDecay.sweepIntervalHours, 8.0);
}

// ── Video shape / prefetch ──────────────────────────────────────────────────

TEST(ConfigJson, VideoShape) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"videoStorageMode":"chunk","videoEvictionMode":"chunk",
            "chunkSizeBytes":1048576})",
        cfg, nullptr));
    EXPECT_EQ(cfg.videoStorageMode, VideoShape::Chunk);
    EXPECT_EQ(cfg.videoEvictionMode, VideoShape::Chunk);
    EXPECT_EQ(cfg.chunkSizeBytes, 1048576);
}

TEST(ConfigJson, VideoShapeWholeIsExpressible) {
    // The old transport could only ever say "on", so `whole` was unreachable
    // through JSON no matter what the caller configured.
    MediaCacheConfig cfg;
    cfg.videoStorageMode = VideoShape::Chunk;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"videoStorageMode":"whole","videoEvictionMode":"whole"})", cfg, nullptr));
    EXPECT_EQ(cfg.videoStorageMode, VideoShape::Whole);
    EXPECT_EQ(cfg.videoEvictionMode, VideoShape::Whole);
}

TEST(ConfigJson, VideoShapeAbsentKeysLeaveConfigUntouched) {
    // A partial overlay must not un-choose what an earlier layer chose.
    MediaCacheConfig cfg;
    cfg.videoStorageMode = VideoShape::Chunk;
    cfg.videoEvictionMode = VideoShape::Chunk;
    cfg.chunkSizeBytes = 4096;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"maxSizeBytes":1024})", cfg, nullptr));
    EXPECT_EQ(cfg.videoStorageMode, VideoShape::Chunk);
    EXPECT_EQ(cfg.videoEvictionMode, VideoShape::Chunk);
    EXPECT_EQ(cfg.chunkSizeBytes, 4096);
}

TEST(ConfigJson, VideoShapeUnknownWordIsIgnored) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"videoStorageMode":"segmented","videoEvictionMode":"video"})", cfg, nullptr));
    EXPECT_FALSE(cfg.videoStorageMode.has_value());
    EXPECT_FALSE(cfg.videoEvictionMode.has_value());
}

TEST(ConfigJson, VideoPrefetch) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"videoPrefetchBytes":2000,"videoPrefetchSeconds":5,"videoFetchAheadSeconds":12,"videoDownloadMode":1})",
        cfg, nullptr));
    EXPECT_EQ(cfg.videoPrefetch.prefetchBytes, 2000);
    EXPECT_EQ(cfg.videoPrefetch.prefetchSeconds, 5);
    EXPECT_EQ(cfg.videoPrefetch.bufferAheadMs, 12000);  // seconds → ms
    EXPECT_EQ(cfg.videoPrefetch.downloadMode, DownloadMode::Full);
}

TEST(ConfigJson, VideoDownloadModeProgressiveDefault) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"videoDownloadMode":0})", cfg, nullptr));
    EXPECT_EQ(cfg.videoPrefetch.downloadMode, DownloadMode::Progressive);
}

TEST(ConfigJson, VideoDownloadModeByName) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"videoDownloadMode":"full"})", cfg, nullptr));
    EXPECT_EQ(cfg.videoPrefetch.downloadMode, DownloadMode::Full);

    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"videoDownloadMode":"progressive"})", cfg, nullptr));
    EXPECT_EQ(cfg.videoPrefetch.downloadMode, DownloadMode::Progressive);
}

TEST(ConfigJson, VideoPrefetchAbsentKeysLeaveConfigUntouched) {
    // Apple fills the config through the C ABI struct and then parses a small
    // JSON doc (sync / index tuning / storage pressure) over it. That doc never
    // mentions the prefetch keys, so defaulting them to 0 here used to erase a
    // cache-level videoPrefetch and leave prefetchStream() with nothing to warm.
    MediaCacheConfig cfg;
    cfg.videoPrefetch.prefetchBytes = 262144;
    cfg.videoPrefetch.prefetchSeconds = 7;
    cfg.videoPrefetch.downloadMode = DownloadMode::Full;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"sync":{"onStartup":true,"periodic":false,"intervalMs":3600000,
             "removeOrphanedFiles":false}})",
        cfg, nullptr));
    EXPECT_EQ(cfg.videoPrefetch.prefetchBytes, 262144);
    EXPECT_EQ(cfg.videoPrefetch.prefetchSeconds, 7);
    EXPECT_EQ(cfg.videoPrefetch.downloadMode, DownloadMode::Full);
}

// ── Adapters ────────────────────────────────────────────────────────────────

TEST(ConfigJson, Adapters) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"storageAdapterType":"sqlite","storageAdapterConfigJson":"{\"wal\":true,\"page\":4096}",
            "indexAdapterType":"sqlite","indexAdapterConfigJson":"{\"busyMs\":250}"})",
        cfg, nullptr));
    EXPECT_EQ(cfg.storageAdapterType, "sqlite");
    EXPECT_TRUE(configBool(cfg.storageAdapterConfig, "wal", false));
    EXPECT_EQ(configInt(cfg.storageAdapterConfig, "page", 0), 4096);
    EXPECT_EQ(cfg.indexAdapterType, "sqlite");
    EXPECT_EQ(configInt(cfg.indexAdapterConfig, "busyMs", 0), 250);
}

TEST(ConfigJson, AdapterTypeEmptyLeavesUnset) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"storageAdapterType":""})", cfg, nullptr));
    EXPECT_TRUE(cfg.storageAdapterType.empty());
}

// ── Sync ────────────────────────────────────────────────────────────────────

TEST(ConfigJson, SyncObject) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"sync":{"onStartup":true,"periodic":true,"intervalMs":7200000}})", cfg, nullptr));
    EXPECT_TRUE(cfg.sync.onStartup);
    EXPECT_TRUE(cfg.sync.periodic);
    EXPECT_EQ(cfg.sync.intervalMs, 7200000);
}

// ── Plugins (factory registry) ──────────────────────────────────────────────

namespace {
struct DummyPlugin : CachePlugin {
    std::string name() const override { return "dummy_cfgjson"; }
};
}  // namespace

TEST(ConfigJson, PluginsResolvedViaFactory) {
    registerCachePluginFactory(
        "dummy_cfgjson",
        [](const ScalarConfig&) -> std::shared_ptr<CachePlugin> {
            return std::make_shared<DummyPlugin>();
        });
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"plugins":[{"type":"dummy_cfgjson","threshold":0.5}]})", cfg, nullptr));
    ASSERT_EQ(cfg.plugins.size(), 1u);
    EXPECT_EQ(cfg.plugins[0]->name(), "dummy_cfgjson");
}

TEST(ConfigJson, UnknownPluginSkipped) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"plugins":[{"type":"no_such_plugin"}]})", cfg, nullptr));
    EXPECT_TRUE(cfg.plugins.empty());
}

// ── Retry policy passthrough ────────────────────────────────────────────────

TEST(ConfigJson, RetryConfigJsonMerged) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"retryConfigJson":"{\"http\":{\"enabled\":true,\"maxRetries\":7},\"transport\":{\"waitForReconnect\":false}}"})",
        cfg, nullptr));
    EXPECT_TRUE(cfg.retryPolicy.http.enabled);
    EXPECT_EQ(cfg.retryPolicy.http.maxRetries, 7);
    EXPECT_FALSE(cfg.retryPolicy.transport.waitForReconnect);
    // Untouched lane fields keep their defaults (sparse merge).
    EXPECT_TRUE(cfg.retryPolicy.transport.enabled);
    EXPECT_EQ(cfg.retryPolicy.transport.maxRetries, 3);
}

TEST(ConfigJson, RetryConfigJsonLegacyFlatShapeIgnored) {
    // Clean break: the pre-split flat schema is not recognised - parsing
    // succeeds but every field stays at its default.
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"retryConfigJson":"{\"enabled\":true,\"maxRetries\":7,\"retryOnReconnect\":false}"})",
        cfg, nullptr));
    EXPECT_FALSE(cfg.retryPolicy.http.enabled);
    EXPECT_EQ(cfg.retryPolicy.http.maxRetries, 3);
    EXPECT_TRUE(cfg.retryPolicy.transport.waitForReconnect);
}

// ── Unknown keys ignored ────────────────────────────────────────────────────

TEST(ConfigJson, UnknownKeysIgnored) {
    MediaCacheConfig cfg;
    EXPECT_TRUE(parseMediaCacheConfigJson(
        R"({"name":"images","location":"cache","somethingNew":123,"maxSizeBytes":4096})",
        cfg, nullptr));
    EXPECT_EQ(cfg.maxSizeBytes, 4096);
}
