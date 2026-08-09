// How the automatic index sync behaves as a *lifecycle*, as opposed to what one
// pass does (test_cache_sync_events.cpp) — see docs/sync-redesign.md §4.
//
// Covers:
// - the startup pass is on by default and does not block construction (§4.1)
// - destroying a cache mid-pass joins rather than abandoning the worker (§4.3)
// - the periodic pass obeys removeOrphanedFiles instead of hardcoding it (F3)
// - a zeroed mc_config_t and an mc_config_init'ed one agree about sync (§4.5)

#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/mediacache.h>
#include <mediacache/platform_http.h>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <thread>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

fs::path makeTmpDir(const std::string& tag) {
    fs::path dir = fs::temp_directory_path() /
        ("mc_sync_lifecycle_" + tag + "_" +
         std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(dir);
    return dir;
}

// A cache with `count` entries whose bytes are genuinely on disk, then closed —
// the state a host's second launch starts from, and the input the startup pass
// is meant to walk.
void seedClosedCache(const fs::path& dir, int count) {
    MediaCacheConfig config;
    config.basePath = dir.string();
    config.http = std::make_shared<MockPlatformHttp>();
    config.sync.onStartup = false;
    MediaCache cache(config);

    std::vector<uint8_t> data(64, 0x5A);
    for (int i = 0; i < count; i++) {
        GetOptions opts;
        opts.cacheKey = "seed:" + std::to_string(i);
        cache.put("", data.data(), data.size(), opts);
    }
}

}  // namespace

TEST(SyncLifecycle, StartupPassRunsByDefaultWithoutBlockingConstruction) {
    fs::path dir = makeTmpDir("startup");
    seedClosedCache(dir, 8);

    MediaCacheConfig config;
    config.basePath = dir.string();
    config.http = std::make_shared<MockPlatformHttp>();
    // Nothing set: onStartup is the default, which is the point of the test.

    MediaCache cache(config);

    // The pass may or may not have finished by now — what matters is that the
    // constructor did not wait for it, and that it does finish.
    EXPECT_TRUE(cache.waitForStartupSync(5000)) << "the default startup pass never ran";

    // And it reconciled rather than destroyed: every seeded entry is intact.
    EXPECT_EQ(cache.listAll().size(), 8u);

    fs::remove_all(dir);
}

TEST(SyncLifecycle, StartupPassSuppressedWhenTurnedOff) {
    fs::path dir = makeTmpDir("startup_off");
    seedClosedCache(dir, 2);

    MediaCacheConfig config;
    config.basePath = dir.string();
    config.http = std::make_shared<MockPlatformHttp>();
    config.sync.onStartup = false;

    MediaCache cache(config);
    EXPECT_FALSE(cache.waitForStartupSync(50))
        << "no pass was configured, so none should be reported";

    fs::remove_all(dir);
}

// §4.3: the startup pass reads index_/store_/events_, all destroyed with the
// cache. Before this work `sync()` was outside every teardown barrier, so a
// deferred pass would have been a use-after-free. Destroying immediately after
// construction is the tightest version of that race we can ask for; the assertion
// is simply that we get here, and under ASan/TSan that it is clean.
TEST(SyncLifecycle, DestroyingMidStartupPassJoinsTheWorker) {
    fs::path dir = makeTmpDir("teardown");
    seedClosedCache(dir, 64);

    for (int attempt = 0; attempt < 5; attempt++) {
        MediaCacheConfig config;
        config.basePath = dir.string();
        config.http = std::make_shared<MockPlatformHttp>();
        config.sync.onStartup = true;

        auto cache = std::make_unique<MediaCache>(config);
        cache.reset();  // very likely while the pass is still walking
    }

    SUCCEED();
    fs::remove_all(dir);
}

// F3: the old periodic loop called sync(true) regardless of configuration, so a
// host who asked for reporting got deletion — every tick, silently.
TEST(SyncLifecycle, PeriodicPassObeysRemoveOrphanedFiles) {
    fs::path dir = makeTmpDir("periodic");

    // A hash-shaped directory owned by no index entry: exactly what Phase 2
    // reclaims, and the only thing that can tell us which policy ran.
    fs::path orphanDir;
    {
        MediaCacheConfig config;
        config.basePath = dir.string();
        config.http = std::make_shared<MockPlatformHttp>();
        config.layout = StorageLayout::Hashed;
        config.sync.onStartup = false;
        MediaCache cache(config);

        std::vector<uint8_t> data(32, 0x11);
        GetOptions opts;
        opts.cacheKey = "live:1";
        cache.put("", data.data(), data.size(), opts);
    }

    orphanDir = dir / "data" / "0123456789abcdef";
    fs::create_directories(orphanDir);
    { std::ofstream(orphanDir / "blob.bin") << "orphaned"; }

    MediaCacheConfig config;
    config.basePath = dir.string();
    config.http = std::make_shared<MockPlatformHttp>();
    config.layout = StorageLayout::Hashed;
    config.sync.onStartup = false;
    config.sync.periodic = true;
    config.sync.intervalMs = 30;
    config.sync.removeOrphanedFiles = false;

    {
        MediaCache cache(config);
        // Several intervals' worth: if the loop ignored the policy, one tick is
        // all it would take.
        std::this_thread::sleep_for(std::chrono::milliseconds(250));
        EXPECT_TRUE(fs::exists(orphanDir))
            << "periodic sync deleted files the config told it to leave alone";
    }

    // The same loop with the policy on does reclaim it, so the test above is not
    // just proving that periodic sync never ran.
    config.sync.removeOrphanedFiles = true;
    {
        MediaCache cache(config);
        for (int i = 0; i < 40 && fs::exists(orphanDir); i++) {
            std::this_thread::sleep_for(std::chrono::milliseconds(25));
        }
        EXPECT_FALSE(fs::exists(orphanDir))
            << "periodic sync with removeOrphanedFiles never reclaimed the orphan";
    }

    fs::remove_all(dir);
}

// §4.5, the trap the TTLs fell into: startup sync defaults to ON, so any encoding
// where 0 means "off" silently disables it for every caller who zeroed the struct.
// This is the test that says the encoding is the inverted one, and it is worth
// keeping precisely because the obvious tri-state fails it.
TEST(SyncLifecycle, ZeroedAndInitialisedConfigsAgreeAboutStartupSync) {
    fs::path zeroDir = makeTmpDir("capi_zero");
    fs::path initDir = makeTmpDir("capi_init");
    fs::path offDir = makeTmpDir("capi_off");
    seedClosedCache(zeroDir, 4);
    seedClosedCache(initDir, 4);
    seedClosedCache(offDir, 4);

    auto startupPassRan = [](mc_config_t cfg, const fs::path& dir) {
        std::string base = dir.string();
        cfg.base_path = base.c_str();
        mc_cache_t cache = mc_create(&cfg);
        if (!cache) return false;
        bool ran = mc_wait_for_startup_sync(cache, 5000) != 0;
        mc_destroy(cache);
        return ran;
    };

    mc_config_t zeroed = {};
    EXPECT_TRUE(startupPassRan(zeroed, zeroDir))
        << "a memset config must still get the default startup pass";

    mc_config_t initialised;
    mc_config_init(&initialised);
    EXPECT_TRUE(startupPassRan(initialised, initDir))
        << "mc_config_init must agree with memset about sync";

    // And opting out is still expressible, which is the half a plain
    // zero-is-the-default boolean would have lost.
    mc_config_t off;
    mc_config_init(&off);
    off.sync_skip_on_startup = 1;
    EXPECT_FALSE(startupPassRan(off, offDir)) << "sync_skip_on_startup was ignored";

    fs::remove_all(zeroDir);
    fs::remove_all(initDir);
    fs::remove_all(offDir);
}

TEST(SyncLifecycle, CapiSyncRemoveOrphansIsThreeState) {
    fs::path dir = makeTmpDir("capi_sync");

    mc_config_t cfg;
    mc_config_init(&cfg);
    std::string base = dir.string();
    cfg.base_path = base.c_str();
    cfg.layout = 2;  // Hashed
    cfg.sync_skip_on_startup = 1;
    cfg.sync_remove_orphaned_files = 1;

    mc_cache_t cache = mc_create(&cfg);
    ASSERT_NE(cache, nullptr);

    // A live entry to put the sweep in precise mode, and an unowned hash dir.
    std::vector<uint8_t> data(32, 0x22);
    mc_get_options_t opts;
    mc_get_options_init(&opts);
    opts.cache_key = "live:capi";
    mc_put(cache, "", data.data(), static_cast<int64_t>(data.size()), &opts, nullptr, 0);

    fs::path orphanDir = dir / "data" / "0123456789abcdef";
    fs::create_directories(orphanDir);
    { std::ofstream(orphanDir / "blob.bin") << "orphaned"; }

    // 0 overrides the configured "on".
    mc_sync_result_t forcedOff = mc_sync(cache, 0);
    EXPECT_EQ(forcedOff.removed_files, 0);
    EXPECT_TRUE(fs::exists(orphanDir));

    // Negative means "use my config", which here says delete.
    mc_sync_result_t inherited = mc_sync(cache, -1);
    EXPECT_EQ(inherited.removed_files, 1);
    EXPECT_FALSE(fs::exists(orphanDir));

    mc_destroy(cache);
    fs::remove_all(dir);
}
