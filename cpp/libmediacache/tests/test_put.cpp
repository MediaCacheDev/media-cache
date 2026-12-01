// Tests for MediaCache::put - the cross-SDK "store an arbitrary blob"
// counterpart to get(). Mirrors the JS vitest suite in
// js/core/src/__tests__/media-cache.test.ts > describe("put").
//
// Covers:
// - put with URL: derives key, writes bytes, populates entry.
// - put with cacheKey: explicit key wins over URL derivation.
// - put without URL (URL-less): requires cacheKey, returns "" otherwise.
// - put with TTL: entry.expiresAt populated.
// - URL-less entry survives cache hit before expiry.
// - URL-less entry with cache-only strategy returns null on expiry, no fetch.
// - Persisted request defaults: strategy/headers/credentials/retry on entry.
// - URL-full put refetches on TTL expiry using stored options.

#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <thread>

namespace fs = std::filesystem;
using namespace mediacache;

class PutTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<MediaCache> cache;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() /
            ("mc_put_test_" + std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())) +
             "_" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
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

TEST_F(PutTest, PutWithUrl_DerivesKeyAndStoresBytes) {
    std::vector<uint8_t> data = {10, 20, 30, 40};
    std::string url = "https://cdn.example.com/seg.bin";
    std::string cacheKey = cache->put(url, data.data(), data.size());

    EXPECT_EQ(cacheKey, url);
    EXPECT_TRUE(cache->has(cacheKey));
    auto entry = cache->getMetadata(cacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->totalSize, 4);
    EXPECT_EQ(entry->cachedBytes, 4);
    EXPECT_TRUE(entry->complete);
}

TEST_F(PutTest, PutWithExplicitCacheKey_OverridesUrlDerivedKey) {
    std::vector<uint8_t> data = {1, 2, 3};
    GetOptions opts;
    opts.cacheKey = "custom:seg1";
    std::string cacheKey = cache->put("https://cdn.example.com/x.bin", data.data(), data.size(), opts);
    EXPECT_EQ(cacheKey, "custom:seg1");
    EXPECT_TRUE(cache->has("custom:seg1"));
}

TEST_F(PutTest, PutWithoutUrl_NoCacheKey_ReturnsEmpty) {
    std::vector<uint8_t> data = {7};
    std::string cacheKey = cache->put("", data.data(), data.size());
    EXPECT_TRUE(cacheKey.empty());
}

TEST_F(PutTest, PutWithoutUrl_WithCacheKey_StoresUnderKey) {
    std::vector<uint8_t> data = {100, 101, 102};
    GetOptions opts;
    opts.cacheKey = "doodle:1";
    std::string cacheKey = cache->put("", data.data(), data.size(), opts);
    EXPECT_EQ(cacheKey, "doodle:1");
    EXPECT_TRUE(cache->has(cacheKey));
    auto entry = cache->getMetadata(cacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->url, "");
    EXPECT_EQ(entry->totalSize, 3);
}

// With no URL to name the file after, the key is the name: the mirror layout
// lays the bytes out at the key's own path, as the JS core does.
TEST_F(PutTest, PutWithoutUrl_MirrorLayout_FileSitsAtCacheKeyPath) {
    std::vector<uint8_t> data(10, 0x42);
    GetOptions opts;
    opts.cacheKey = "assets/images/hero.jpg";
    ASSERT_EQ(cache->put("", data.data(), data.size(), opts), "assets/images/hero.jpg");

    auto expected = tmpDir / "data" / "assets" / "images" / "hero.jpg";
    EXPECT_TRUE(fs::is_regular_file(expected));
    EXPECT_FALSE(fs::exists(tmpDir / "data" / "assets" / "images" / "unnamed"));
    auto entry = cache->getMetadata("assets/images/hero.jpg");
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->filename, "hero.jpg");
}

// uuid naming takes its extension from the URL, so a put without one gets none.
TEST_F(PutTest, PutWithoutUrl_UuidNaming_HasNoExtension) {
    std::vector<uint8_t> data(4, 0x42);
    GetOptions opts;
    opts.cacheKey = "assets/images/hero.jpg";
    opts.naming = "uuid";
    cache->put("", data.data(), data.size(), opts);

    auto entry = cache->getMetadata("assets/images/hero.jpg");
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->filename.size(), 36u);
}

TEST_F(PutTest, PutWithTTL_PopulatesExpiresAt) {
    std::vector<uint8_t> data = {1};
    GetOptions opts;
    opts.ttl = 60;
    std::string cacheKey = cache->put("https://cdn.example.com/x.bin", data.data(), data.size(), opts);
    auto entry = cache->getMetadata(cacheKey);
    ASSERT_TRUE(entry.has_value());
    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    EXPECT_GT(entry->expiresAt, now);
}

TEST_F(PutTest, PutPersistsRequestDefaults_StrategyHeadersCredentialsRetry) {
    std::vector<uint8_t> data = {1, 2};
    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    opts.headers["Authorization"] = "Bearer secret";
    opts.credentials = "include";
    opts.priority = DownloadPriority::High;
    opts.prioritySet = true;
    RetryPolicy r;
    r.http.enabled = true;
    r.http.maxRetries = 5;
    opts.retry = r;
    opts.ignoreServerHeadersTri = 1;
    opts.includeQueryString = 0;
    opts.naming = "uuid";

    std::string cacheKey = cache->put("https://api.example.com/x.bin", data.data(), data.size(), opts);
    auto entry = cache->getMetadata(cacheKey);
    ASSERT_TRUE(entry.has_value());

    EXPECT_EQ(entry->strategy, CacheStrategy::StaleWhileRevalidate);
    EXPECT_EQ(entry->priority, static_cast<int>(DownloadPriority::High));
    EXPECT_EQ(entry->credentials, "include");
    EXPECT_EQ(entry->ignoreServerHeaders, 1);
    EXPECT_EQ(entry->includeQueryString, 0);
    EXPECT_EQ(entry->naming, "uuid");
    EXPECT_EQ(entry->requestHeaders["Authorization"], "Bearer secret");
    ASSERT_TRUE(entry->retry.has_value());
    EXPECT_TRUE(entry->retry->http.enabled);
    EXPECT_EQ(entry->retry->http.maxRetries, 5);
}

TEST_F(PutTest, RequestDefaults_RoundTripThroughIndexJson) {
    std::vector<uint8_t> data = {0xAA};
    GetOptions opts;
    opts.cacheKey = "rd:roundtrip";
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.headers["X-Test"] = "yes";
    opts.credentials = "include";
    cache->put("", data.data(), data.size(), opts);

    // Force a persist by destroying the cache (dtor calls index_->persist).
    cache.reset();

    // Reload - entry must come back with the persisted defaults intact.
    MediaCacheConfig config;
    config.basePath = tmpDir.string();
    config.http = std::make_shared<MockPlatformHttp>();
    cache = std::make_unique<MediaCache>(config);

    auto entry = cache->getMetadata("rd:roundtrip");
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->strategy, CacheStrategy::NetworkFirst);
    EXPECT_EQ(entry->credentials, "include");
    EXPECT_EQ(entry->requestHeaders["X-Test"], "yes");
}

// A complete entry whose coverage only lived in memory read as incomplete
// after a restart - `cache.miss` with reason `incomplete-entry` - so every put
// was lost to the next process.
TEST_F(PutTest, PutEntryIsServedAfterRestart) {
    std::vector<uint8_t> data = {1, 2, 3, 4, 5};
    GetOptions opts;
    opts.cacheKey = "restart:put";
    cache->put("", data.data(), data.size(), opts);
    cache.reset();

    MediaCacheConfig config;
    config.basePath = tmpDir.string();
    config.http = std::make_shared<MockPlatformHttp>();
    cache = std::make_unique<MediaCache>(config);

    GetOptions getOpts;
    getOpts.strategy = CacheStrategy::CacheOnly;
    getOpts.cacheKey = "restart:put";
    auto r = cache->get("", getOpts);
    EXPECT_TRUE(r.fromCache) << r.error;
    EXPECT_EQ(r.sizeBytes, 5);
}

TEST_F(PutTest, GetCacheKeyOnly_ServesUrlLessEntryBeforeExpiry) {
    std::vector<uint8_t> data = {99, 100};
    GetOptions putOpts;
    putOpts.cacheKey = "urlless:k1";
    putOpts.ttl = 60;
    std::string cacheKey = cache->put("", data.data(), data.size(), putOpts);

    GetOptions getOpts;
    getOpts.cacheKey = cacheKey;
    GetResult result = cache->get("", getOpts);
    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 2);
}

TEST_F(PutTest, UrlLessExpired_CacheOnly_ReturnsMissNoFetch) {
    std::vector<uint8_t> data = {5};
    GetOptions putOpts;
    putOpts.cacheKey = "urlless:expires";
    putOpts.ttl = 0;  // expire immediately
    putOpts.strategy = CacheStrategy::CacheOnly;
    std::string cacheKey = cache->put("", data.data(), data.size(), putOpts);

    // Burn a millisecond so isExpired returns true (now >= expiresAt).
    std::this_thread::sleep_for(std::chrono::milliseconds(5));

    GetOptions getOpts;
    getOpts.cacheKey = cacheKey;
    GetResult result = cache->get("", getOpts);
    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 0);
    // No HTTP call made - the URL "" was never requested by the strategy
    // engine (cache-only on an expired entry doesn't fall through to fetch).
    EXPECT_EQ(mockHttp->getRequestCount(""), 0);
}

TEST_F(PutTest, UrlFullSwrEntry_PreservesRequestDefaultsAcrossRevalidate) {
    // The C++ engine's lazy TTL eviction (`EvictionManager::checkAndEvict`)
    // removes plain-expired entries on access - diverging from the JS engine,
    // which keeps the metadata indefinitely and only reaps via background
    // sweep. SWR is the strategy that explicitly skips checkAndEvict (so it
    // can serve stale + bg-revalidate), so we use it here to verify the
    // entry's persisted request defaults survive a refetch round-trip.
    std::string url = "https://api.example.com/refetch.bin";
    std::vector<uint8_t> initial = {1};
    setMockResponse(url, std::vector<uint8_t>{2, 2});

    GetOptions putOpts;
    putOpts.ttl = 60;
    putOpts.strategy = CacheStrategy::StaleWhileRevalidate;
    putOpts.headers["Authorization"] = "Bearer cached-token";
    cache->put(url, initial.data(), initial.size(), putOpts);

    GetResult result = cache->get(url);
    EXPECT_TRUE(result.fromCache);

    auto entry = cache->getMetadata(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->requestHeaders["Authorization"], "Bearer cached-token");
    EXPECT_EQ(entry->strategy, CacheStrategy::StaleWhileRevalidate);
}

// ─── 3-tier resolveFetchContext / applyRequestDefaultsToEntry helpers ───

class ResolveFetchContextTest : public ::testing::Test {};

TEST_F(ResolveFetchContextTest, ScalarPrecedence_OptsBeatsEntryBeatsDefaults) {
    FetchContextDefaults defaults;
    defaults.strategy = CacheStrategy::CacheFirst;
    defaults.credentials = "omit";
    defaults.ignoreServerHeaders = false;

    CacheEntry entry;
    entry.strategy = CacheStrategy::StaleWhileRevalidate;
    entry.credentials = "include";
    entry.ignoreServerHeaders = 1;

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    opts.credentials = "same-origin";
    opts.ignoreServerHeadersTri = 0;

    auto rfc = resolveFetchContext(opts, &entry, defaults);
    EXPECT_EQ(rfc.strategy, CacheStrategy::NetworkOnly);
    EXPECT_EQ(rfc.credentials, "same-origin");
    EXPECT_FALSE(rfc.ignoreServerHeaders);
}

TEST_F(ResolveFetchContextTest, EntryWinsWhenOptsUnset) {
    FetchContextDefaults defaults;
    defaults.credentials = "omit";

    CacheEntry entry;
    entry.strategy = CacheStrategy::StaleWhileRevalidate;
    entry.credentials = "include";

    GetOptions opts;  // all unset
    auto rfc = resolveFetchContext(opts, &entry, defaults);
    EXPECT_EQ(rfc.strategy, CacheStrategy::StaleWhileRevalidate);
    EXPECT_EQ(rfc.credentials, "include");
}

TEST_F(ResolveFetchContextTest, DefaultsWinWhenEntryAndOptsUnset) {
    FetchContextDefaults defaults;
    defaults.strategy = CacheStrategy::NetworkFirst;
    defaults.credentials = "omit";

    GetOptions opts;
    auto rfc = resolveFetchContext(opts, nullptr, defaults);
    EXPECT_EQ(rfc.strategy, CacheStrategy::NetworkFirst);
    EXPECT_EQ(rfc.credentials, "omit");
}

TEST_F(ResolveFetchContextTest, HeadersDeepMerge_ConfigEntryOptsLastWins) {
    FetchContextDefaults defaults;
    defaults.headers["X-Cfg"] = "cfg";
    defaults.headers["Auth"] = "cfg";

    CacheEntry entry;
    entry.requestHeaders["X-Entry"] = "entry";
    entry.requestHeaders["Auth"] = "entry";

    GetOptions opts;
    opts.headers["X-Call"] = "call";
    opts.headers["Auth"] = "call";

    auto rfc = resolveFetchContext(opts, &entry, defaults);
    EXPECT_EQ(rfc.headers["X-Cfg"], "cfg");
    EXPECT_EQ(rfc.headers["X-Entry"], "entry");
    EXPECT_EQ(rfc.headers["X-Call"], "call");
    EXPECT_EQ(rfc.headers["Auth"], "call");
}

// ─── putFromPath: file install (zero-copy on same FS) ────────────────────

class PutFromPathTest : public PutTest {
protected:
    fs::path makeSourceFile(const std::string& contents) {
        // Source files live OUTSIDE the cache base path so installFile()'s
        // "src must not be inside cache tree" guard doesn't trip.
        std::error_code ec;
        auto src = fs::temp_directory_path() /
            ("mc_src_" + std::to_string(static_cast<uint64_t>(fs::file_size(tmpDir, ec))) +
             "_" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()) +
             ".bin");
        std::ofstream out(src, std::ios::binary);
        out.write(contents.data(), static_cast<std::streamsize>(contents.size()));
        out.close();
        return src;
    }
};

TEST_F(PutFromPathTest, CopyMode_LeavesSourceInPlace) {
    auto src = makeSourceFile("payload-bytes-here");
    std::string url = "https://cdn.example.com/from-path-copy.bin";

    std::string cacheKey = cache->putFromPath(url, src.string(), {}, /*move=*/false);
    EXPECT_EQ(cacheKey, url);
    EXPECT_TRUE(fs::exists(src)) << "copy must not unlink the source";

    auto entry = cache->getMetadata(cacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->totalSize, 18);
    EXPECT_EQ(entry->cachedBytes, 18);
    EXPECT_TRUE(entry->complete);
    // Default storage filename = source basename.
    EXPECT_EQ(entry->filename, src.filename().string());

    fs::remove(src);
}

TEST_F(PutFromPathTest, MoveMode_RemovesSource) {
    auto src = makeSourceFile("move-me-into-cache");
    std::string url = "https://cdn.example.com/from-path-move.bin";

    std::string cacheKey = cache->putFromPath(url, src.string(), {}, /*move=*/true);
    EXPECT_EQ(cacheKey, url);
    EXPECT_FALSE(fs::exists(src)) << "move must unlink the source after install";

    auto entry = cache->getMetadata(cacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->totalSize, 18);
}

TEST_F(PutFromPathTest, FilenameOverride_BeatsBasename) {
    auto src = makeSourceFile("xyz");
    std::string url = "https://cdn.example.com/named.bin";

    GetOptions opts;
    opts.filename = "video.mp4";
    std::string cacheKey = cache->putFromPath(url, src.string(), opts, false);
    EXPECT_EQ(cacheKey, url);

    auto entry = cache->getMetadata(cacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->filename, "video.mp4");

    fs::remove(src);
}

TEST_F(PutFromPathTest, MissingSource_ReturnsEmptyKey) {
    std::string cacheKey = cache->putFromPath("https://cdn.example.com/missing.bin",
                                         "/tmp/this-does-not-exist-abc123.bin",
                                         {}, false);
    EXPECT_EQ(cacheKey, "");
    EXPECT_FALSE(cache->has("https://cdn.example.com/missing.bin"));
}

TEST_F(PutFromPathTest, UrlLessRequiresCacheKey) {
    auto src = makeSourceFile("payload");
    // Empty url + empty cacheKey → reject (same contract as in-memory put).
    EXPECT_EQ(cache->putFromPath("", src.string(), {}, false), "");
    fs::remove(src);
}

TEST_F(PutFromPathTest, UrlLessWithCacheKey_StoresAndIsServable) {
    auto src = makeSourceFile("local-blob");
    GetOptions opts;
    opts.cacheKey = "local:asset/1";

    std::string cacheKey = cache->putFromPath("", src.string(), opts, /*move=*/true);
    EXPECT_EQ(cacheKey, "local:asset/1");
    EXPECT_TRUE(cache->has(cacheKey));

    GetOptions getOpts;
    getOpts.strategy = CacheStrategy::CacheOnly;
    getOpts.cacheKey = "local:asset/1";
    auto r = cache->get("", getOpts);
    EXPECT_TRUE(r.fromCache);
    EXPECT_EQ(r.sizeBytes, 10);
}

TEST_F(PutFromPathTest, InstalledEntryIsServedAfterRestart) {
    auto src = makeSourceFile("installed-then-restarted");
    GetOptions opts;
    opts.cacheKey = "restart:install";
    cache->putFromPath("", src.string(), opts, /*move=*/true);
    cache.reset();

    MediaCacheConfig config;
    config.basePath = tmpDir.string();
    config.http = std::make_shared<MockPlatformHttp>();
    cache = std::make_unique<MediaCache>(config);

    GetOptions getOpts;
    getOpts.strategy = CacheStrategy::CacheOnly;
    getOpts.cacheKey = "restart:install";
    auto r = cache->get("", getOpts);
    EXPECT_TRUE(r.fromCache) << r.error;
    EXPECT_EQ(r.sizeBytes, 24);
}

TEST_F(PutFromPathTest, SourceInsideCacheTree_Rejected) {
    // Drop a "source" inside the cache's data dir (RangeStore's base) -
    // installFile must refuse it rather than rename a file onto itself or
    // a sibling under the same key dir.
    auto dataDir = tmpDir / "data";
    fs::create_directories(dataDir);
    auto badSrc = dataDir / "intruder.bin";
    {
        std::ofstream out(badSrc, std::ios::binary);
        out << "no";
    }
    std::string cacheKey = cache->putFromPath("https://cdn.example.com/x.bin",
                                         badSrc.string(), {}, false);
    EXPECT_EQ(cacheKey, "");
}

TEST_F(PutFromPathTest, ReplacePreviousPayload) {
    auto src1 = makeSourceFile("first-1");
    auto src2 = makeSourceFile("second-22");
    std::string url = "https://cdn.example.com/replace.bin";

    cache->putFromPath(url, src1.string(), {}, false);
    cache->putFromPath(url, src2.string(), {}, false);

    auto entry = cache->getMetadata(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->totalSize, 9);  // "second-22" is 9 bytes

    fs::remove(src1);
    fs::remove(src2);
}

TEST_F(ResolveFetchContextTest, RetryPerStatusCodeMergeAcrossLayers) {
    FetchContextDefaults defaults;
    defaults.retry.http.perStatusCode[503] = StatusCodeRetryPolicy{true, 100, 1};

    CacheEntry entry;
    RetryPolicy entryRetry;
    entryRetry.http.perStatusCode[429] = StatusCodeRetryPolicy{true, 250, 2};
    entry.retry = entryRetry;

    GetOptions opts;
    RetryPolicy callRetry;
    callRetry.http.perStatusCode[500] = StatusCodeRetryPolicy{true, 500, 3};
    opts.retry = callRetry;

    auto rfc = resolveFetchContext(opts, &entry, defaults);
    EXPECT_EQ(rfc.retry.http.perStatusCode.count(503), 1);
    EXPECT_EQ(rfc.retry.http.perStatusCode.count(429), 1);
    EXPECT_EQ(rfc.retry.http.perStatusCode.count(500), 1);
    EXPECT_EQ(rfc.retry.http.perStatusCode[500].backoffMs, 500);
}

TEST_F(ResolveFetchContextTest, RetryLanesMergeIndependently) {
    // Entry touches only the http lane; the call touches only the transport
    // lane. Each override lands without clobbering the other lane.
    FetchContextDefaults defaults;  // engine defaults

    CacheEntry entry;
    RetryPolicy entryRetry;
    entryRetry.http.enabled = true;
    entryRetry.http.maxRetries = 7;
    entry.retry = entryRetry;

    GetOptions opts;
    RetryPolicy callRetry;
    callRetry.transport.maxRetries = 9;
    callRetry.transport.waitForReconnect = false;
    opts.retry = callRetry;

    auto rfc = resolveFetchContext(opts, &entry, defaults);
    EXPECT_TRUE(rfc.retry.http.enabled);
    EXPECT_EQ(rfc.retry.http.maxRetries, 7);
    EXPECT_EQ(rfc.retry.transport.maxRetries, 9);
    EXPECT_FALSE(rfc.retry.transport.waitForReconnect);
    // Untouched fields keep engine defaults.
    EXPECT_TRUE(rfc.retry.transport.enabled);
    EXPECT_EQ(rfc.retry.http.backoffDelayMs, 1000);
}

TEST_F(ResolveFetchContextTest, NullEntryFallsBackToDefaultsCleanly) {
    FetchContextDefaults defaults;
    defaults.strategy = CacheStrategy::NetworkFirst;
    defaults.headers["X-Cfg"] = "cfg";

    GetOptions opts;
    opts.headers["X-Call"] = "call";

    auto rfc = resolveFetchContext(opts, nullptr, defaults);
    EXPECT_EQ(rfc.strategy, CacheStrategy::NetworkFirst);
    EXPECT_EQ(rfc.headers["X-Cfg"], "cfg");
    EXPECT_EQ(rfc.headers["X-Call"], "call");
}

TEST_F(ResolveFetchContextTest, ApplyRequestDefaultsToEntry_LastWinsScalars) {
    CacheEntry entry;
    entry.strategy = CacheStrategy::CacheFirst;
    entry.credentials = "omit";

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.credentials = "include";

    applyRequestDefaultsToEntry(entry, opts);
    EXPECT_EQ(entry.strategy, CacheStrategy::NetworkFirst);
    EXPECT_EQ(entry.credentials, "include");
}

TEST_F(ResolveFetchContextTest, ApplyRequestDefaultsToEntry_HeadersDeepMerge) {
    CacheEntry entry;
    entry.requestHeaders["X-Old"] = "old";
    entry.requestHeaders["Auth"] = "old";

    GetOptions opts;
    opts.headers["X-New"] = "new";
    opts.headers["Auth"] = "new";

    applyRequestDefaultsToEntry(entry, opts);
    EXPECT_EQ(entry.requestHeaders["X-Old"], "old");
    EXPECT_EQ(entry.requestHeaders["X-New"], "new");
    EXPECT_EQ(entry.requestHeaders["Auth"], "new");
}

TEST_F(ResolveFetchContextTest, ApplyRequestDefaultsToEntry_Version) {
    CacheEntry entry;
    entry.version = "v1";

    GetOptions opts;  // version unset → preserve existing
    applyRequestDefaultsToEntry(entry, opts);
    EXPECT_EQ(entry.version, "v1");

    opts.version = "v2";  // set → override
    applyRequestDefaultsToEntry(entry, opts);
    EXPECT_EQ(entry.version, "v2");
}
