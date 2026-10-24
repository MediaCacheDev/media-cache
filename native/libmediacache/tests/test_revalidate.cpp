// Explicit revalidation: `MediaCache::revalidate(cacheKey)` and `mc_revalidate`.
//
// What these pin down (docs/revalidate-design.md):
//   - the entry's validators go out unless `force`, so a 304 renews the entry
//     and a 200 replaces it;
//   - any strategy goes to the network, cache-only included;
//   - the old copy survives a 304 and any failure before the body starts; a
//     failure mid-body drops the entry, as a failed `get()` refetch does (no
//     staging yet);
//   - partial, video and composite entries answer `Unsupported` and are left
//     alone;
//   - the negative cache and in-flight coalescing apply as they do to `get()`.

#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/ext_instances.h>
#include <mediacache/mediacache.h>
#include <mediacache/platform_http.h>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <limits>
#include <thread>

namespace fs = std::filesystem;
using namespace mediacache;

class RevalidateTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<MediaCache> cache;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() /
                 ("mc_revalidate_" +
                  std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::remove_all(tmpDir);
        fs::create_directories(tmpDir);
        mockHttp = std::make_shared<MockPlatformHttp>();
        createCache();
    }

    void TearDown() override {
        cache.reset();
        fs::remove_all(tmpDir);
    }

    void createCache(bool negativeCache = false) {
        cache.reset();
        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.maxSizeBytes = 128 * 1024 * 1024;
        config.strategy = CacheStrategy::CacheFirst;
        config.http = mockHttp;
        config.retryPolicy.http.enabled = false;
        config.retryPolicy.transport.enabled = false;
        config.negativeCache.enabled = negativeCache;
        cache = std::make_unique<MediaCache>(config);
    }

    void serve(const std::string& url, std::vector<uint8_t> body, const std::string& etag = {}) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.headers["content-length"] = std::to_string(body.size());
        resp.headers["cache-control"] = "max-age=3600";
        if (!etag.empty()) resp.headers["etag"] = etag;
        resp.body = std::move(body);
        mockHttp->setResponse(url, resp);
    }

    void serveStatus(const std::string& url, int status) {
        HttpResponse resp;
        resp.statusCode = status;
        mockHttp->setResponse(url, resp);
    }

    /// Cache `body` for `url` through an ordinary get.
    std::string seed(const std::string& url, std::vector<uint8_t> body, const std::string& etag = {},
                     const GetOptions& opts = {}) {
        serve(url, std::move(body), etag);
        GetResult r = cache->get(url, opts);
        EXPECT_TRUE(r.error.empty()) << r.error;
        return r.cacheKey;
    }

    std::vector<uint8_t> readAll(const std::string& cacheKey, int64_t upTo) {
        auto data = cache->readBlocking(cacheKey, 0, upTo, std::chrono::milliseconds(250));
        return data.has_value() ? *data : std::vector<uint8_t>{};
    }

    bool sentValidators(const std::string& url) {
        auto headers = mockHttp->getRequestHeaders(url);
        if (headers.empty()) return false;
        const auto& last = headers.back();
        return last.count("If-None-Match") > 0 || last.count("If-Modified-Since") > 0;
    }

    void putIndexEntry(CacheEntry entry) {
        entry.createdAt = 1;
        entry.lastAccessedAt = 1;
        cache->index().put(entry);
    }
};

// ── Conditional request ─────────────────────────────────────────────────────

TEST_F(RevalidateTest, NotModifiedKeepsTheBytesAndRenewsFreshness) {
    const std::string url = "https://cdn.test/same.bin";
    const std::string key = seed(url, {1, 2, 3}, "\"v1\"");
    auto before = cache->getMetadata(key);
    ASSERT_TRUE(before.has_value());
    std::this_thread::sleep_for(std::chrono::milliseconds(5));

    RevalidateResult r = cache->revalidate(key);

    EXPECT_EQ(r.status, RevalidateStatus::NotModified);
    EXPECT_EQ(r.sizeBytes, 3);
    EXPECT_TRUE(sentValidators(url));
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
    auto after = cache->getMetadata(key);
    ASSERT_TRUE(after.has_value());
    EXPECT_GT(after->expiresAt, before->expiresAt);
    EXPECT_EQ(readAll(key, 3), (std::vector<uint8_t>{1, 2, 3}));
}

TEST_F(RevalidateTest, ChangedBodyReplacesTheEntry) {
    const std::string url = "https://cdn.test/changed.bin";
    const std::string key = seed(url, {1, 2, 3}, "\"v1\"");
    serve(url, {9, 8, 7, 6, 5}, "\"v2\"");

    RevalidateResult r = cache->revalidate(key);

    EXPECT_EQ(r.status, RevalidateStatus::Updated);
    EXPECT_EQ(r.sizeBytes, 5);
    EXPECT_FALSE(r.uri.empty());
    auto entry = cache->getMetadata(key);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->etag, "\"v2\"");
    EXPECT_EQ(readAll(key, 5), (std::vector<uint8_t>{9, 8, 7, 6, 5}));
}

TEST_F(RevalidateTest, EntryWithoutValidatorsIsDownloadedAgain) {
    const std::string url = "https://cdn.test/no-validators.bin";
    const std::string key = seed(url, {1, 2, 3});
    serve(url, {4, 5, 6, 7});

    RevalidateResult r = cache->revalidate(key);

    EXPECT_EQ(r.status, RevalidateStatus::Updated);
    EXPECT_FALSE(sentValidators(url));
    EXPECT_EQ(readAll(key, 4), (std::vector<uint8_t>{4, 5, 6, 7}));
}

TEST_F(RevalidateTest, ForceSkipsTheConditionalRequest) {
    const std::string url = "https://cdn.test/force.bin";
    const std::string key = seed(url, {1, 2, 3}, "\"v1\"");

    RevalidateOptions opts;
    opts.force = true;
    RevalidateResult r = cache->revalidate(key, opts);

    // The mock would have answered 304 to a matching If-None-Match.
    EXPECT_EQ(r.status, RevalidateStatus::Updated);
    EXPECT_FALSE(sentValidators(url));
}

// ── Strategy does not matter ────────────────────────────────────────────────

TEST_F(RevalidateTest, CacheOnlyEntryStillGoesToTheNetwork) {
    const std::string url = "https://cdn.test/cache-only.bin";
    const std::vector<uint8_t> local = {1, 1, 1};
    GetOptions putOpts;
    putOpts.strategy = CacheStrategy::CacheOnly;
    const std::string key = cache->put(url, local.data(), local.size(), putOpts);
    ASSERT_FALSE(key.empty());
    serve(url, {2, 2, 2, 2});

    RevalidateResult r = cache->revalidate(key);

    EXPECT_EQ(r.status, RevalidateStatus::Updated);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
    EXPECT_EQ(readAll(key, 4), (std::vector<uint8_t>{2, 2, 2, 2}));
    auto entry = cache->getMetadata(key);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->strategy, CacheStrategy::CacheOnly);
}

TEST_F(RevalidateTest, TagsAndPinSurviveAnUpdate) {
    const std::string url = "https://cdn.test/tagged.bin";
    GetOptions opts;
    opts.tags = {"feed"};
    opts.pinned = true;
    const std::string key = seed(url, {1, 2, 3}, "\"v1\"", opts);
    serve(url, {4, 5}, "\"v2\"");

    ASSERT_EQ(cache->revalidate(key).status, RevalidateStatus::Updated);

    auto entry = cache->getMetadata(key);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->tags, std::vector<std::string>{"feed"});
    EXPECT_TRUE(entry->pinned);
}

// ── Failures ────────────────────────────────────────────────────────────────

TEST_F(RevalidateTest, MissingEntryFails) {
    RevalidateResult r = cache->revalidate("https://cdn.test/never-cached.bin");

    EXPECT_EQ(r.status, RevalidateStatus::Failed);
    EXPECT_EQ(r.errorCode, "ENTRY_NOT_FOUND");
    EXPECT_EQ(mockHttp->getRequestCount("https://cdn.test/never-cached.bin"), 0);
}

TEST_F(RevalidateTest, UrlLessPutFailsWithNoSourceUrl) {
    const std::vector<uint8_t> local = {1, 2};
    GetOptions opts;
    opts.cacheKey = "local-only";
    ASSERT_EQ(cache->put("", local.data(), local.size(), opts), "local-only");

    RevalidateResult r = cache->revalidate("local-only");

    EXPECT_EQ(r.status, RevalidateStatus::Failed);
    EXPECT_EQ(r.errorCode, "NO_SOURCE_URL");
    EXPECT_TRUE(cache->has("local-only"));
}

TEST_F(RevalidateTest, FailureBeforeTheBodyKeepsTheOldCopy) {
    const std::string url = "https://cdn.test/origin-down.bin";
    const std::string key = seed(url, {1, 2, 3}, "\"v1\"");
    serveStatus(url, 500);

    RevalidateResult r = cache->revalidate(key);

    EXPECT_EQ(r.status, RevalidateStatus::Failed);
    EXPECT_FALSE(r.error.empty());
    EXPECT_TRUE(cache->has(key));
    EXPECT_EQ(readAll(key, 3), (std::vector<uint8_t>{1, 2, 3}));
}

TEST_F(RevalidateTest, FailureMidBodyDropsTheEntry) {
    // No staging (design doc §6): the new body overwrites the old one in
    // place, so a body that breaks off leaves nothing worth keeping.
    const std::string url = "https://cdn.test/mid-body.bin";
    const std::string key = seed(url, std::vector<uint8_t>(100, 0x11), "\"v1\"");
    serve(url, std::vector<uint8_t>(100, 0x22), "\"v2\"");
    mockHttp->setStreamFailure(url, 40, "Connection reset by peer");

    RevalidateResult r = cache->revalidate(key);

    EXPECT_EQ(r.status, RevalidateStatus::Failed);
    EXPECT_FALSE(cache->has(key));
}

TEST_F(RevalidateTest, NegativeCacheSuppressesARepeatedFailure) {
    createCache(/*negativeCache=*/true);
    const std::string url = "https://cdn.test/gone.bin";
    const std::string key = seed(url, {1, 2, 3}, "\"v1\"");
    serveStatus(url, 404);

    RevalidateResult first = cache->revalidate(key);
    RevalidateResult second = cache->revalidate(key);

    EXPECT_EQ(first.status, RevalidateStatus::Failed);
    EXPECT_TRUE(first.errorCode.empty());
    EXPECT_EQ(second.status, RevalidateStatus::Failed);
    EXPECT_EQ(second.errorCode, "REQUEST_SUPPRESSED");
    EXPECT_EQ(mockHttp->getRequestCount(url), 2) << "the seed and the first revalidate only";
    EXPECT_TRUE(cache->has(key));
}

// ── Unsupported shapes ──────────────────────────────────────────────────────

TEST_F(RevalidateTest, PartialVideoAndCompositeEntriesAreUnsupported) {
    const std::string url = "https://cdn.test/shape";

    CacheEntry partial;
    partial.cacheKey = "partial";
    partial.url = url;
    partial.totalSize = 100;
    partial.cachedBytes = 40;
    putIndexEntry(partial);

    CacheEntry video;
    video.cacheKey = "video";
    video.url = url;
    video.chunkType = "progressive";
    video.complete = true;
    putIndexEntry(video);

    CacheEntry composite;
    composite.cacheKey = "composite";
    composite.url = url;
    composite.chunkType = "hls";
    putIndexEntry(composite);

    CacheEntry member;
    member.cacheKey = "member";
    member.url = url;
    member.parentCacheKey = "composite";
    member.chunkIndex = 0;
    member.complete = true;
    putIndexEntry(member);

    const std::vector<std::pair<std::string, std::string>> cases = {
        {"partial", "partial"}, {"video", "video"}, {"composite", "composite"}, {"member", "member"}};
    for (const auto& [key, reason] : cases) {
        RevalidateResult r = cache->revalidate(key);
        EXPECT_EQ(r.status, RevalidateStatus::Unsupported) << key;
        EXPECT_EQ(r.reason, reason) << key;
    }
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);
}

// ── Events and concurrency ──────────────────────────────────────────────────

TEST_F(RevalidateTest, EmitsEntryRevalidatedOnSuccessOnly) {
    const std::string url = "https://cdn.test/events.bin";
    const std::string key = seed(url, {1, 2, 3}, "\"v1\"");
    std::atomic<int> revalidated{0};
    auto off = cache->eventEmitter().onForCacheKey(EventType::EntryRevalidated, key,
                                                   [&](const CacheEvent&) { ++revalidated; });

    cache->revalidate(key);               // 304
    serve(url, {4, 5}, "\"v2\"");
    cache->revalidate(key);               // 200
    serveStatus(url, 500);
    cache->revalidate(key);               // failure

    EXPECT_EQ(revalidated.load(), 2);
    off();
}

TEST_F(RevalidateTest, ConcurrentRevalidationsShareOneRequest) {
    const std::string url = "https://cdn.test/coalesced.bin";
    const std::string key = seed(url, {1, 2, 3});
    serve(url, {4, 5, 6});
    mockHttp->setRequestDelay(url, 150);

    RevalidateResult a, b;
    std::thread ta([&] { a = cache->revalidate(key); });
    std::thread tb([&] { b = cache->revalidate(key); });
    ta.join();
    tb.join();

    EXPECT_EQ(a.status, RevalidateStatus::Updated);
    EXPECT_EQ(b.status, RevalidateStatus::Updated);
    EXPECT_EQ(mockHttp->getRequestCount(url), 2) << "the seed plus one shared revalidation";
}

// ── C API ───────────────────────────────────────────────────────────────────

class RevalidateCapiTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::shared_ptr<MockPlatformHttp> mockHttp_ = std::make_shared<MockPlatformHttp>();
    mc_cache_t cache_ = nullptr;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_revalidate_capi";
        fs::remove_all(testDir_);
        fs::create_directories(testDir_);
        mc_config_t cfg;
        mc_config_init(&cfg);
        const std::string base = testDir_.string();
        cfg.base_path = base.c_str();
        cfg.http = ext::wrapHttp(mockHttp_);
        cache_ = mc_create(&cfg);
        mc_http_transport_release(cfg.http);
        ASSERT_NE(cache_, nullptr);
    }

    void TearDown() override {
        if (cache_) mc_destroy(cache_);
        fs::remove_all(testDir_);
    }

    void serve(const std::string& url, std::vector<uint8_t> body, const std::string& etag) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.headers["Content-Length"] = std::to_string(body.size());
        resp.headers["etag"] = etag;
        resp.body = std::move(body);
        mockHttp_->setResponse(url, resp);
    }

    std::string seed(const char* url) {
        serve(url, {1, 2, 3}, "\"v1\"");
        mc_get_result_t r = mc_get(cache_, url, nullptr);
        EXPECT_EQ(r.error, nullptr);
        return r.cache_key;
    }
};

TEST_F(RevalidateCapiTest, ReportsEachStatus) {
    const char* url = "https://example.com/r.bin";
    const std::string key = seed(url);
    mc_revalidate_result_t out;

    ASSERT_EQ(mc_revalidate(cache_, key.c_str(), 0, &out), 0);
    EXPECT_EQ(out.status, MC_REVALIDATE_NOT_MODIFIED);
    EXPECT_EQ(out.size_bytes, 3);
    EXPECT_EQ(out.error, nullptr);
    EXPECT_EQ(out.reason, nullptr);

    ASSERT_EQ(mc_revalidate(cache_, key.c_str(), 1, &out), 0);
    EXPECT_EQ(out.status, MC_REVALIDATE_UPDATED);

    ASSERT_EQ(mc_revalidate(cache_, "nope", 0, &out), 0);
    EXPECT_EQ(out.status, MC_REVALIDATE_FAILED);
    ASSERT_NE(out.error_code, nullptr);
    EXPECT_STREQ(out.error_code, "ENTRY_NOT_FOUND");
    EXPECT_NE(out.error, nullptr);
}

TEST_F(RevalidateCapiTest, RejectsNullArguments) {
    mc_revalidate_result_t out;
    EXPECT_EQ(mc_revalidate(nullptr, "k", 0, &out), -1);
    EXPECT_EQ(mc_revalidate(cache_, nullptr, 0, &out), -1);
    EXPECT_EQ(mc_revalidate(cache_, "k", 0, nullptr), -1);
}

TEST_F(RevalidateCapiTest, SoftInvalidateKeepsTheBytes) {
    const char* url = "https://example.com/soft.bin";
    const std::string key = seed(url);

    mc_invalidate_mode(cache_, key.c_str(), MC_INVALIDATE_SOFT);
    EXPECT_EQ(mc_has(cache_, key.c_str()), 1);

    mc_invalidate_mode(cache_, key.c_str(), MC_INVALIDATE_HARD);
    EXPECT_EQ(mc_has(cache_, key.c_str()), 0);
}

TEST_F(RevalidateCapiTest, SoftInvalidateManyAndByTag) {
    const char* url = "https://example.com/many.bin";
    const std::string key = seed(url);
    const char* keys[] = {key.c_str(), nullptr};

    EXPECT_EQ(mc_invalidate_many_mode(cache_, keys, 2, MC_INVALIDATE_SOFT), 1);
    EXPECT_EQ(mc_has(cache_, key.c_str()), 1);
    EXPECT_EQ(mc_invalidate_by_tag_mode(cache_, "no-such-tag", MC_INVALIDATE_SOFT), 0);
    EXPECT_EQ(mc_invalidate_by_tag_mode(cache_, nullptr, MC_INVALIDATE_SOFT), -1);
}
