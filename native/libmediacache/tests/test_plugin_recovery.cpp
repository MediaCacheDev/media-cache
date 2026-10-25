// C++ plugins through a real get(): what each hook is shown, a failed get
// answered with another stored entry, and how a plugin's failures are
// contained.
//
// The "gatekeeper" below uses every hook - it refuses a host, namespaces keys,
// verifies a magic prefix on the stored body, protects entries from eviction
// and answers failures with a placeholder - the way an app's plugin would.

#include <gtest/gtest.h>

#include <atomic>
#include <chrono>
#include <filesystem>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include <mediacache/cache_plugin.h>
#include <mediacache/log_events.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

fs::path tmpDir(const std::string& tag) {
    auto p = fs::temp_directory_path() /
             ("mc_plugin_recovery_" + tag + "_" +
              std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(p);
    return p;
}

std::vector<uint8_t> bytes(const std::string& s) { return {s.begin(), s.end()}; }

struct Settings {
    std::string blockedHost;
    std::string keyPrefix;
    std::string magic;
    std::string keepPrefix;
    std::string fallbackKey;
};

class Gatekeeper : public CachePlugin {
public:
    explicit Gatekeeper(Settings settings) : settings_(std::move(settings)) {}

    std::string name() const override { return "gatekeeper"; }

    void requestWillStart(const PluginContext& ctx) override {
        if (!settings_.blockedHost.empty() && ctx.url.find(settings_.blockedHost) != std::string::npos) {
            throw std::runtime_error("gatekeeper: host is blocked");
        }
    }

    std::string cacheKeyWillResolve(const PluginContext&, const std::string& key) override {
        if (settings_.keyPrefix.empty() || key.rfind(settings_.keyPrefix, 0) == 0) return key;
        return settings_.keyPrefix + key;
    }

    void cacheWillRead(const PluginContext& ctx, const std::string&) override { verify(ctx); }
    void cacheWillWrite(const PluginContext& ctx, const std::string&) override { verify(ctx); }

    bool cacheWillEvict(const PluginContext&, const std::string& key) override {
        return settings_.keepPrefix.empty() || key.rfind(settings_.keepPrefix, 0) != 0;
    }

    std::optional<GetResult> handlerDidError(const PluginContext& ctx, const std::string&) override {
        if (settings_.fallbackKey.empty() || !ctx.cacheMatch) return std::nullopt;
        return ctx.cacheMatch(settings_.fallbackKey);
    }

private:
    void verify(const PluginContext& ctx) const {
        if (settings_.magic.empty()) return;
        const auto head = ctx.readRange(0, static_cast<int64_t>(settings_.magic.size()));
        if (!head || std::string(head->begin(), head->end()) != settings_.magic) {
            throw std::runtime_error("gatekeeper: body does not start with the magic prefix");
        }
    }

    Settings settings_;
};

std::shared_ptr<CachePlugin> gatekeeper(Settings settings) {
    return std::make_shared<Gatekeeper>(std::move(settings));
}

struct LogRecord {
    std::string event;
    std::map<std::string, std::string> fields;
};

struct Recorder {
    std::mutex mutex;
    std::vector<LogRecord> records;

    static void callback(int, const char* event, const mc_log_field_t* fields, int count, void* data) {
        auto* self = static_cast<Recorder*>(data);
        LogRecord r{event, {}};
        for (int i = 0; i < count; ++i) {
            if (fields[i].type == MC_FIELD_STR) r.fields[fields[i].key] = fields[i].s;
        }
        std::lock_guard<std::mutex> lock(self->mutex);
        self->records.push_back(std::move(r));
    }

    std::vector<LogRecord> named(const char* event) {
        std::lock_guard<std::mutex> lock(mutex);
        std::vector<LogRecord> out;
        for (const auto& r : records) {
            if (r.event == event) out.push_back(r);
        }
        return out;
    }
};

class PluginGet : public ::testing::Test {
protected:
    void SetUp() override {
        dir_ = tmpDir("get");
        http_ = std::make_shared<MockPlatformHttp>();
    }
    void TearDown() override {
        cache_.reset();
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }

    MediaCache& open(std::vector<std::shared_ptr<CachePlugin>> plugins, int64_t maxSizeBytes = 10 << 20) {
        MediaCacheConfig config;
        config.basePath = dir_.string();
        config.maxSizeBytes = maxSizeBytes;
        config.strategy = CacheStrategy::CacheFirst;
        config.http = http_;
        config.plugins = std::move(plugins);
        config.logCallback = &Recorder::callback;
        config.logCallbackUserData = &log_;
        config.logLevel = MC_LOG_DEBUG;
        config.name = "plugin-host";
        cache_ = std::make_unique<MediaCache>(config);
        return *cache_;
    }

    void serve(const std::string& url, const std::string& body) {
        HttpResponse response;
        response.statusCode = 200;
        response.body = bytes(body);
        response.headers["content-length"] = std::to_string(body.size());
        http_->setResponse(url, response);
    }

    void unreachable(const std::string& url) {
        HttpResponse response;
        response.error = "The network connection was lost";
        http_->setResponse(url, response);
    }

    void storePlaceholder(MediaCache& cache, const std::string& body = "offline placeholder") {
        const std::vector<uint8_t> data = bytes(body);
        GetOptions asPlaceholder;
        asPlaceholder.cacheKey = "placeholder";
        ASSERT_EQ(cache.put("", data.data(), data.size(), asPlaceholder), "placeholder");
    }

    fs::path dir_;
    std::shared_ptr<MockPlatformHttp> http_;
    std::unique_ptr<MediaCache> cache_;
    Recorder log_;
};

}  // namespace

// ─── Every hook, through a real get ─────────────────────────────────────

TEST_F(PluginGet, ABlockedHostIsRefusedBeforeAnyRequest) {
    Settings settings;
    settings.blockedHost = "blocked.example";
    auto& cache = open({gatekeeper(settings)});
    const std::string url = "https://blocked.example/a.mp4";
    serve(url, "MCv1 body");

    GetResult r = cache.get(url);
    EXPECT_NE(r.error.find("host is blocked"), std::string::npos) << r.error;
    EXPECT_EQ(r.errorCode, MC_ERROR_PLUGIN_ERROR);
    EXPECT_EQ(http_->getRequestCount(url), 0);

    const std::string allowed = "https://cdn.example.com/a.mp4";
    serve(allowed, "MCv1 body");
    EXPECT_TRUE(cache.get(allowed).error.empty());
}

TEST_F(PluginGet, KeysAreNamespaced) {
    Settings settings;
    settings.keyPrefix = "ns:";
    auto& cache = open({gatekeeper(settings)});
    const std::string url = "https://cdn.example.com/b.mp4";
    serve(url, "body");

    GetResult r = cache.get(url);
    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_EQ(r.cacheKey, "ns:" + url);
    EXPECT_TRUE(cache.has("ns:" + url));

    GetOptions explicitKey;
    explicitKey.cacheKey = "ns:already";
    serve("https://cdn.example.com/c.mp4", "body");
    EXPECT_EQ(cache.get("https://cdn.example.com/c.mp4", explicitKey).cacheKey, "ns:already")
        << "a key that already has the prefix is kept";
}

TEST_F(PluginGet, ABodyWithoutTheMagicIsNotStored) {
    Settings settings;
    settings.magic = "MCv1";
    auto& cache = open({gatekeeper(settings)});
    const std::string bad = "https://cdn.example.com/bad.bin";
    serve(bad, "XXXX not ours");

    EXPECT_FALSE(cache.get(bad).error.empty());
    EXPECT_FALSE(cache.has(bad));

    const std::string good = "https://cdn.example.com/good.bin";
    serve(good, "MCv1 ours");
    GetResult first = cache.get(good);
    ASSERT_TRUE(first.error.empty()) << first.error;
    EXPECT_FALSE(first.fromCache);

    GetResult second = cache.get(good);
    ASSERT_TRUE(second.error.empty()) << second.error << " - the read hook saw the stored body";
    EXPECT_TRUE(second.fromCache);
    EXPECT_EQ(http_->getRequestCount(good), 1);
}

TEST_F(PluginGet, ProtectedEntriesSurviveEviction) {
    Settings settings;
    settings.keepPrefix = "https://cdn.example.com/keep";
    auto& cache = open({gatekeeper(settings)}, 100);
    const std::string keep = "https://cdn.example.com/keep.bin";
    const std::string other = "https://cdn.example.com/other.bin";
    serve(keep, std::string(60, 'k'));
    serve(other, std::string(60, 'o'));

    ASSERT_TRUE(cache.get(keep).error.empty());
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
    ASSERT_TRUE(cache.get(other).error.empty());

    EXPECT_TRUE(cache.has(keep));
    EXPECT_FALSE(cache.has(other));
}

TEST_F(PluginGet, HooksSeeTheRequestAndTheStoredBody) {
    struct Seen {
        std::string hook, url, cacheKey, input, body;
        int64_t size = 0;
        bool bodyReadable = false;
    };
    class Observer : public CachePlugin {
    public:
        std::string name() const override { return "observer"; }
        void requestWillStart(const PluginContext& ctx) override { see("start", ctx, ""); }
        std::string cacheKeyWillResolve(const PluginContext& ctx, const std::string& key) override {
            see("key", ctx, key);
            return key;
        }
        void cacheWillRead(const PluginContext& ctx, const std::string& path) override { see("read", ctx, path); }
        void cacheWillWrite(const PluginContext& ctx, const std::string& path) override { see("write", ctx, path); }

        std::vector<Seen> of(const std::string& hook) {
            std::lock_guard<std::mutex> lock(mutex_);
            std::vector<Seen> out;
            for (const auto& s : seen_) {
                if (s.hook == hook) out.push_back(s);
            }
            return out;
        }

    private:
        void see(const char* hook, const PluginContext& ctx, const std::string& input) {
            Seen s{hook, ctx.url, ctx.cacheKey, input, {}, ctx.sizeBytes, static_cast<bool>(ctx.readRange)};
            if (ctx.readRange && ctx.sizeBytes > 0) {
                if (auto body = ctx.readRange(0, ctx.sizeBytes)) s.body.assign(body->begin(), body->end());
            }
            std::lock_guard<std::mutex> lock(mutex_);
            seen_.push_back(std::move(s));
        }
        std::mutex mutex_;
        std::vector<Seen> seen_;
    };

    auto observer = std::make_shared<Observer>();
    auto& cache = open({observer});
    const std::string url = "https://cdn.example.com/seen.txt";
    serve(url, "hello, plugin");

    GetResult first = cache.get(url);
    ASSERT_TRUE(first.error.empty()) << first.error;
    ASSERT_TRUE(cache.get(url).fromCache);

    const auto starts = observer->of("start");
    ASSERT_EQ(starts.size(), 2u);
    EXPECT_EQ(starts[0].url, url);
    EXPECT_FALSE(starts[0].bodyReadable) << "there is no body before the lookup";
    EXPECT_EQ(starts[0].size, -1);

    const auto keys = observer->of("key");
    ASSERT_EQ(keys.size(), 2u);
    EXPECT_EQ(keys[0].input, url);

    const auto writes = observer->of("write");
    ASSERT_EQ(writes.size(), 1u);
    EXPECT_EQ(writes[0].cacheKey, url);
    EXPECT_EQ(writes[0].size, 13);
    EXPECT_EQ(writes[0].body, "hello, plugin");
    EXPECT_EQ(writes[0].input, first.uri);

    const auto reads = observer->of("read");
    ASSERT_EQ(reads.size(), 1u);
    EXPECT_EQ(reads[0].body, "hello, plugin");
    EXPECT_FALSE(reads[0].input.empty());
}

TEST_F(PluginGet, AnEmptyResolvedKeyFailsTheGet) {
    class Blank : public CachePlugin {
    public:
        std::string name() const override { return "blank"; }
        std::string cacheKeyWillResolve(const PluginContext&, const std::string&) override { return ""; }
    };
    auto& cache = open({std::make_shared<Blank>()});
    const std::string url = "https://cdn.example.com/empty-key.bin";
    serve(url, "x");
    GetResult r = cache.get(url);
    EXPECT_EQ(r.error, "cache plugin \"blank\" resolved an empty cache key");
    EXPECT_EQ(r.errorCode, MC_ERROR_PLUGIN_ERROR);
    EXPECT_FALSE(cache.has(""));
}

// ─── A failed get, answered with another stored entry ───────────────────

TEST_F(PluginGet, AFailedGetIsAnsweredWithTheFallback) {
    Settings settings;
    settings.fallbackKey = "placeholder";
    auto& cache = open({gatekeeper(settings)});
    storePlaceholder(cache);

    const std::string url = "https://cdn.example.com/missing.jpg";
    unreachable(url);
    GetResult r = cache.get(url);

    EXPECT_TRUE(r.error.empty()) << r.error;
    EXPECT_TRUE(r.fromFallback);
    EXPECT_TRUE(r.fromCache);
    EXPECT_EQ(r.cacheKey, "placeholder");
    EXPECT_EQ(r.sizeBytes, static_cast<int64_t>(bytes("offline placeholder").size()));
    EXPECT_FALSE(r.uri.empty());

    const auto served = log_.named(MC_LOG_EVENT_PLUGIN_FALLBACK_SERVED);
    ASSERT_EQ(served.size(), 1u);
    EXPECT_EQ(served[0].fields.at(MC_LOG_FIELD_FALLBACK_KEY), "placeholder");
    EXPECT_NE(served[0].fields.at("error").find("network connection was lost"), std::string::npos);
}

TEST_F(PluginGet, AFallbackThatIsNotStoredLeavesTheFailure) {
    Settings settings;
    settings.fallbackKey = "never-stored";
    auto& cache = open({gatekeeper(settings)});
    const std::string url = "https://cdn.example.com/missing.jpg";
    unreachable(url);

    GetResult r = cache.get(url);
    EXPECT_NE(r.error.find("network connection was lost"), std::string::npos) << r.error;
    EXPECT_FALSE(r.fromFallback);
    EXPECT_TRUE(log_.named(MC_LOG_EVENT_PLUGIN_FALLBACK_SERVED).empty());
}

TEST_F(PluginGet, AThrownFailureIsAnsweredToo) {
    Settings settings;
    settings.blockedHost = "blocked.example";
    settings.fallbackKey = "placeholder";
    auto& cache = open({gatekeeper(settings)});
    storePlaceholder(cache, "placeholder");

    GetResult r = cache.get("https://blocked.example/a.jpg");
    EXPECT_TRUE(r.fromFallback);
    EXPECT_EQ(r.cacheKey, "placeholder");
}

TEST_F(PluginGet, ACacheOnlyMissIsAnsweredToo) {
    Settings settings;
    settings.fallbackKey = "placeholder";
    auto& cache = open({gatekeeper(settings)});
    storePlaceholder(cache, "p");

    GetOptions cacheOnly;
    cacheOnly.strategy = CacheStrategy::CacheOnly;
    GetResult r = cache.get("https://cdn.example.com/never-fetched.jpg", cacheOnly);
    EXPECT_TRUE(r.fromFallback) << r.error;
    EXPECT_EQ(r.cacheKey, "placeholder");
}

TEST_F(PluginGet, ACancelledGetIsNotOfferedForRecovery) {
    class Counter : public CachePlugin {
    public:
        std::string name() const override { return "counter"; }
        std::optional<GetResult> handlerDidError(const PluginContext&, const std::string&) override {
            offered.fetch_add(1);
            return std::nullopt;
        }
        std::atomic<int> offered{0};
    };
    auto counter = std::make_shared<Counter>();
    auto& cache = open({counter});
    const std::string url = "https://cdn.example.com/slow.bin";
    serve(url, std::string(1024, 's'));
    http_->setRequestDelay(url, 300);

    std::thread canceller([&] {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
        cache.cancelDownload(url);
    });
    GetResult r = cache.get(url);
    canceller.join();
    ASSERT_EQ(r.error, "Cancelled");
    EXPECT_EQ(counter->offered.load(), 0);
}

// ─── How a plugin's failures are contained ──────────────────────────────

namespace {

class Failing : public CachePlugin {
public:
    std::string name() const override { return "failing"; }
    bool cacheWillEvict(const PluginContext&, const std::string&) override {
        throw std::runtime_error("veto backend is down");
    }
    std::optional<GetResult> handlerDidError(const PluginContext&, const std::string&) override {
        throw std::runtime_error("recovery backend is down");
    }
};

}  // namespace

TEST_F(PluginGet, AFailingRecoveryIsLoggedAndTheNextPluginTries) {
    Settings settings;
    settings.fallbackKey = "placeholder";
    auto& cache = open({std::make_shared<Failing>(), gatekeeper(settings)});
    storePlaceholder(cache, "p");

    const std::string url = "https://cdn.example.com/down.jpg";
    unreachable(url);
    GetResult r = cache.get(url);
    EXPECT_TRUE(r.fromFallback) << r.error;

    const auto failures = log_.named(MC_LOG_EVENT_PLUGIN_HOOK_FAILED);
    ASSERT_EQ(failures.size(), 1u);
    EXPECT_EQ(failures[0].fields.at("hook"), "handlerDidError");
    EXPECT_EQ(failures[0].fields.at("plugin"), "failing");
}

TEST_F(PluginGet, AFailingEvictionVetoKeepsTheEntry) {
    auto& cache = open({std::make_shared<Failing>()}, 100);
    const std::string a = "https://cdn.example.com/a.bin";
    const std::string b = "https://cdn.example.com/b.bin";
    serve(a, std::string(60, 'a'));
    serve(b, std::string(60, 'b'));
    ASSERT_TRUE(cache.get(a).error.empty());
    ASSERT_TRUE(cache.get(b).error.empty());

    EXPECT_TRUE(cache.has(a));
    EXPECT_TRUE(cache.has(b));
    EXPECT_FALSE(log_.named(MC_LOG_EVENT_PLUGIN_HOOK_FAILED).empty());
}

TEST_F(PluginGet, APluginLogsThroughTheOwningCache) {
    class Greeter : public CachePlugin {
    public:
        std::string name() const override { return "greeter"; }
        void attachLog(const log::Logger& log) override { log_ = log; }
        void requestWillStart(const PluginContext&) override {
            log_.emit(MC_LOG_INFO, "example.plugin_said_hello", {});
        }

    private:
        log::Logger log_;
    };
    auto& cache = open({std::make_shared<Greeter>()});
    const std::string url = "https://cdn.example.com/hello.bin";
    serve(url, "hi");
    ASSERT_TRUE(cache.get(url).error.empty());

    const auto hello = log_.named("example.plugin_said_hello");
    ASSERT_EQ(hello.size(), 1u);
    EXPECT_EQ(hello[0].fields.at("cacheId"), "plugin-host");
}
