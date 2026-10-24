#include <gtest/gtest.h>
#include <cstring>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <filesystem>
#include <thread>
#include <chrono>
#include <atomic>

namespace fs = std::filesystem;
using namespace mediacache;

class MediaCacheTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<MediaCache> cache;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_facade_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);

        mockHttp = std::make_shared<MockPlatformHttp>();

        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.maxSizeBytes = 10 * 1024 * 1024;
        config.strategy = CacheStrategy::CacheFirst;
        config.maxConcurrentDownloads = 2;
        config.http = mockHttp;

        cache = std::make_unique<MediaCache>(config);
    }

    void TearDown() override {
        cache.reset();
        fs::remove_all(tmpDir);
    }

    void setMockResponse(const std::string& url, const std::vector<uint8_t>& body) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = body;
        resp.headers["content-length"] = std::to_string(body.size());
        mockHttp->setResponse(url, resp);
    }
};

TEST_F(MediaCacheTest, GetAndCache) {
    std::string url = "https://example.com/video.mp4";
    setMockResponse(url, {1, 2, 3, 4, 5});

    GetResult first = cache->get(url);
    EXPECT_FALSE(first.fromCache);
    EXPECT_EQ(first.sizeBytes, 5);
    EXPECT_EQ(first.cacheKey, url);

    GetResult second = cache->get(url);
    EXPECT_TRUE(second.fromCache);
    EXPECT_EQ(second.sizeBytes, 5);
}

TEST_F(MediaCacheTest, Has) {
    std::string url = "https://example.com/has.mp4";
    setMockResponse(url, {1, 2, 3});

    EXPECT_FALSE(cache->has(url));

    cache->get(url);

    EXPECT_TRUE(cache->has(url));
}

// `has` takes a URL or a key. A URL the caller has not normalized - a fragment,
// query params in another order - resolves to the same key `get` stored under,
// so asking with the URL you fetched with is always right.
TEST_F(MediaCacheTest, HasAcceptsAnUnnormalizedUrl) {
    std::string url = "https://example.com/has-raw.mp4?b=2&a=1";
    setMockResponse(url, {1, 2, 3});
    cache->get(url);

    const std::string cacheKey = cache->resolveCacheKey(url);
    ASSERT_TRUE(cache->has(cacheKey));
    EXPECT_TRUE(cache->has(url + "#t=30"));
}

// A custom cache key is stored verbatim, so it answers to itself and not to the
// URL it was fetched from - the URL resolves to a derived key nothing wrote.
TEST_F(MediaCacheTest, HasFindsACustomKeyButNotItsUrl) {
    std::string url = "https://example.com/has-custom.mp4";
    setMockResponse(url, {1, 2, 3});

    GetOptions opts;
    opts.cacheKey = "poster:42";
    cache->get(url, opts);

    EXPECT_TRUE(cache->has("poster:42"));
    EXPECT_FALSE(cache->has(url));
}

TEST_F(MediaCacheTest, Invalidate) {
    std::string url = "https://example.com/invalidate.mp4";
    setMockResponse(url, {1, 2, 3});

    cache->get(url);
    EXPECT_TRUE(cache->has(url));

    cache->invalidate(url);
    EXPECT_FALSE(cache->has(url));

    GetResult result = cache->get(url);
    EXPECT_FALSE(result.fromCache);
}

TEST_F(MediaCacheTest, Clear) {
    std::string urlA = "https://example.com/a.mp4";
    std::string urlB = "https://example.com/b.mp4";
    std::string urlC = "https://example.com/c.mp4";
    setMockResponse(urlA, {1, 2});
    setMockResponse(urlB, {3, 4});
    setMockResponse(urlC, {5, 6});

    cache->get(urlA);
    cache->get(urlB);
    cache->get(urlC);
    EXPECT_EQ(cache->listAll().size(), 3u);

    cache->clear();

    EXPECT_EQ(cache->listAll().size(), 0u);
    EXPECT_FALSE(cache->has(urlA));
    EXPECT_FALSE(cache->has(urlB));
    EXPECT_FALSE(cache->has(urlC));
}

TEST_F(MediaCacheTest, Stats) {
    setMockResponse("https://example.com/s1.mp4", {1, 2, 3});
    setMockResponse("https://example.com/s2.mp4", {4, 5, 6, 7});

    cache->get("https://example.com/s1.mp4");
    cache->get("https://example.com/s2.mp4");

    auto s = cache->stats();
    EXPECT_GT(s.totalSizeBytes, 0);
    EXPECT_EQ(s.entryCount, 2);
    EXPECT_EQ(s.maxSizeBytes, 10 * 1024 * 1024);
}

TEST_F(MediaCacheTest, Metrics) {
    auto& emitter = cache->eventEmitter();

    CacheEvent miss{};
    miss.type = EventType::CacheMiss;
    miss.cacheKey = "https://example.com/m.mp4";
    emitter.emit(miss);

    CacheEvent hit{};
    hit.type = EventType::CacheHit;
    hit.cacheKey = "https://example.com/m.mp4";
    hit.sizeBytes = 500;
    emitter.emit(hit);

    auto m = cache->getMetrics();
    EXPECT_EQ(m.totalRequests, 2);
    EXPECT_EQ(m.cacheMisses, 1);
    EXPECT_EQ(m.cacheHits, 1);
    EXPECT_GT(m.hitRate, 0.0);
    EXPECT_EQ(m.totalBytesServedFromCache, 500);
    EXPECT_EQ(m.totalRetries, 0);
    EXPECT_EQ(m.queuedDownloads, 0);
}

TEST_F(MediaCacheTest, Events) {
    int hitCount = 0;
    std::string hitKey;

    auto unsub = cache->on(EventType::CacheHit, [&](const CacheEvent& e) {
        hitCount++;
        hitKey = e.cacheKey;
    });

    CacheEvent event{};
    event.type = EventType::CacheHit;
    event.cacheKey = "event-test-key";
    event.sizeBytes = 1024;
    cache->eventEmitter().emit(event);

    EXPECT_EQ(hitCount, 1);
    EXPECT_EQ(hitKey, "event-test-key");

    unsub();
    cache->eventEmitter().emit(event);
    EXPECT_EQ(hitCount, 1);
}

TEST_F(MediaCacheTest, CreateStreamingSession) {
    auto session = cache->createStreamingSession(
        "stream-key", "https://example.com/stream.mp4");
    EXPECT_NE(session, nullptr);
}

TEST_F(MediaCacheTest, StreamingSessionCacheOnlySkipsDownloads) {
    StreamingConfig config;
    config.cacheStrategy = CacheStrategy::CacheOnly;
    auto session = cache->createStreamingSession(
        "co-stream-key", "https://example.com/offline.mp4", config);
    EXPECT_NE(session, nullptr);
    EXPECT_EQ(session->cacheStrategy(), CacheStrategy::CacheOnly);

    session->requestRange(0, 10000);
    session->requestForTime(5000);

    auto qs = cache->downloadManager().getQueueState();
    EXPECT_EQ(qs.active, 0);
    EXPECT_EQ(qs.queued, 0);
}

TEST_F(MediaCacheTest, StreamingSessionAppliesRequestOptionsToEntry) {
    auto before = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    StreamingConfig config;
    config.requestOptions.ttl = 3600;  // 1 hour
    config.requestOptions.tags = {"feed", "promo"};
    config.requestOptions.pinned = true;
    config.requestOptions.priority = DownloadPriority::High;
    config.requestOptions.prioritySet = true;
    config.requestOptions.headers = {{"Authorization", "Bearer xyz"}};

    auto session = cache->createStreamingSession(
        "opt-stream-key", "https://example.com/opt.mp4", config);
    ASSERT_NE(session, nullptr);

    auto entry = cache->getMetadata("opt-stream-key");
    ASSERT_TRUE(entry.has_value());
    // TTL → expiresAt roughly now + 3600s.
    EXPECT_GE(entry->expiresAt, before + 3600 * 1000);
    EXPECT_TRUE(entry->pinned);
    EXPECT_EQ(entry->priority, static_cast<int>(DownloadPriority::High));
    ASSERT_EQ(entry->tags.size(), 2u);
    EXPECT_EQ(entry->tags[0], "feed");
    EXPECT_EQ(entry->requestHeaders.at("Authorization"), "Bearer xyz");
}

TEST_F(MediaCacheTest, StreamingSessionOptionsCacheKeyOverridesPositionalKey) {
    // options.cacheKey wins over the positional key as the storage identity,
    // mirroring get()'s resolveKey (closes the streaming/session asymmetry).
    StreamingConfig config;
    config.requestOptions.cacheKey = "logical-key";

    auto session = cache->createStreamingSession(
        "https://example.com/positional.mp4", "https://example.com/positional.mp4",
        config);
    ASSERT_NE(session, nullptr);

    // Entry lands under the explicit cacheKey, not the positional key/url.
    EXPECT_TRUE(cache->getMetadata("logical-key").has_value());
    EXPECT_FALSE(cache->getMetadata("https://example.com/positional.mp4").has_value());
}

TEST_F(MediaCacheTest, StreamingSessionPerCallEvictionMode) {
    StreamingConfig config;
    config.videoEvictionMode = VideoShape::Chunk;

    auto session = cache->createStreamingSession(
        "gran-stream-key", "https://example.com/gran.mp4", config);
    ASSERT_NE(session, nullptr);

    auto entry = cache->getMetadata("gran-stream-key");
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->evictionGranularity, "chunk");
    // Storage was left unset, so asking for chunk eviction promoted it rather
    // than leaving an entry that cannot reclaim what it advertises.
    EXPECT_GT(entry->segmentSize, 0);
}

TEST_F(MediaCacheTest, StreamingSessionResolvesSignedUrl) {
    StreamingConfig config;
    int calls = 0;
    config.requestOptions.resolveSignedUrl = [&](const std::string& cacheKey) {
        ++calls;
        SignedUrlResult r;
        r.url = "https://cdn.example.com/signed.mp4?token=abc";
        r.expiresAt = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count() + 600 * 1000;
        return r;
    };

    auto session = cache->createStreamingSession(
        "signed-stream-key", "https://example.com/origin.mp4", config);
    ASSERT_NE(session, nullptr);
    EXPECT_EQ(calls, 1);

    auto entry = cache->getMetadata("signed-stream-key");
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->url, "https://cdn.example.com/signed.mp4?token=abc");
    EXPECT_GT(entry->signedUrlExpiresAt, 0);
}

TEST_F(MediaCacheTest, StreamingSessionReusesValidStoredSignedUrl) {
    auto soon = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count() + 600 * 1000;

    StreamingConfig config;
    int calls = 0;
    config.requestOptions.resolveSignedUrl = [&](const std::string& cacheKey) {
        ++calls;
        SignedUrlResult r;
        r.url = "https://cdn.example.com/fresh.mp4?token=" + std::to_string(calls);
        r.expiresAt = soon;
        return r;
    };

    // First creation resolves once and stores the signed URL.
    cache->createStreamingSession(
        "reuse-stream-key", "https://example.com/origin.mp4", config);
    EXPECT_EQ(calls, 1);

    // Second creation should reuse the still-valid stored URL - no new resolve.
    cache->createStreamingSession(
        "reuse-stream-key", "https://example.com/origin.mp4", config);
    EXPECT_EQ(calls, 1);

    auto entry = cache->getMetadata("reuse-stream-key");
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->url, "https://cdn.example.com/fresh.mp4?token=1");
}

// ── cache.get() leader: signed-URL 403 recovery model ────────────────
//
// Mirrors the JS `cache.get()` two-layer model:
//   Layer 1 - a 403 on a *reused* signed URL earns ONE free re-resolve (does
//             not consume the retry budget; the stale URL is hit exactly once).
//   Layer 2 - a 403 on a *freshly* signed URL is a real status: no free
//             re-resolve, governed by `perStatusCode`/defaults, and retries
//             reuse that same fresh URL (never re-resolve per attempt).

static int64_t farFutureMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count() + 600 * 1000;
}

TEST_F(MediaCacheTest, GetReusedSignedUrl403FreeReResolveSucceeds) {
    const std::string logical = "https://example.com/asset.mp4";
    const std::string urlA = "https://cdn.example.com/asset.mp4?sig=A";
    const std::string urlB = "https://cdn.example.com/asset.mp4?sig=B";

    int calls = 0;
    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.resolveSignedUrl = [&](const std::string&) {
        ++calls;
        SignedUrlResult r;
        r.url = (calls == 1) ? urlA : urlB;
        r.expiresAt = farFutureMs();
        return r;
    };

    // Seed: first fetch resolves urlA (200) and stores it as the entry URL.
    setMockResponse(urlA, {1, 2, 3, 4});
    GetResult first = cache->get(logical, opts);
    EXPECT_EQ(first.sizeBytes, 4);
    EXPECT_EQ(calls, 1);

    // The urlA signature is now server-side invalid (403), but its stored
    // expiry still looks valid → the leader reuses urlA, gets a 403, then does
    // exactly one free re-resolve to urlB (200).
    HttpResponse forbidden;
    forbidden.statusCode = 403;
    forbidden.error = "Forbidden";
    mockHttp->setResponse(urlA, forbidden);
    setMockResponse(urlB, {5, 6, 7, 8, 9});

    GetResult second = cache->get(logical, opts);
    EXPECT_FALSE(second.fromCache);
    EXPECT_EQ(second.sizeBytes, 5);
    EXPECT_EQ(calls, 2);                              // one free re-resolve
    EXPECT_EQ(mockHttp->getRequestCount(urlA), 2);   // seed + one stale hit
    EXPECT_EQ(mockHttp->getRequestCount(urlB), 1);

    auto entry = cache->getMetadata(logical);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->url, urlB);
}

TEST_F(MediaCacheTest, GetReusedSignedUrl403FailsFastEvenWhenPolicyRetries403) {
    const std::string logical = "https://example.com/asset2.mp4";
    const std::string urlA = "https://cdn.example.com/asset2.mp4?sig=A";
    const std::string urlB = "https://cdn.example.com/asset2.mp4?sig=B";

    RetryPolicy policy;
    policy.http.enabled = true;
    policy.http.maxRetries = 3;
    policy.http.backoff = BackoffStrategy::Fixed;
    policy.http.backoffDelayMs = 1;
    policy.http.backoffJitter = 0.0;
    StatusCodeRetryPolicy p403;
    p403.retry = true;  // app explicitly opts 403 into the retry budget
    policy.http.perStatusCode[403] = p403;

    int calls = 0;
    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.retry = policy;
    opts.resolveSignedUrl = [&](const std::string&) {
        ++calls;
        SignedUrlResult r;
        r.url = (calls == 1) ? urlA : urlB;
        r.expiresAt = farFutureMs();
        return r;
    };

    setMockResponse(urlA, {1, 2, 3});
    cache->get(logical, opts);  // seed: stores urlA
    EXPECT_EQ(calls, 1);

    HttpResponse forbidden;
    forbidden.statusCode = 403;
    forbidden.error = "Forbidden";
    mockHttp->setResponse(urlA, forbidden);
    setMockResponse(urlB, {4, 5, 6});

    GetResult second = cache->get(logical, opts);
    EXPECT_EQ(second.sizeBytes, 3);
    EXPECT_EQ(calls, 2);
    // The reused (stale) URL must NOT consume the retry budget - exactly one
    // stale hit on top of the seed, never `1 + maxRetries`.
    EXPECT_EQ(mockHttp->getRequestCount(urlA), 2);
    EXPECT_EQ(mockHttp->getRequestCount(urlB), 1);
}

TEST_F(MediaCacheTest, GetFreshSignedUrl403IsRealNoFreeReResolve) {
    const std::string logical = "https://example.com/asset3.mp4";
    const std::string urlA = "https://cdn.example.com/asset3.mp4?sig=A";

    int calls = 0;
    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.resolveSignedUrl = [&](const std::string&) {
        ++calls;
        SignedUrlResult r;
        r.url = urlA;
        r.expiresAt = farFutureMs();
        return r;
    };

    // First get is a miss → the URL is freshly resolved this call. A 403 on a
    // just-minted URL is a genuine auth failure: no free re-resolve, and under
    // the default policy a 403 is not retried.
    HttpResponse forbidden;
    forbidden.statusCode = 403;
    forbidden.error = "Forbidden";
    mockHttp->setResponse(urlA, forbidden);

    GetResult r = cache->get(logical, opts);
    EXPECT_EQ(r.sizeBytes, 0);
    EXPECT_EQ(calls, 1);                              // resolved once, no re-resolve
    EXPECT_EQ(mockHttp->getRequestCount(urlA), 1);   // not retried (403 default)
}

TEST_F(MediaCacheTest, GetFreshSignedUrl403ObeysPerStatusRetryReusingFreshUrl) {
    const std::string logical = "https://example.com/asset4.mp4";
    const std::string urlA = "https://cdn.example.com/asset4.mp4?sig=A";

    RetryPolicy policy;
    policy.http.enabled = true;
    policy.http.maxRetries = 2;
    policy.http.backoff = BackoffStrategy::Fixed;
    policy.http.backoffDelayMs = 1;
    policy.http.backoffJitter = 0.0;
    StatusCodeRetryPolicy p403;
    p403.retry = true;
    policy.http.perStatusCode[403] = p403;

    int calls = 0;
    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.retry = policy;
    opts.resolveSignedUrl = [&](const std::string&) {
        ++calls;
        SignedUrlResult r;
        r.url = urlA;
        r.expiresAt = farFutureMs();
        return r;
    };

    HttpResponse forbidden;
    forbidden.statusCode = 403;
    forbidden.error = "Forbidden";
    mockHttp->setResponse(urlA, forbidden);

    GetResult r = cache->get(logical, opts);
    EXPECT_EQ(r.sizeBytes, 0);
    // Fresh URL: resolved exactly once (never re-resolved per attempt), and the
    // 403 obeys the opted-in budget - 1 initial + 2 retries against the SAME URL.
    EXPECT_EQ(calls, 1);
    EXPECT_EQ(mockHttp->getRequestCount(urlA), 3);
}

TEST_F(MediaCacheTest, Sync) {
    setMockResponse("https://example.com/sync.mp4", {1, 2, 3});
    cache->get("https://example.com/sync.mp4");

    auto result = cache->sync();
    EXPECT_EQ(result.orphanedEntries.size(), 0u);
    EXPECT_EQ(result.repairedEntries, 0);
}

TEST_F(MediaCacheTest, GetMetadataReturnsSingleEntry) {
    setMockResponse("https://example.com/single.mp4", {10, 20, 30});
    cache->get("https://example.com/single.mp4");

    auto entry = cache->getMetadata("https://example.com/single.mp4");
    EXPECT_TRUE(entry.has_value());
    EXPECT_EQ(entry->cacheKey, "https://example.com/single.mp4");
    EXPECT_EQ(entry->totalSize, 3);
    EXPECT_TRUE(entry->complete);
}

TEST_F(MediaCacheTest, GetMetadataReturnsNulloptForMissingKey) {
    auto entry = cache->getMetadata("nonexistent-key");
    EXPECT_FALSE(entry.has_value());
}

TEST(BasePathIsolation, TwoInstancesWithDifferentBasePaths) {
    auto http = std::make_shared<MockPlatformHttp>();

    HttpResponse resp;
    resp.statusCode = 200;
    resp.body = {1, 2, 3, 4, 5};
    resp.headers["content-length"] = "5";
    http->setResponse("https://example.com/file.mp4", resp);

    fs::path dirA = fs::temp_directory_path() / "mc_basepath_a";
    fs::path dirB = fs::temp_directory_path() / "mc_basepath_b";
    fs::create_directories(dirA);
    fs::create_directories(dirB);

    MediaCacheConfig cfgA;
    cfgA.basePath = dirA.string();
    cfgA.maxSizeBytes = 10 * 1024 * 1024;
    cfgA.http = http;
    auto cacheA = std::make_unique<MediaCache>(cfgA);

    MediaCacheConfig cfgB;
    cfgB.basePath = dirB.string();
    cfgB.maxSizeBytes = 10 * 1024 * 1024;
    cfgB.http = http;
    auto cacheB = std::make_unique<MediaCache>(cfgB);

    // Store in A, should not appear in B
    cacheA->get("https://example.com/file.mp4");
    EXPECT_TRUE(cacheA->has("https://example.com/file.mp4"));
    EXPECT_FALSE(cacheB->has("https://example.com/file.mp4"));

    // Store in B
    cacheB->get("https://example.com/file.mp4");
    EXPECT_TRUE(cacheB->has("https://example.com/file.mp4"));

    // Clearing A doesn't affect B
    cacheA->clear();
    EXPECT_FALSE(cacheA->has("https://example.com/file.mp4"));
    EXPECT_TRUE(cacheB->has("https://example.com/file.mp4"));

    cacheA.reset();
    cacheB.reset();
    fs::remove_all(dirA);
    fs::remove_all(dirB);
}

TEST(EvictionIntegration, GetEvictsWhenOverBudget) {
    auto http = std::make_shared<MockPlatformHttp>();

    auto make30k = [](uint8_t seed) {
        std::vector<uint8_t> v(30 * 1024);
        for (size_t i = 0; i < v.size(); i++) v[i] = static_cast<uint8_t>((i + seed) % 256);
        return v;
    };

    auto setResp = [&](const std::string& url, std::vector<uint8_t> body) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = std::move(body);
        resp.headers["content-length"] = std::to_string(resp.body.size());
        http->setResponse(url, resp);
    };

    setResp("https://example.com/a.bin", make30k(0));
    setResp("https://example.com/b.bin", make30k(1));
    setResp("https://example.com/c.bin", make30k(2));

    fs::path dir = fs::temp_directory_path() / "mc_eviction_integ";
    fs::remove_all(dir);
    fs::create_directories(dir);

    MediaCacheConfig cfg;
    cfg.basePath = dir.string();
    cfg.maxSizeBytes = 50 * 1024;  // 50 KB
    cfg.http = http;

    auto cache = std::make_unique<MediaCache>(cfg);

    cache->get("https://example.com/a.bin");
    cache->get("https://example.com/b.bin");
    cache->get("https://example.com/c.bin");

    auto s = cache->stats();
    EXPECT_LE(s.totalSizeBytes, 50 * 1024)
        << "Cache totalSizeBytes (" << s.totalSizeBytes
        << ") should be <= maxSizeBytes (51200) after eviction";

    cache.reset();
    fs::remove_all(dir);
}

TEST_F(MediaCacheTest, InvalidateByTag) {
    std::string url1 = "https://example.com/tagged1.mp4";
    std::string url2 = "https://example.com/tagged2.mp4";
    std::string url3 = "https://example.com/untagged.mp4";
    setMockResponse(url1, {1, 2, 3});
    setMockResponse(url2, {4, 5, 6});
    setMockResponse(url3, {7, 8, 9});

    GetOptions opts1;
    opts1.tags = {"video"};
    cache->get(url1, opts1);

    GetOptions opts2;
    opts2.tags = {"video"};
    cache->get(url2, opts2);

    cache->get(url3);

    EXPECT_EQ(cache->listAll().size(), 3u);

    int removed = cache->invalidateByTag("video");
    EXPECT_EQ(removed, 2);

    EXPECT_FALSE(cache->has(url1));
    EXPECT_FALSE(cache->has(url2));
    EXPECT_TRUE(cache->has(url3));
}

TEST_F(MediaCacheTest, InvalidateManyRemovesEveryKnownKey) {
    std::string url1 = "https://example.com/batch1.mp4";
    std::string url2 = "https://example.com/batch2.mp4";
    std::string url3 = "https://example.com/kept.mp4";
    setMockResponse(url1, {1, 2, 3});
    setMockResponse(url2, {4, 5, 6});
    setMockResponse(url3, {7, 8, 9});

    auto r1 = cache->get(url1);
    auto r2 = cache->get(url2);
    cache->get(url3);
    EXPECT_EQ(cache->listAll().size(), 3u);

    int removed = cache->invalidateMany({r1.cacheKey, r2.cacheKey});
    EXPECT_EQ(removed, 2);

    EXPECT_FALSE(cache->has(url1));
    EXPECT_FALSE(cache->has(url2));
    EXPECT_TRUE(cache->has(url3));
}

TEST_F(MediaCacheTest, InvalidateManyCountsOnlyKeysThatWereThere) {
    std::string url = "https://example.com/batch-partial.mp4";
    setMockResponse(url, {1, 2, 3});
    auto r = cache->get(url);

    // A caller working from stale state hands over keys that are already gone;
    // the count tells it what was actually removed.
    EXPECT_EQ(cache->invalidateMany({r.cacheKey, "never-cached", "also-not-here"}), 1);
    EXPECT_EQ(cache->invalidateMany({r.cacheKey}), 0);
    EXPECT_EQ(cache->invalidateMany({}), 0);
}

TEST_F(MediaCacheTest, InvalidateManySoftKeepsTheBytesAndExpiresTheEntries) {
    std::string url1 = "https://example.com/soft1.mp4";
    std::string url2 = "https://example.com/soft2.mp4";
    setMockResponse(url1, {1, 2, 3});
    setMockResponse(url2, {4, 5, 6});
    auto r1 = cache->get(url1);
    auto r2 = cache->get(url2);

    EXPECT_EQ(cache->invalidateMany({r1.cacheKey, r2.cacheKey}, InvalidationMode::Soft), 2);

    // Soft leaves the rows in place, stale, so stale-while-revalidate can
    // still serve them - the opposite of the hard pass above.
    EXPECT_EQ(cache->listAll().size(), 2u);
    auto e1 = cache->getMetadata(r1.cacheKey);
    ASSERT_TRUE(e1.has_value());
    EXPECT_TRUE(e1->stale);
}

TEST_F(MediaCacheTest, AfterASoftInvalidateTheNextGetGoesBackToTheServer) {
    std::string url = "https://example.com/soft-refresh.bin";
    setMockResponse(url, {1, 2, 3});
    auto first = cache->get(url);
    ASSERT_TRUE(first.error.empty()) << first.error;
    ASSERT_EQ(mockHttp->getRequestCount(url), 1);

    cache->invalidate(first.cacheKey, InvalidationMode::Soft);
    auto second = cache->get(url);
    ASSERT_TRUE(second.error.empty()) << second.error;
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);

    auto third = cache->get(url);
    ASSERT_TRUE(third.error.empty()) << third.error;
    EXPECT_EQ(mockHttp->getRequestCount(url), 2) << "the refresh made it fresh again";
}

TEST_F(MediaCacheTest, MapFileReturnsValidMapping) {
    std::string url = "https://example.com/mappable.bin";
    std::vector<uint8_t> body(1024);
    for (size_t i = 0; i < body.size(); i++) body[i] = static_cast<uint8_t>(i & 0xFF);
    setMockResponse(url, body);

    auto result = cache->get(url);
    ASSERT_TRUE(result.error.empty());

    auto mf = cache->mapFile(result.cacheKey);
    ASSERT_TRUE(mf.has_value());
    ASSERT_TRUE(mf->valid());
    EXPECT_EQ(mf->size(), body.size());
    EXPECT_EQ(std::memcmp(mf->data(), body.data(), body.size()), 0);
}

TEST_F(MediaCacheTest, MapFileReturnsNulloptForUnknownKey) {
    auto mf = cache->mapFile("nonexistent_key");
    EXPECT_FALSE(mf.has_value());
}

TEST_F(MediaCacheTest, MapFileMoveSemantics) {
    std::string url = "https://example.com/movable.bin";
    std::vector<uint8_t> body = {10, 20, 30, 40, 50};
    setMockResponse(url, body);

    auto result = cache->get(url);
    auto mf = cache->mapFile(result.cacheKey);
    ASSERT_TRUE(mf.has_value());

    MappedFile moved(std::move(*mf));
    EXPECT_TRUE(moved.valid());
    EXPECT_EQ(moved.size(), body.size());
    EXPECT_FALSE(mf->valid());
}

TEST_F(MediaCacheTest, PinUnpinBasic) {
    std::string url = "https://example.com/pinnable.bin";
    setMockResponse(url, {1, 2, 3});
    auto result = cache->get(url);
    ASSERT_TRUE(result.error.empty());

    auto before = cache->getMetadata(result.cacheKey);
    ASSERT_TRUE(before.has_value());
    EXPECT_FALSE(before->pinned);

    cache->pin(result.cacheKey);
    auto afterPin = cache->getMetadata(result.cacheKey);
    ASSERT_TRUE(afterPin.has_value());
    EXPECT_TRUE(afterPin->pinned);

    cache->unpin(result.cacheKey);
    auto afterUnpin = cache->getMetadata(result.cacheKey);
    ASSERT_TRUE(afterUnpin.has_value());
    EXPECT_FALSE(afterUnpin->pinned);
}

TEST_F(MediaCacheTest, PinSurvivesSubsequentGet) {
    std::string url = "https://example.com/pin-survives.bin";
    setMockResponse(url, {1, 2, 3});
    auto r1 = cache->get(url);
    ASSERT_TRUE(r1.error.empty());

    cache->pin(r1.cacheKey);
    auto pinned = cache->getMetadata(r1.cacheKey);
    ASSERT_TRUE(pinned.has_value());
    EXPECT_TRUE(pinned->pinned);

    auto r2 = cache->get(url);
    ASSERT_TRUE(r2.error.empty());

    auto afterGet = cache->getMetadata(r1.cacheKey);
    ASSERT_TRUE(afterGet.has_value());
    EXPECT_TRUE(afterGet->pinned) << "pin must survive a subsequent get()";
}

// ─── Facade-level SWR regression tests ───────────────────────────
//
// These tests exercise `MediaCache::get()` (the public façade), not the
// lower-level `StrategyEngine`, so they cover the post-get eviction path as
// well. The existing `test_strategy_lifecycle.cpp` tests drive
// `StrategyEngine` directly and therefore cannot catch bugs in the wrapper.
//
// Specifically, these would have caught the regression where
// `MediaCache::get()` called `eviction_->evict()` (which internally ran
// `evictExpired()`) after every GET, deleting expired entries the SWR
// 3-state model needed to serve stale on the next request.

TEST_F(MediaCacheTest, GetDoesNotReapExpiredEntriesFromUnrelatedKeys) {
    // Regression test for the Android/iOS `swrReturnsStaleAndRevalidates`
    // failure. The previous `MediaCache::get()` called
    // `eviction_->evict()` (which runs `evictExpired`) after every GET,
    // which would silently delete any *other* expired entry in the index
    // regardless of strategy. That violates the spec-compliant SWR 3-state
    // model: entries with ttl=0 (or past expiresAt) must remain so a later
    // SWR request can serve them stale + background revalidate.
    //
    // We use two unrelated keys so the timing of the FIRST get's internal
    // eviction sweep is irrelevant - the expiry has already elapsed by the
    // time the SECOND get triggers its inline eviction.
    std::string urlA = "https://example.com/swr-stale.bin";
    std::string urlB = "https://example.com/unrelated.bin";
    setMockResponse(urlA, {1, 2, 3, 4, 5, 6});
    setMockResponse(urlB, {9, 9, 9});

    GetOptions optsA;
    optsA.ttl = 1; // expires in 1 second, no revalidation tokens
    GetResult rA = cache->get(urlA, optsA);
    ASSERT_TRUE(rA.error.empty());
    EXPECT_FALSE(rA.fromCache);

    std::this_thread::sleep_for(std::chrono::milliseconds(1100));

    // Unrelated get - with the old bug, this would run evict() ->
    // evictExpired() and wipe urlA from the index.
    GetResult rB = cache->get(urlB);
    ASSERT_TRUE(rB.error.empty());

    EXPECT_TRUE(cache->has(urlA))
        << "Expired entry urlA must not be reaped by an unrelated get(). "
           "If this fails, MediaCache::get() is calling eviction_->evict() "
           "instead of eviction_->enforceSizeLimit() after each fetch - the "
           "SWR 3-state model requires expired entries to stay available "
           "for stale serving.";

    // And the stale entry must still satisfy an SWR request.
    setMockResponse(urlA, {7, 7, 7, 7, 7, 7}); // for background revalidation
    GetOptions swrOpts;
    swrOpts.strategy = CacheStrategy::StaleWhileRevalidate;
    GetResult rA2 = cache->get(urlA, swrOpts);
    ASSERT_TRUE(rA2.error.empty());
    EXPECT_TRUE(rA2.fromCache)
        << "SWR must serve the stale entry; a miss here means the entry was "
           "reaped by an earlier inline evict().";
}

// ─── ignoreServerHeaders threading (MediaCache → StrategyEngine) ─────
//
// The `StrategyEngine`-level behaviour is covered exhaustively in
// test_ttl.cpp. These tests lock in the *public-API threading contract* for
// `ignoreServerHeaders` (cache-level vs per-request). Note `Cache-Control:
// no-store` is always ignored regardless of these flags - fetching through
// MediaCache is intent to cache; use `network-only` to opt out of storage.

namespace {
void setResponseWithHeader(std::shared_ptr<MockPlatformHttp>& http,
                            const std::string& url,
                            const std::vector<uint8_t>& body,
                            const std::string& cacheControl) {
    HttpResponse resp;
    resp.statusCode = 200;
    resp.body = body;
    resp.headers["content-length"] = std::to_string(body.size());
    resp.headers["cache-control"] = cacheControl;
    http->setResponse(url, resp);
}
}

TEST(IgnoreServerHeadersThreading, CacheLevelTrue_IgnoresNoStore) {
    fs::path dir = fs::temp_directory_path() /
        ("mc_ish_cache_" +
         std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
    fs::create_directories(dir);
    auto http = std::make_shared<MockPlatformHttp>();

    MediaCacheConfig cfg;
    cfg.basePath = dir.string();
    cfg.maxSizeBytes = 10 * 1024 * 1024;
    cfg.strategy = CacheStrategy::CacheFirst;
    cfg.maxConcurrentDownloads = 2;
    cfg.ignoreServerHeaders = true;
    cfg.http = http;

    auto cache = std::make_unique<MediaCache>(cfg);
    const std::string url = "https://example.com/ish-cache-level.bin";
    setResponseWithHeader(http, url, {1, 2, 3}, "no-store");

    GetResult r1 = cache->get(url);
    GetResult r2 = cache->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache)
        << "cache-level ignoreServerHeaders=true must cause no-store to be ignored";
    EXPECT_EQ(http->getRequestCount(url), 1);

    cache.reset();
    fs::remove_all(dir);
}

TEST(IgnoreServerHeadersThreading, CacheLevelDefault_CachesNoStorePayload) {
    // `no-store` is intentionally not honoured, even with the default
    // ignoreServerHeaders=false (which still parses TTL/SWR). The response is
    // cached like any other, so the second get() is a hit and the origin is
    // hit only once. Use the `network-only` strategy to opt out of storage.
    fs::path dir = fs::temp_directory_path() /
        ("mc_ish_cache_default_" +
         std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
    fs::create_directories(dir);
    auto http = std::make_shared<MockPlatformHttp>();

    MediaCacheConfig cfg;
    cfg.basePath = dir.string();
    cfg.maxSizeBytes = 10 * 1024 * 1024;
    cfg.strategy = CacheStrategy::CacheFirst;
    cfg.maxConcurrentDownloads = 2;
    cfg.http = http;

    auto cache = std::make_unique<MediaCache>(cfg);
    const std::string url = "https://example.com/ish-respect.bin";
    setResponseWithHeader(http, url, {1, 2, 3}, "no-store");

    GetResult r1 = cache->get(url);
    GetResult r2 = cache->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache)
        << "no-store must be ignored and the payload cached";
    EXPECT_EQ(http->getRequestCount(url), 1);

    cache.reset();
    fs::remove_all(dir);
}

TEST(IgnoreServerHeadersThreading, PerRequestOverridesCacheLevelFalse) {
    fs::path dir = fs::temp_directory_path() /
        ("mc_ish_per_req_" +
         std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
    fs::create_directories(dir);
    auto http = std::make_shared<MockPlatformHttp>();

    MediaCacheConfig cfg;
    cfg.basePath = dir.string();
    cfg.maxSizeBytes = 10 * 1024 * 1024;
    cfg.strategy = CacheStrategy::CacheFirst;
    cfg.maxConcurrentDownloads = 2;
    cfg.http = http;

    auto cache = std::make_unique<MediaCache>(cfg);
    const std::string url = "https://example.com/ish-per-req.bin";
    setResponseWithHeader(http, url, {1, 2, 3}, "no-store");

    GetOptions opts;
    opts.ignoreServerHeaders = true;
    GetResult r1 = cache->get(url, opts);
    GetResult r2 = cache->get(url, opts);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache)
        << "per-request ignoreServerHeaders=true must override cache-level false";
    EXPECT_EQ(http->getRequestCount(url), 1);

    cache.reset();
    fs::remove_all(dir);
}

TEST(IgnoreServerHeadersThreading, CacheFirstOnPrefetchedData) {
    fs::path dir = fs::temp_directory_path() /
        ("mc_ish_prefetch_" +
         std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
    fs::create_directories(dir);
    auto http = std::make_shared<MockPlatformHttp>();

    MediaCacheConfig cfg;
    cfg.basePath = dir.string();
    cfg.maxSizeBytes = 10 * 1024 * 1024;
    cfg.strategy = CacheStrategy::CacheFirst;
    cfg.maxConcurrentDownloads = 2;
    cfg.ignoreServerHeaders = true;
    cfg.http = http;

    auto cache = std::make_unique<MediaCache>(cfg);
    const std::string url = "https://example.com/ish-maxage-override.bin";
    // Server advertises a valid short TTL but user asked to ignore headers -
    // entry should be kept indefinitely until invalidate/evict.
    setResponseWithHeader(http, url, {9, 9, 9}, "max-age=1");

    cache->get(url);
    std::this_thread::sleep_for(std::chrono::milliseconds(1100));
    GetResult r2 = cache->get(url);

    EXPECT_TRUE(r2.fromCache)
        << "with ignoreServerHeaders=true even a past-max-age entry must stay cached";
    EXPECT_EQ(http->getRequestCount(url), 1);

    cache.reset();
    fs::remove_all(dir);
}

TEST_F(MediaCacheTest, CacheFirstOnExpiredEntryWithoutTokensStillRefetches) {
    // Companion to the SWR test: ensures the fix does not over-correct.
    // A non-SWR request on an expired entry with no revalidation tokens
    // must still trigger a fresh fetch (via
    // StrategyEngine::checkAndEvict). Without this, the change from
    // evict()->enforceSizeLimit() could cause expired entries to be
    // served indefinitely for cache-first reads.
    std::string url = "https://example.com/cf-expired-refetch.bin";
    setMockResponse(url, {1, 2, 3});

    GetOptions ttl1;
    ttl1.ttl = 1;
    GetResult r1 = cache->get(url, ttl1);
    ASSERT_TRUE(r1.error.empty());
    EXPECT_FALSE(r1.fromCache);

    std::this_thread::sleep_for(std::chrono::milliseconds(1100));

    setMockResponse(url, {4, 5, 6, 7});
    GetResult r2 = cache->get(url);
    ASSERT_TRUE(r2.error.empty());
    EXPECT_FALSE(r2.fromCache)
        << "CacheFirst on an expired entry without etag/last-modified must "
           "re-fetch (checkAndEvict in the strategy engine handles this).";
    EXPECT_EQ(r2.sizeBytes, 4);
}

// Design §9.7 #4: lazy self-heal on access. When a "hit" whose blob was deleted
// out from under the index is accessed, the phantom entry must be pruned and the
// content refetched - never served as a broken hit or kept as a stale claim.
TEST_F(MediaCacheTest, SelfHealsPhantomWhenBlobDeletedUnderIndex) {
    std::string url = "https://example.com/phantom.mp4";
    setMockResponse(url, {1, 2, 3, 4, 5, 6, 7, 8});

    GetResult first = cache->get(url);
    ASSERT_TRUE(first.error.empty());
    ASSERT_FALSE(first.fromCache);
    ASSERT_EQ(first.sizeBytes, 8);
    ASSERT_FALSE(first.uri.empty());
    ASSERT_TRUE(fs::exists(first.uri));
    ASSERT_TRUE(cache->has(url));

    // Blob deleted underneath us (OS cache purge / manual delete) while the
    // index record + in-memory coverage still claim the bytes exist.
    fs::remove(first.uri);
    ASSERT_FALSE(fs::exists(first.uri));

    // Cache-first get must self-heal: detect the phantom, drop it, refetch.
    GetResult healed = cache->get(url);
    EXPECT_TRUE(healed.error.empty());
    EXPECT_FALSE(healed.fromCache)
        << "phantom entry must be pruned + refetched, not served as a broken hit";
    EXPECT_EQ(healed.sizeBytes, 8);
    EXPECT_EQ(mockHttp->getRequestCount(url), 2)
        << "exactly one refetch triggered by the self-heal";

    // Entry is repaired by the refetch: the next get is a real cache hit again.
    GetResult rehit = cache->get(url);
    EXPECT_TRUE(rehit.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
}

// Safety companion: self-heal must NOT delete a still-valid entry. A normal
// cache-first hit (blob intact) stays a hit and never triggers a refetch.
TEST_F(MediaCacheTest, SelfHealLeavesValidEntryIntact) {
    std::string url = "https://example.com/intact.mp4";
    setMockResponse(url, {10, 20, 30, 40});

    ASSERT_FALSE(cache->get(url).fromCache);
    for (int i = 0; i < 3; ++i) {
        GetResult r = cache->get(url);
        EXPECT_TRUE(r.fromCache) << "valid entry must keep serving from cache";
        EXPECT_EQ(r.sizeBytes, 4);
    }
    EXPECT_EQ(mockHttp->getRequestCount(url), 1)
        << "no spurious refetch: the intact blob must never be self-healed away";
}
