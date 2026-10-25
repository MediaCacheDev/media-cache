// Negative caching - remembering that a fetch FAILED so a permanently broken
// asset stops being re-requested. docs/negative-caching-design.md.
//
// The one assertion that matters throughout is `getRequestCount()`: this
// feature exists to stop requests leaving, so every test that claims
// suppression proves it by the origin not being asked again. Mirrors
// `js/core/src/__tests__/negative-cache.test.ts` case for case.
#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/strategy_engine.h>
#include <mediacache/cache_index.h>
#include <mediacache/cache_sync.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/download_manager.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/platform_http.h>
#include <mediacache/negative_cache_json.h>
#include <mediacache/media_cache.h>
#include <mediacache/mediacache.h>
#include <filesystem>
#include <thread>
#include <chrono>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

constexpr const char* kUrlA = "https://cdn.test/broken.bin";
constexpr const char* kUrlB = "https://cdn.test/also-broken.bin";

HttpResponse statusOnly(int code, std::unordered_map<std::string, std::string> headers = {}) {
    HttpResponse r;
    r.statusCode = code;
    r.headers = std::move(headers);
    return r;
}

HttpResponse okBody(size_t bytes = 64) {
    HttpResponse r;
    r.statusCode = 200;
    r.body.assign(bytes, 0x41);
    r.headers["content-length"] = std::to_string(bytes);
    return r;
}

}  // namespace

class NegativeCacheTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<CacheIndex> index;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<DownloadManager> downloads;
    std::unique_ptr<EvictionManager> eviction;
    std::unique_ptr<EventEmitter> events;
    std::unique_ptr<StrategyEngine> engine;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() /
                 ("mc_negative_cache_test_" +
                  std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::remove_all(tmpDir);
        fs::create_directories(tmpDir);
        build();
    }

    void build() {
        index = std::make_unique<CacheIndex>((tmpDir / "index.json").string());
        index->load();  // a bare CacheIndex does not hydrate itself
        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        if (!mockHttp) mockHttp = std::make_shared<MockPlatformHttp>();
        downloads = std::make_unique<DownloadManager>(*store, *teeBuffer, mockHttp, 2);
        eviction = std::make_unique<EvictionManager>(*index, *store);
        events = std::make_unique<EventEmitter>();
        engine = std::make_unique<StrategyEngine>(*index, *store, *downloads, *eviction,
                                                  events.get());
        // Both retry lanes off: this suite is about what happens *after* retry
        // gives up, and leaving the transport lane on its default of 3 would
        // turn every failing case into a multi-second backoff sleep.
        RetryPolicy noRetry;
        noRetry.http.enabled = false;
        noRetry.transport.enabled = false;
        engine->setRetryPolicy(noRetry);
        downloads->start();
    }

    /** Tear the engine down and stand a new one up over the same directory. */
    void restart() {
        downloads->stop();
        index->persist();  // synchronous flush of the coalesced write-back
        engine.reset();
        events.reset();
        eviction.reset();
        downloads.reset();
        teeBuffer.reset();
        store.reset();
        index.reset();
        build();
    }

    void TearDown() override {
        if (downloads) downloads->stop();
        fs::remove_all(tmpDir);
    }

    /** The recommended policy, switched on. */
    static NegativeCachePolicy enabled() {
        NegativeCachePolicy p;
        p.enabled = true;
        return p;
    }

    std::optional<FailureRecord> failureFor(const std::string& url) {
        return engine->getFailure(engine->resolveCacheKey(url, {}));
    }
};

// ─── Default off ──────────────────────────────────────────────

TEST_F(NegativeCacheTest, RemembersNothingUnlessEnabled) {
    mockHttp->setResponse(kUrlA, statusOnly(404));

    for (int i = 0; i < 3; ++i) {
        GetResult r = engine->get(kUrlA, {});
        EXPECT_FALSE(r.error.empty());
        EXPECT_TRUE(r.errorCode.empty()) << "nothing should be suppressed by default";
    }

    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 3);
    EXPECT_FALSE(failureFor(kUrlA).has_value());
}

// ─── The core behaviour ───────────────────────────────────────

TEST_F(NegativeCacheTest, SuppressesA404AfterOneFailure) {
    mockHttp->setResponse(kUrlA, statusOnly(404));
    engine->setNegativeCachePolicy(enabled());

    GetResult first = engine->get(kUrlA, {});
    EXPECT_FALSE(first.error.empty());
    EXPECT_TRUE(first.errorCode.empty()) << "the first failure is a real failure";

    GetResult second = engine->get(kUrlA, {});
    EXPECT_EQ(second.errorCode, "REQUEST_SUPPRESSED");

    // The whole point: the origin was asked once.
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 1);
}

TEST_F(NegativeCacheTest, TheRecordExplainsItself) {
    mockHttp->setResponse(kUrlA, statusOnly(404));
    engine->setNegativeCachePolicy(enabled());

    engine->get(kUrlA, {});
    engine->get(kUrlA, {});

    auto record = failureFor(kUrlA);
    ASSERT_TRUE(record.has_value());
    EXPECT_EQ(record->status, 404);
    EXPECT_EQ(record->errorCode, "HTTP_ERROR");
    EXPECT_EQ(record->consecutive, 1);
    EXPECT_GT(record->suppressUntil, 0);
    EXPECT_EQ(record->suppressedHits, 1) << "the second request was answered from it";
}

TEST_F(NegativeCacheTest, A5xxTakesThreeFailuresBeforeSuppressing) {
    mockHttp->setResponse(kUrlA, statusOnly(503));
    engine->setNegativeCachePolicy(enabled());

    // Transient by default: a blip must cost nothing.
    for (int i = 0; i < 3; ++i) {
        GetResult r = engine->get(kUrlA, {});
        EXPECT_TRUE(r.errorCode.empty()) << "attempt " << i << " should still reach the origin";
    }
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 3);

    EXPECT_EQ(engine->get(kUrlA, {}).errorCode, "REQUEST_SUPPRESSED");
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 3);
}

TEST_F(NegativeCacheTest, ProbesAgainOnceTheWindowLapses) {
    mockHttp->setResponse(kUrlA, statusOnly(404));
    NegativeCachePolicy policy = enabled();
    policy.ttlSeconds = 0;  // a window that has always already passed
    engine->setNegativeCachePolicy(policy);

    engine->get(kUrlA, {});
    GetResult again = engine->get(kUrlA, {});

    EXPECT_TRUE(again.errorCode.empty());
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 2);
    // And the failure count carried across, so the escalation is not reset by
    // the probe that discovered the asset is still dead.
    auto record = failureFor(kUrlA);
    ASSERT_TRUE(record.has_value());
    EXPECT_EQ(record->consecutive, 2);
}

TEST_F(NegativeCacheTest, NeverSuppressesA403) {
    // 401/403 are statements about the *client*: they succeed the moment
    // credentials or a signed URL change, and that change is invisible from
    // here. Remembering them means an app that re-authenticates stays broken.
    mockHttp->setResponse(kUrlA, statusOnly(403));
    engine->setNegativeCachePolicy(enabled());

    for (int i = 0; i < 3; ++i) {
        EXPECT_TRUE(engine->get(kUrlA, {}).errorCode.empty());
    }
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 3);
    EXPECT_FALSE(failureFor(kUrlA).has_value());
}

TEST_F(NegativeCacheTest, DoesNotRememberATransportFailureByDefault) {
    // A transport failure describes the client's network, not the asset -
    // remembering one would let a train tunnel poison everything requested
    // during it.
    HttpResponse dead;
    dead.statusCode = 0;
    dead.error = "connection reset";
    mockHttp->setResponse(kUrlA, dead);
    engine->setNegativeCachePolicy(enabled());

    engine->get(kUrlA, {});
    engine->get(kUrlA, {});

    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 2);
    EXPECT_FALSE(failureFor(kUrlA).has_value());
}

TEST_F(NegativeCacheTest, RemembersATransportFailureWhenAskedTo) {
    HttpResponse dead;
    dead.statusCode = 0;
    dead.error = "connection reset";
    mockHttp->setResponse(kUrlA, dead);
    NegativeCachePolicy policy = enabled();
    policy.transport = true;
    policy.after = 1;
    engine->setNegativeCachePolicy(policy);

    engine->get(kUrlA, {});
    EXPECT_EQ(engine->get(kUrlA, {}).errorCode, "REQUEST_SUPPRESSED");
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 1);
}

// ─── Recovery ─────────────────────────────────────────────────

TEST_F(NegativeCacheTest, OneSuccessVoidsTheHistory) {
    mockHttp->setResponse(kUrlA, statusOnly(404));
    NegativeCachePolicy policy = enabled();
    policy.ttlSeconds = 0;
    engine->setNegativeCachePolicy(policy);

    engine->get(kUrlA, {});
    ASSERT_TRUE(failureFor(kUrlA).has_value());

    mockHttp->setResponse(kUrlA, okBody());
    GetResult recovered = engine->get(kUrlA, {});
    ASSERT_TRUE(recovered.error.empty()) << recovered.error;

    EXPECT_FALSE(failureFor(kUrlA).has_value());
}

TEST_F(NegativeCacheTest, ClearFailureReopensTheAssetImmediately) {
    // The "try again" button: bypasses the window without waiting it out.
    mockHttp->setResponse(kUrlA, statusOnly(404));
    engine->setNegativeCachePolicy(enabled());

    engine->get(kUrlA, {});
    ASSERT_EQ(engine->get(kUrlA, {}).errorCode, "REQUEST_SUPPRESSED");

    const std::string cacheKey = engine->resolveCacheKey(kUrlA, {});
    EXPECT_TRUE(engine->clearFailure(cacheKey));
    EXPECT_FALSE(engine->clearFailure(cacheKey)) << "nothing left to clear";

    engine->get(kUrlA, {});
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 2);
}

TEST_F(NegativeCacheTest, ClearFailuresDropsThemAll) {
    mockHttp->setResponse(kUrlA, statusOnly(404));
    mockHttp->setResponse(kUrlB, statusOnly(404));
    engine->setNegativeCachePolicy(enabled());

    engine->get(kUrlA, {});
    engine->get(kUrlB, {});

    EXPECT_EQ(engine->clearFailures(), 2);
    EXPECT_FALSE(failureFor(kUrlA).has_value());
    EXPECT_FALSE(failureFor(kUrlB).has_value());
}

TEST_F(NegativeCacheTest, ConsultFalseBypassesAnActiveWindow) {
    mockHttp->setResponse(kUrlA, statusOnly(404));
    engine->setNegativeCachePolicy(enabled());

    engine->get(kUrlA, {});
    ASSERT_EQ(engine->get(kUrlA, {}).errorCode, "REQUEST_SUPPRESSED");

    GetOptions bypass;
    NegativeCachePolicy override = enabled();
    override.consult = false;
    bypass.negativeCache = override;

    EXPECT_TRUE(engine->get(kUrlA, bypass).errorCode.empty());
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 2);
    // The history survives the bypass, so an ordinary request is still
    // suppressed afterwards - a one-shot retry, not a per-asset opt-out.
    EXPECT_EQ(engine->get(kUrlA, {}).errorCode, "REQUEST_SUPPRESSED");
}

// ─── Server hints ─────────────────────────────────────────────

TEST_F(NegativeCacheTest, HonoursRetryAfterOnTheErrorResponse) {
    mockHttp->setResponse(kUrlA, statusOnly(503, {{"retry-after", "1200"}}));
    NegativeCachePolicy policy = enabled();
    policy.after = 1;
    // The hint has to beat the ceiling too, or honouring it would be a lie.
    policy.maxTtlSeconds = 100000;
    engine->setNegativeCachePolicy(policy);

    const int64_t before = std::chrono::duration_cast<std::chrono::milliseconds>(
                               std::chrono::system_clock::now().time_since_epoch())
                               .count();
    engine->get(kUrlA, {});

    auto record = failureFor(kUrlA);
    ASSERT_TRUE(record.has_value());
    EXPECT_GE(record->suppressUntil - before, 1'190'000);
}

TEST_F(NegativeCacheTest, NoStoreOnTheErrorDeclinesToRemember) {
    mockHttp->setResponse(kUrlA, statusOnly(404, {{"cache-control", "no-store"}}));
    engine->setNegativeCachePolicy(enabled());

    engine->get(kUrlA, {});
    engine->get(kUrlA, {});

    EXPECT_FALSE(failureFor(kUrlA).has_value());
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 2);
}

// ─── Composition with the rest of the cache ───────────────────

TEST_F(NegativeCacheTest, AFailureOnlyRowIsNeverServedAsAHit) {
    // The row exists to carry the record and holds no bytes. Served as a hit it
    // would be a permanent success returning an empty URI - the exact
    // pathology `isFailureOnlyEntry` exists to prevent.
    mockHttp->setResponse(kUrlA, statusOnly(404));
    NegativeCachePolicy policy = enabled();
    policy.ttlSeconds = 0;
    engine->setNegativeCachePolicy(policy);

    engine->get(kUrlA, {});
    const std::string cacheKey = engine->resolveCacheKey(kUrlA, {});
    ASSERT_TRUE(index->get(cacheKey).has_value()) << "the record needs a row to live on";

    GetResult again = engine->get(kUrlA, {});
    EXPECT_FALSE(again.fromCache);
    EXPECT_FALSE(again.error.empty());
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 2) << "it went to the network, not the row";
}

TEST_F(NegativeCacheTest, SuppressesNetworkOnlyToo) {
    // Network-only means "do not read bytes from the cache". This feature is
    // not about bytes, and exempting the strategy that hits the origin hardest
    // would leave it with no protection at all.
    mockHttp->setResponse(kUrlA, statusOnly(404));
    engine->setNegativeCachePolicy(enabled());

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;

    engine->get(kUrlA, opts);
    EXPECT_EQ(engine->get(kUrlA, opts).errorCode, "REQUEST_SUPPRESSED");
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 1);
}

TEST_F(NegativeCacheTest, KeepsServingBytesUnderStaleIfErrorWhileSparingTheOrigin) {
    // The reason the record is an annotation on the entry rather than an entry
    // of its own: an asset can have both bytes and a failure.
    mockHttp->setResponse(kUrlA, okBody());
    NegativeCachePolicy policy = enabled();
    policy.after = 1;
    engine->setNegativeCachePolicy(policy);

    GetOptions ttl1;
    ttl1.ttl = 1;
    ASSERT_TRUE(engine->get(kUrlA, ttl1).error.empty());

    // Expire it, then have the revalidation fail.
    const std::string cacheKey = engine->resolveCacheKey(kUrlA, {});
    auto entry = index->get(cacheKey);
    ASSERT_TRUE(entry.has_value());
    entry->expiresAt = 1;
    index->put(*entry);
    mockHttp->setResponse(kUrlA, statusOnly(500));

    GetResult stale = engine->get(kUrlA, {});
    EXPECT_TRUE(stale.fromCache) << "stale-if-error should still serve the bytes";
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 2);

    // The failure was remembered even though the caller was served, so the
    // next call is served from the bytes without the origin being asked again.
    ASSERT_TRUE(failureFor(kUrlA).has_value());
    GetResult again = engine->get(kUrlA, {});
    EXPECT_TRUE(again.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 2);
    EXPECT_GT(index->get(cacheKey)->cachedBytes, 0) << "the bytes survived";
}

TEST_F(NegativeCacheTest, ByteEvictionLeavesFailureRowsAlone) {
    // They free nothing, so evicting them under byte pressure costs the record
    // and buys no space.
    mockHttp->setResponse(kUrlA, statusOnly(404));
    engine->setNegativeCachePolicy(enabled());
    engine->get(kUrlA, {});
    ASSERT_TRUE(failureFor(kUrlA).has_value());

    // A second engine over the same index and store, with a byte budget that
    // fits one asset - the eviction budget is constructor-only.
    const size_t bodySize = 4096;
    EvictionConfig tightBudget;
    tightBudget.maxSizeBytes = static_cast<int64_t>(bodySize);
    EvictionManager tightEviction(*index, *store, tightBudget);
    StrategyEngine tight(*index, *store, *downloads, tightEviction, events.get());
    RetryPolicy noRetry;
    noRetry.http.enabled = false;
    noRetry.transport.enabled = false;
    tight.setRetryPolicy(noRetry);

    for (int i = 0; i < 3; ++i) {
        const std::string url = "https://cdn.test/real-" + std::to_string(i) + ".bin";
        mockHttp->setResponse(url, okBody(bodySize));
        tight.get(url, {});
    }

    EXPECT_TRUE(failureFor(kUrlA).has_value()) << "the record outlived the byte pressure";
    EXPECT_EQ(engine->get(kUrlA, {}).errorCode, "REQUEST_SUPPRESSED");
}

// ─── Bounds ───────────────────────────────────────────────────

TEST_F(NegativeCacheTest, BoundsFailureOnlyRowsByMaxEntries) {
    NegativeCachePolicy policy = enabled();
    policy.maxEntries = 3;
    engine->setNegativeCachePolicy(policy);

    for (int i = 1; i <= 5; ++i) {
        const std::string url = "https://cdn.test/dead-" + std::to_string(i) + ".bin";
        mockHttp->setResponse(url, statusOnly(404));
        engine->get(url, {});
        // The bound is least-recent-first, and `lastFailedAt` is millisecond
        // wall clock - without a gap the five records tie and the eviction
        // order is unspecified.
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }

    int held = 0;
    for (const auto& [cacheKey, entry] : index->entries()) {
        (void)cacheKey;
        if (entry.failure.has_value()) ++held;
    }
    EXPECT_EQ(held, 3);
    EXPECT_FALSE(failureFor("https://cdn.test/dead-1.bin").has_value()) << "oldest went first";
    EXPECT_TRUE(failureFor("https://cdn.test/dead-5.bin").has_value());
}

TEST_F(NegativeCacheTest, SweepsRecordsPastTheRetentionGrace) {
    NegativeCachePolicy policy = enabled();
    policy.retainAfterExpirySeconds = 0;  // sweep as soon as the window lapses
    policy.ttlSeconds = 0;
    engine->setNegativeCachePolicy(policy);

    mockHttp->setResponse(kUrlA, statusOnly(404));
    engine->get(kUrlA, {});
    ASSERT_TRUE(failureFor(kUrlA).has_value());

    // The sweep runs on write rather than on a timer, so a later failure is
    // what collects the earlier one.
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
    mockHttp->setResponse(kUrlB, statusOnly(404));
    engine->get(kUrlB, {});

    EXPECT_FALSE(failureFor(kUrlA).has_value());
}

// ─── Persistence ──────────────────────────────────────────────

TEST_F(NegativeCacheTest, RecordsSurviveARestart) {
    // The difference between this and retry, in one test: retry forgets
    // everything when the process ends, and this does not.
    mockHttp->setResponse(kUrlA, statusOnly(404));
    engine->setNegativeCachePolicy(enabled());
    engine->get(kUrlA, {});
    ASSERT_EQ(mockHttp->getRequestCount(kUrlA), 1);

    restart();
    engine->setNegativeCachePolicy(enabled());

    EXPECT_EQ(engine->get(kUrlA, {}).errorCode, "REQUEST_SUPPRESSED");
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 1) << "still nothing asked of the origin";
}

TEST_F(NegativeCacheTest, TheSyncPassDoesNotReclaimAFailureRow) {
    // A failure row has an index entry and no bytes, which is precisely the
    // shape the orphan sweep exists to reclaim. Reclaiming it would hand a dead
    // asset its full request budget back on the next sync.
    mockHttp->setResponse(kUrlA, statusOnly(404));
    engine->setNegativeCachePolicy(enabled());
    engine->get(kUrlA, {});

    CacheSyncEngine sync(*index, *store, *events);
    SyncResult result = sync.sync(/*removeOrphans=*/true, /*automatic=*/false);

    EXPECT_TRUE(result.orphanedEntries.empty());
    EXPECT_EQ(engine->get(kUrlA, {}).errorCode, "REQUEST_SUPPRESSED");
}

// ─── Observability ────────────────────────────────────────────

TEST_F(NegativeCacheTest, EmitsRememberedSuppressedAndCleared) {
    std::vector<EventType> seen;
    std::vector<CacheEvent> payloads;
    for (EventType t : {EventType::FailureRemembered, EventType::FetchSuppressed,
                        EventType::FailureCleared}) {
        events->on(t, [&](const CacheEvent& e) {
            seen.push_back(e.type);
            payloads.push_back(e);
        });
    }

    mockHttp->setResponse(kUrlA, statusOnly(404));
    NegativeCachePolicy policy = enabled();
    policy.ttlSeconds = 60;
    engine->setNegativeCachePolicy(policy);

    engine->get(kUrlA, {});
    engine->get(kUrlA, {});
    engine->clearFailure(engine->resolveCacheKey(kUrlA, {}));

    ASSERT_EQ(seen.size(), 3u);
    EXPECT_EQ(seen[0], EventType::FailureRemembered);
    EXPECT_EQ(seen[1], EventType::FetchSuppressed);
    EXPECT_EQ(seen[2], EventType::FailureCleared);

    EXPECT_EQ(payloads[0].httpStatus, 404);
    EXPECT_GT(payloads[0].suppressUntil, 0);
    EXPECT_EQ(payloads[1].consecutiveFailures, 1);
}

// ─── End to end through MediaCache ────────────────────────────
//
// The engine-level cases above wire the policy in directly. These prove the
// path a host actually uses: config JSON → MediaCacheConfig → the engine, and
// the public inspection API keyed by URL rather than by cache key.

class NegativeCacheEndToEndTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<MediaCache> cache;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() /
                 ("mc_negative_e2e_" +
                  std::to_string(reinterpret_cast<uintptr_t>(this)));
        fs::remove_all(tmpDir);
        fs::create_directories(tmpDir);
        mockHttp = std::make_shared<MockPlatformHttp>();

        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.http = mockHttp;
        config.retryPolicy.http.enabled = false;
        config.retryPolicy.transport.enabled = false;
        // Through the JSON, so the parse and the wiring are both under test.
        parseNegativeCachePolicyJson(R"({"enabled":true})", config.negativeCache);
        cache = std::make_unique<MediaCache>(config);
    }

    void TearDown() override {
        cache.reset();
        fs::remove_all(tmpDir);
    }
};

TEST_F(NegativeCacheEndToEndTest, ConfigJsonEnablesItAndMetricsReportIt) {
    mockHttp->setResponse(kUrlA, statusOnly(404));

    GetResult first = cache->get(kUrlA, {});
    ASSERT_FALSE(first.error.empty());

    for (int i = 0; i < 4; ++i) {
        EXPECT_EQ(cache->get(kUrlA, {}).errorCode, "REQUEST_SUPPRESSED");
    }
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 1);

    CacheMetrics m = cache->getMetrics();
    EXPECT_EQ(m.suppressedRequests, 4);
    EXPECT_EQ(m.activeFailures, 1);
    // A suppressed request is neither a hit nor a miss nor an error: nothing
    // was attempted and nothing was served.
    EXPECT_EQ(m.totalRequests, 1);
    EXPECT_EQ(m.failedDownloads, 1);
}

TEST_F(NegativeCacheEndToEndTest, InspectsAndClearsByUrl) {
    mockHttp->setResponse(kUrlA, statusOnly(410));
    cache->get(kUrlA, {});

    auto record = cache->getFailure(kUrlA);
    ASSERT_TRUE(record.has_value());
    EXPECT_EQ(record->status, 410);
    // 410 Gone is the strongest "not coming back" the web has, so its window
    // is hours rather than minutes.
    EXPECT_GT(record->suppressUntil - record->lastFailedAt, 60 * 60 * 1000);

    EXPECT_TRUE(cache->clearFailure(kUrlA));
    EXPECT_FALSE(cache->getFailure(kUrlA).has_value());
    EXPECT_EQ(cache->getMetrics().activeFailures, 0);
}

TEST_F(NegativeCacheEndToEndTest, SoftInvalidationClearsTheRecord) {
    // A soft invalidation says "check this again", which is the same
    // instruction an active window is currently refusing.
    mockHttp->setResponse(kUrlA, statusOnly(404));
    cache->get(kUrlA, {});
    ASSERT_EQ(cache->get(kUrlA, {}).errorCode, "REQUEST_SUPPRESSED");

    cache->invalidate(kUrlA, InvalidationMode::Soft);

    EXPECT_FALSE(cache->getFailure(kUrlA).has_value());
    cache->get(kUrlA, {});
    EXPECT_EQ(mockHttp->getRequestCount(kUrlA), 2);
}

// ─── C ABI ────────────────────────────────────────────────────

TEST(NegativeCacheCapi, ConfigFieldInspectionAndClearing) {
    const fs::path dir = fs::temp_directory_path() / "mc_negative_capi";
    fs::remove_all(dir);
    fs::create_directories(dir);

    mc_config_t cfg;
    mc_config_init(&cfg);
    const std::string base = dir.string();
    cfg.base_path = base.c_str();
    cfg.negative_cache_json = R"({"enabled":true})";
    // No HTTP implementation is wired, so every fetch fails at the transport
    // and the default policy declines to remember it - which is the point of
    // the first assertion.
    mc_cache_t cache = mc_create(&cfg);
    ASSERT_NE(cache, nullptr);

    mc_get_options_t opts;
    mc_get_options_init(&opts);
    mc_get_result_t first = mc_get(cache, kUrlA, &opts);
    EXPECT_EQ(first.error_code, nullptr) << "a real failure carries no code";

    char* none = mc_get_failure_json(cache, kUrlA);
    EXPECT_EQ(none, nullptr) << "a transport failure is not remembered by default";
    mc_free_string(none);

    // The metrics fields exist and read zero rather than garbage.
    mc_metrics_t metrics = mc_get_metrics(cache);
    EXPECT_EQ(metrics.suppressed_requests, 0);
    EXPECT_EQ(metrics.active_failures, 0);

    EXPECT_EQ(mc_clear_failure(cache, kUrlA), 0);
    EXPECT_EQ(mc_clear_failures(cache), 0);

    // Null handles are answered, not crashed through.
    EXPECT_EQ(mc_get_failure_json(nullptr, kUrlA), nullptr);
    EXPECT_EQ(mc_clear_failure(nullptr, kUrlA), 0);
    EXPECT_EQ(mc_clear_failures(nullptr), 0);
    mc_free_string(nullptr);

    mc_destroy(cache);
    fs::remove_all(dir);
}

// ─── Config parsing ───────────────────────────────────────────

TEST(NegativeCacheJson, ParsesTheCanonicalShape) {
    NegativeCachePolicy p;
    ASSERT_TRUE(parseNegativeCachePolicyJson(R"({
        "enabled": true,
        "consult": false,
        "after": 2,
        "ttlSeconds": 90,
        "maxTtlSeconds": 900,
        "backoff": "linear",
        "transport": true,
        "maxEntries": 64,
        "retainAfterExpirySeconds": 30,
        "perStatusCode": { "404": { "remember": false }, "429": { "ttlSeconds": 5 } }
    })", p));

    EXPECT_TRUE(p.enabled);
    EXPECT_FALSE(p.consult);
    EXPECT_EQ(p.after, 2);
    EXPECT_EQ(p.ttlSeconds, 90);
    EXPECT_EQ(p.maxTtlSeconds, 900);
    EXPECT_EQ(p.backoff, BackoffStrategy::Linear);
    EXPECT_TRUE(p.transport);
    EXPECT_EQ(p.maxEntries, 64);
    EXPECT_EQ(p.retainAfterExpirySeconds, 30);
    ASSERT_EQ(p.perStatusCode.count(404), 1u);
    EXPECT_EQ(p.perStatusCode[404].remember, 0);
    EXPECT_EQ(p.perStatusCode[429].ttlSeconds, 5);
    // Untouched by this document, so still tristate-unset.
    EXPECT_EQ(p.perStatusCode[404].after, -1);
}

TEST(NegativeCacheJson, LeavesDefaultsAloneAndStaysOff) {
    NegativeCachePolicy p;
    EXPECT_FALSE(p.enabled) << "off unless explicitly enabled";
    EXPECT_FALSE(p.transport);

    // Empty and malformed input must not switch anything on.
    EXPECT_FALSE(parseNegativeCachePolicyJson("", p));
    EXPECT_FALSE(parseNegativeCachePolicyJson("not json", p));
    EXPECT_FALSE(parseNegativeCachePolicyJson("[1,2]", p));
    EXPECT_FALSE(p.enabled);

    // Sparse merge: one key set, the rest left at their defaults.
    ASSERT_TRUE(parseNegativeCachePolicyJson(R"({"enabled":true})", p));
    EXPECT_TRUE(p.enabled);
    EXPECT_TRUE(p.consult);
    EXPECT_TRUE(p.remember);
    EXPECT_EQ(p.after, -1);
    EXPECT_EQ(p.maxEntries, 2048);
}

// ─── Policy arithmetic ────────────────────────────────────────

TEST(NegativeCachePolicyArithmetic, DoublesTheWindowThenCapsIt) {
    NegativeCachePolicy p;
    p.enabled = true;
    p.after = 1;
    p.ttlSeconds = 30;
    p.maxTtlSeconds = 240;

    FailureOutcome outcome{404, "HTTP_ERROR", "HTTP 404"};
    std::optional<FailureRecord> record;
    std::vector<int64_t> windows;
    for (int i = 0; i < 6; ++i) {
        record = recordFailure(record.has_value() ? &*record : nullptr, outcome, p,
                               /*nowMs=*/0);
        ASSERT_TRUE(record.has_value());
        windows.push_back(record->suppressUntil / 1000);
    }

    EXPECT_EQ(windows, (std::vector<int64_t>{30, 60, 120, 240, 240, 240}));
    EXPECT_EQ(record->consecutive, 6);
    EXPECT_EQ(record->firstFailedAt, 0) << "the episode's start is carried, not reset";
}

TEST(NegativeCachePolicyArithmetic, EscalationCountsFromTheThreshold) {
    // Whatever `after` is set to, the first suppression is the base window -
    // otherwise raising the threshold would silently lengthen the first pause.
    NegativeCachePolicy p;
    p.enabled = true;
    p.after = 3;
    p.ttlSeconds = 30;

    FailureOutcome outcome{503, "HTTP_ERROR", "HTTP 503"};
    std::optional<FailureRecord> record;
    for (int i = 0; i < 3; ++i) {
        record = recordFailure(record.has_value() ? &*record : nullptr, outcome, p, 0);
        ASSERT_TRUE(record.has_value());
    }
    EXPECT_EQ(record->suppressUntil / 1000, 30);
}

TEST(NegativeCachePolicyArithmetic, ADifferentStatusStartsItsOwnCount) {
    // A 500 following three 404s is a different story about the asset.
    NegativeCachePolicy p;
    p.enabled = true;

    auto first = recordFailure(nullptr, FailureOutcome{404, "HTTP_ERROR", "HTTP 404"}, p, 0);
    ASSERT_TRUE(first.has_value());
    ASSERT_EQ(first->consecutive, 1);

    auto second = recordFailure(&*first, FailureOutcome{500, "HTTP_ERROR", "HTTP 500"}, p, 0);
    ASSERT_TRUE(second.has_value());
    EXPECT_EQ(second->consecutive, 1);
    EXPECT_EQ(second->status, 500);
    EXPECT_EQ(second->suppressUntil, 0) << "500 is transient: three chances before suppressing";
}

TEST(NegativeCachePolicyArithmetic, CancellationIsNotAFailureOfTheAsset) {
    EXPECT_FALSE(classifyFailure(0, "Cancelled").has_value());
    EXPECT_FALSE(classifyFailure(0, "request aborted").has_value());

    auto transport = classifyFailure(0, "getaddrinfo ENOTFOUND cdn.test");
    ASSERT_TRUE(transport.has_value());
    EXPECT_EQ(transport->status, 0);
    EXPECT_EQ(transport->errorCode, "NETWORK_ERROR");
}

TEST(NegativeCachePolicyArithmetic, ReadsRetryAfterAsSecondsOrADate) {
    auto delta = parseServerFailureHint({{"retry-after", "120"}}, 0);
    ASSERT_TRUE(delta.seconds.has_value());
    EXPECT_EQ(*delta.seconds, 120);

    auto asDate = parseServerFailureHint({{"Retry-After", "Thu, 01 Jan 1970 00:02:00 GMT"}}, 0);
    ASSERT_TRUE(asDate.seconds.has_value());
    EXPECT_EQ(*asDate.seconds, 120);

    // A date already in the past clamps to zero rather than going negative.
    auto past = parseServerFailureHint({{"retry-after", "Thu, 01 Jan 1970 00:00:00 GMT"}}, 60'000);
    ASSERT_TRUE(past.seconds.has_value());
    EXPECT_EQ(*past.seconds, 0);

    // Cache-Control wins, and no-store is distinct from an absent hint.
    auto noStore = parseServerFailureHint({{"cache-control", "no-store"}}, 0);
    EXPECT_TRUE(noStore.noStore);
    EXPECT_FALSE(noStore.seconds.has_value());

    auto maxAge = parseServerFailureHint({{"cache-control", "max-age=45, public"}}, 0);
    ASSERT_TRUE(maxAge.seconds.has_value());
    EXPECT_EQ(*maxAge.seconds, 45);

    EXPECT_FALSE(parseServerFailureHint({}, 0).seconds.has_value());
}

TEST(NegativeCachePolicyArithmetic, SweepsOnlyPastTheRetentionGrace) {
    // Not simply `now >= suppressUntil`: dropping the record also drops
    // `consecutive`, which resets the escalation and hands a chronically dead
    // asset its full request budget back.
    NegativeCachePolicy p;
    p.retainAfterExpirySeconds = 60;

    FailureRecord record;
    record.lastFailedAt = 0;
    record.suppressUntil = 10'000;

    EXPECT_FALSE(isSweepable(record, p, 10'001));
    EXPECT_FALSE(isSweepable(record, p, 69'999));
    EXPECT_TRUE(isSweepable(record, p, 70'000));

    EXPECT_TRUE(isSuppressed(record, 9'999));
    EXPECT_FALSE(isSuppressed(record, 10'000));

    // A record that is counting but not yet suppressing is measured from the
    // failure itself, since it has no window to measure from.
    FailureRecord counting;
    counting.lastFailedAt = 5'000;
    EXPECT_FALSE(isSuppressed(counting, 5'001));
    EXPECT_TRUE(isSweepable(counting, p, 65'000));
}
