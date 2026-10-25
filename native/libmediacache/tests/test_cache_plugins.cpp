#include <gtest/gtest.h>
#include <stdexcept>
#include <cstdint>
#include <mediacache/cache_plugin.h>
#include <mediacache/extension.h>
#include <mediacache/log_events.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <filesystem>
#include <fstream>
#include <thread>
#include <chrono>
#include <atomic>
#include <optional>

namespace fs = std::filesystem;
using namespace mediacache;

// ─── Test plugin that records every hook it receives ──────────────────

class RecordingPlugin : public CachePlugin {
public:
    std::string name() const override { return "recording"; }

    void requestWillStart(const PluginContext& ctx) override {
        requestStarts_.push_back({ctx.url, ctx.cacheKey});
    }

    std::string cacheKeyWillResolve(const PluginContext&,
                                    const std::string& cacheKey) override {
        keyResolves_.push_back(cacheKey);
        return keyPrefix_ + cacheKey;
    }

    void cacheWillRead(const PluginContext& ctx, const std::string& path) override {
        reads_.push_back({ctx.cacheKey, path});
    }

    void cacheWillWrite(const PluginContext& ctx, const std::string& path) override {
        writes_.push_back({ctx.cacheKey, path});
    }

    bool cacheWillEvict(const PluginContext&, const std::string& cacheKey) override {
        evictChecks_.push_back(cacheKey);
        return allowEviction_;
    }

    std::optional<GetResult> handlerDidError(const PluginContext& ctx,
                                             const std::string& err) override {
        errors_.push_back({ctx.cacheKey, err});
        if (!recovery_) return std::nullopt;
        GetResult r;
        r.cacheKey = ctx.cacheKey;
        r.fromCache = false;
        r.sizeBytes = 0;
        r.uri = *recovery_;
        return r;
    }

    std::vector<std::pair<std::string, std::string>> requestStarts_;
    std::vector<std::string> keyResolves_;
    std::vector<std::pair<std::string, std::string>> reads_;
    std::vector<std::pair<std::string, std::string>> writes_;
    std::vector<std::string> evictChecks_;
    std::vector<std::pair<std::string, std::string>> errors_;
    std::string keyPrefix_;
    bool allowEviction_ = true;
    std::optional<std::string> recovery_;
};

// ─── Integration: plugin threading through MediaCache ─────────────────

class CachePluginIntegrationTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::shared_ptr<RecordingPlugin> plugin;
    std::unique_ptr<MediaCache> cache;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_plugin_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())) +
            "_" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
        fs::create_directories(tmpDir);

        mockHttp = std::make_shared<MockPlatformHttp>();
        plugin = std::make_shared<RecordingPlugin>();

        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.maxSizeBytes = 10 * 1024 * 1024;
        config.strategy = CacheStrategy::CacheFirst;
        config.maxConcurrentDownloads = 2;
        config.http = mockHttp;
        config.plugins = {plugin};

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

TEST_F(CachePluginIntegrationTest, RequestWillStartFiresOncePerGet) {
    std::string url = "https://example.com/a.mp4";
    setMockResponse(url, {1, 2, 3, 4, 5});

    (void)cache->get(url);
    (void)cache->get(url);

    ASSERT_EQ(plugin->requestStarts_.size(), 2u);
    EXPECT_EQ(plugin->requestStarts_[0].first, url);
}

TEST_F(CachePluginIntegrationTest, CacheKeyWillResolveChainsIntoDownstreamOps) {
    plugin->keyPrefix_ = "ns:";
    std::string url = "https://example.com/b.mp4";
    setMockResponse(url, {10, 20, 30});

    GetResult r = cache->get(url);
    // Resolved key should reflect plugin transform
    EXPECT_EQ(r.cacheKey, "ns:" + url);
    ASSERT_EQ(plugin->keyResolves_.size(), 1u);
    EXPECT_EQ(plugin->keyResolves_[0], url);
}

TEST_F(CachePluginIntegrationTest, CacheWillWriteFiresAfterFreshDownload) {
    std::string url = "https://example.com/c.mp4";
    setMockResponse(url, {9, 9, 9});

    GetResult r = cache->get(url);
    EXPECT_FALSE(r.fromCache);
    ASSERT_EQ(plugin->writes_.size(), 1u);
    EXPECT_EQ(plugin->writes_[0].first, url);
    EXPECT_FALSE(plugin->writes_[0].second.empty());
    // URI returned to caller should be a real path the plugin already saw.
    EXPECT_EQ(plugin->writes_[0].second, r.uri);
}

TEST_F(CachePluginIntegrationTest, CacheWillReadFiresOnCacheHitOnly) {
    std::string url = "https://example.com/d.mp4";
    setMockResponse(url, {4, 4, 4, 4});

    // First call: cold miss → cacheWillWrite fires, cacheWillRead does NOT.
    (void)cache->get(url);
    EXPECT_EQ(plugin->reads_.size(), 0u);
    EXPECT_EQ(plugin->writes_.size(), 1u);

    // Second call: hit → cacheWillRead fires.
    (void)cache->get(url);
    ASSERT_EQ(plugin->reads_.size(), 1u);
    EXPECT_EQ(plugin->reads_[0].first, url);
}

TEST_F(CachePluginIntegrationTest, CacheWillReadRejectionFailsTheHitAsAPluginError) {
    class Verifier : public CachePlugin {
    public:
        std::string name() const override { return "verify"; }
        void cacheWillRead(const PluginContext&, const std::string&) override {
            throw std::runtime_error("signature mismatch");
        }
    };

    MediaCacheConfig config;
    config.basePath = tmpDir.string() + "_verify";
    fs::create_directories(config.basePath);
    config.http = mockHttp;
    config.plugins = {std::make_shared<Verifier>()};
    MediaCache verifiedCache(config);

    std::string url = "https://example.com/signed.mp4";
    setMockResponse(url, {7, 7, 7});
    ASSERT_TRUE(verifiedCache.get(url).error.empty());

    GetResult hit = verifiedCache.get(url);
    EXPECT_NE(hit.error.find("signature mismatch"), std::string::npos) << hit.error;
    EXPECT_EQ(hit.errorCode, MC_ERROR_PLUGIN_ERROR);
    EXPECT_TRUE(verifiedCache.has(url)) << "the entry stays cached";

    fs::remove_all(config.basePath);
}

TEST_F(CachePluginIntegrationTest, CacheWillReadDoesNotFireOnMiss) {
    // CacheOnly on a missing key should skip cacheWillRead entirely.
    GetOptions opts;
    opts.strategy = CacheStrategy::CacheOnly;
    (void)cache->get("https://example.com/nope.mp4", opts);
    EXPECT_EQ(plugin->reads_.size(), 0u);
}

// cacheWillWrite observes or rejects; it does not transform. A rejected
// download (here: a failed checksum) is discarded, so nothing stale or
// unverified is served afterwards and the next get fetches again.
TEST_F(CachePluginIntegrationTest, CacheWillWriteRejectionDiscardsTheDownload) {
    class RejectingPlugin : public CachePlugin {
    public:
        std::string name() const override { return "checksum"; }
        void cacheWillWrite(const PluginContext&, const std::string& path) override {
            std::ifstream in(path, std::ios::binary);
            std::vector<char> bytes((std::istreambuf_iterator<char>(in)), {});
            seenBytes = bytes.size();
            if (rejecting) throw std::runtime_error("checksum mismatch");
        }
        bool rejecting = true;
        size_t seenBytes = 0;
    };

    auto checker = std::make_shared<RejectingPlugin>();
    MediaCacheConfig config;
    config.basePath = tmpDir.string() + "_reject";
    fs::create_directories(config.basePath);
    config.maxSizeBytes = 10 * 1024 * 1024;
    config.http = mockHttp;
    config.plugins = {checker};
    MediaCache checkedCache(config);

    std::string url = "https://example.com/e.mp4";
    setMockResponse(url, {'A', 'B', 'C', 'D'});

    GetResult rejected = checkedCache.get(url);
    EXPECT_NE(rejected.error.find("checksum mismatch"), std::string::npos) << rejected.error;
    EXPECT_EQ(rejected.errorCode, MC_ERROR_PLUGIN_ERROR);
    EXPECT_EQ(checker->seenBytes, 4u) << "the hook sees the complete, unmodified file";
    EXPECT_TRUE(checkedCache.listAll().empty()) << "a rejected download must not be indexed";

    checker->rejecting = false;
    GetResult accepted = checkedCache.get(url);
    EXPECT_TRUE(accepted.error.empty());
    EXPECT_FALSE(accepted.fromCache) << "nothing was cached, so this is a fresh fetch";
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);

    fs::remove_all(config.basePath);
}

TEST_F(CachePluginIntegrationTest, CacheWillEvictVetoBlocksEviction) {
    // Deny eviction → entries must survive even when over budget.
    plugin->allowEviction_ = false;

    std::string a = "https://example.com/big-a";
    std::string b = "https://example.com/big-b";
    std::string c = "https://example.com/big-c";
    std::vector<uint8_t> chunk(4 * 1024 * 1024, 0xAB);
    setMockResponse(a, chunk);
    setMockResponse(b, chunk);
    setMockResponse(c, chunk);

    (void)cache->get(a);
    (void)cache->get(b);
    (void)cache->get(c);

    // Vetoed → all three entries retained
    EXPECT_EQ(cache->listAll().size(), 3u);
    EXPECT_GT(plugin->evictChecks_.size(), 0u);
}

TEST_F(CachePluginIntegrationTest, HandlerDidErrorRecoversFromThrowingHook) {
    // Plugin throws in cacheKeyWillResolve, recovery kicks in.
    class ThrowingThenRecovering : public CachePlugin {
    public:
        std::string name() const override { return "throw-recover"; }
        std::string cacheKeyWillResolve(const PluginContext&,
                                        const std::string&) override {
            throw std::runtime_error("boom");
        }
        std::optional<GetResult> handlerDidError(const PluginContext& ctx,
                                                 const std::string&) override {
            GetResult r;
            r.cacheKey = ctx.cacheKey;
            r.uri = "file:///recovery.mp4";
            r.fromCache = false;
            return r;
        }
    };

    auto pl = std::make_shared<ThrowingThenRecovering>();
    MediaCacheConfig config;
    config.basePath = tmpDir.string() + "_rec";
    fs::create_directories(config.basePath);
    config.http = mockHttp;
    config.plugins = {pl};
    MediaCache recCache(config);

    GetResult r = recCache.get("https://example.com/whatever.mp4");
    EXPECT_EQ(r.uri, "file:///recovery.mp4");

    fs::remove_all(config.basePath);
}

TEST_F(CachePluginIntegrationTest, HandlerDidErrorPropagatesWhenNoRecovery) {
    class Thrower : public CachePlugin {
    public:
        std::string name() const override { return "thrower"; }
        void requestWillStart(const PluginContext&) override {
            throw std::runtime_error("upstream refused");
        }
    };

    auto pl = std::make_shared<Thrower>();
    MediaCacheConfig config;
    config.basePath = tmpDir.string() + "_thr";
    fs::create_directories(config.basePath);
    config.http = mockHttp;
    config.plugins = {pl};
    MediaCache throwCache(config);

    GetResult r = throwCache.get("https://example.com/whatever.mp4");
    EXPECT_EQ(r.uri, "");
    EXPECT_EQ(r.error, "upstream refused");
    EXPECT_EQ(r.errorCode, MC_ERROR_PLUGIN_ERROR);

    fs::remove_all(config.basePath);
}

TEST_F(CachePluginIntegrationTest, AFailedHookKeepsItsOwnCodeOnTheResult) {
    class Tenant : public CachePlugin {
    public:
        std::string name() const override { return "tenant"; }
        std::string cacheKeyWillResolve(const PluginContext&, const std::string&) override {
            throw ExtensionError(MC_ERROR_CONFIG_ERROR, "no such tenant");
        }
    };

    MediaCacheConfig config;
    config.basePath = tmpDir.string() + "_code";
    fs::create_directories(config.basePath);
    config.http = mockHttp;
    config.plugins = {std::make_shared<Tenant>()};
    MediaCache tenantCache(config);

    GetResult r = tenantCache.get("https://example.com/tenant.bin");
    EXPECT_EQ(r.errorCode, MC_ERROR_CONFIG_ERROR);
    EXPECT_EQ(r.error, "no such tenant");

    fs::remove_all(config.basePath);
}

// ─── Factory registry ─────────────────────────────────────────────────

TEST(CachePluginFactoryTest, RegisterAndLookup) {
    struct TestPlugin : public CachePlugin {
        int threshold_ = 0;
        std::string name() const override { return "threshold"; }
    };

    auto factory = [](const ScalarConfig& cfg) -> std::shared_ptr<CachePlugin> {
        auto p = std::make_shared<TestPlugin>();
        p->threshold_ = static_cast<int>(configInt(cfg, "threshold", 0));
        return p;
    };

    EXPECT_FALSE(hasCachePluginFactory("my-threshold"));
    registerCachePluginFactory("my-threshold", factory);
    EXPECT_TRUE(hasCachePluginFactory("my-threshold"));

    ScalarConfig cfg;
    cfg["threshold"] = int64_t{42};
    auto plugin = createCachePluginFromFactory("my-threshold", cfg);
    ASSERT_NE(plugin, nullptr);
    auto* typed = dynamic_cast<TestPlugin*>(plugin.get());
    ASSERT_NE(typed, nullptr);
    EXPECT_EQ(typed->threshold_, 42);
}

TEST(CachePluginFactoryTest, UnregisteredTypeReturnsNull) {
    EXPECT_FALSE(hasCachePluginFactory("nonexistent-plugin-xyz"));
    auto p = createCachePluginFromFactory("nonexistent-plugin-xyz");
    EXPECT_EQ(p, nullptr);
}

TEST(CachePluginFactoryTest, EmptyTypeNameRejected) {
    auto noop = [](const ScalarConfig&) -> std::shared_ptr<CachePlugin> { return nullptr; };
    registerCachePluginFactory("", noop);
    EXPECT_FALSE(hasCachePluginFactory(""));
}

// ─── Ordering ─────────────────────────────────────────────────────────

TEST_F(CachePluginIntegrationTest, HooksFireInRegistrationOrder) {
    // Two plugins: A prefixes with "a:", B prefixes with "b:". Final key
    // should be "b:a:<url>" (A runs first, B sees A's output).
    auto a = std::make_shared<RecordingPlugin>();
    a->keyPrefix_ = "a:";
    auto b = std::make_shared<RecordingPlugin>();
    b->keyPrefix_ = "b:";

    MediaCacheConfig config;
    config.basePath = tmpDir.string() + "_order";
    fs::create_directories(config.basePath);
    config.http = mockHttp;
    config.plugins = {a, b};
    MediaCache ordered(config);

    std::string url = "https://example.com/ord.mp4";
    setMockResponse(url, {1});
    GetResult r = ordered.get(url);
    EXPECT_EQ(r.cacheKey, "b:a:" + url);

    fs::remove_all(config.basePath);
}
