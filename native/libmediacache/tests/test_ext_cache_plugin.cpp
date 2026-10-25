// Cache plugins implemented in C (mediacache_ext.h).
//
// The "c-gatekeeper" example runs every hook through a real get() three ways -
// wrapped directly, behind a deferring vtable that answers from another
// thread, and registered by name - and must behave the same each time. The
// rest covers what a hook is shown, the statuses a hook may answer with, the
// fallback a failed get() can be answered with, registration, plugins through
// mc_config_t, and how a plugin's failures are contained.

#include <gtest/gtest.h>

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstring>
#include <filesystem>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <mediacache/cache_plugin.h>
#include <mediacache/ext_instances.h>
#include <mediacache/extension.h>
#include <mediacache/log_events.h>
#include <mediacache/media_cache.h>
#include <mediacache/mediacache.h>
#include <mediacache/platform_http.h>

#include "cache_plugin_example.h"

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

fs::path tmpDir(const std::string& tag) {
    auto p = fs::temp_directory_path() /
             ("mc_ext_plugin_" + tag + "_" +
              std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(p);
    return p;
}

std::string text(mc_str_t s) { return s.ptr != nullptr ? std::string(s.ptr, s.len) : std::string(); }

std::vector<uint8_t> bytes(const std::string& s) { return {s.begin(), s.end()}; }

std::string lastError() { return mc_last_error(); }

const mc_cache_plugin_vtable_t& gatekeeper() { return *mc_gatekeeper_example_vtable(); }

std::shared_ptr<CachePlugin> wrapped(const mc_cache_plugin_vtable_t& vt, void* self = nullptr) {
    return ext::takeCachePlugin(mc_cache_plugin_wrap(&vt, self));
}

// The example behind a deferring vtable: every hook is answered from a fresh
// thread after it has returned.
mc_cache_plugin_vtable_t deferredGatekeeper() {
    mc_cache_plugin_vtable_t vt = gatekeeper();
    vt.flags = MC_EXT_DEFERS;
    vt.call_timeout_ms = 10'000;
    vt.request_will_start = [](void* self, const mc_plugin_ctx_t* ctx, mc_call_t* call) {
        std::thread([=] { gatekeeper().request_will_start(self, ctx, call); }).detach();
    };
    vt.cache_key_will_resolve = [](void* self, const mc_plugin_ctx_t* ctx, mc_str_t key, mc_call_t* call) {
        std::thread([=] { gatekeeper().cache_key_will_resolve(self, ctx, key, call); }).detach();
    };
    vt.cache_will_read = [](void* self, const mc_plugin_ctx_t* ctx, mc_str_t path, mc_call_t* call) {
        std::thread([=] { gatekeeper().cache_will_read(self, ctx, path, call); }).detach();
    };
    vt.cache_will_write = [](void* self, const mc_plugin_ctx_t* ctx, mc_str_t path, mc_call_t* call) {
        std::thread([=] { gatekeeper().cache_will_write(self, ctx, path, call); }).detach();
    };
    vt.cache_will_evict = [](void* self, const mc_plugin_ctx_t* ctx, mc_str_t key, mc_call_t* call) {
        std::thread([=] { gatekeeper().cache_will_evict(self, ctx, key, call); }).detach();
    };
    vt.handler_did_error = [](void* self, const mc_plugin_ctx_t* ctx, mc_str_t error, mc_call_t* call) {
        std::thread([=] { gatekeeper().handler_did_error(self, ctx, error, call); }).detach();
    };
    return vt;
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

class ExtPluginGet : public ::testing::Test {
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

    fs::path dir_;
    std::shared_ptr<MockPlatformHttp> http_;
    std::unique_ptr<MediaCache> cache_;
    Recorder log_;
};

}  // namespace

// ─── The example behaves the same through every route ───────────────────

namespace {

using Settings = mc_gatekeeper_example_settings_t;

struct PluginRoute {
    const char* name;
    std::function<std::shared_ptr<CachePlugin>(const Settings&)> make;
};

class ExtPluginRoutes : public ExtPluginGet, public ::testing::WithParamInterface<PluginRoute> {
protected:
    MediaCache& openWith(const Settings& settings, int64_t maxSizeBytes = 10 << 20) {
        return open({GetParam().make(settings)}, maxSizeBytes);
    }
};

const char* kMagic = "MCv1";

}  // namespace

TEST_P(ExtPluginRoutes, ABlockedHostIsRefusedBeforeAnyRequest) {
    Settings settings{};
    settings.blocked_host = "blocked.example";
    auto& cache = openWith(settings);
    const std::string url = "https://blocked.example/a.mp4";
    serve(url, "MCv1 body");

    GetResult r = cache.get(url);
    EXPECT_NE(r.error.find("host is blocked"), std::string::npos) << r.error;
    EXPECT_EQ(http_->getRequestCount(url), 0);

    const std::string allowed = "https://cdn.example.com/a.mp4";
    serve(allowed, "MCv1 body");
    EXPECT_TRUE(cache.get(allowed).error.empty());
}

TEST_P(ExtPluginRoutes, KeysAreNamespaced) {
    Settings settings{};
    settings.key_prefix = "ns:";
    auto& cache = openWith(settings);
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

TEST_P(ExtPluginRoutes, ABodyWithoutTheMagicIsNotStored) {
    Settings settings{};
    settings.magic = kMagic;
    auto& cache = openWith(settings);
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

TEST_P(ExtPluginRoutes, ProtectedEntriesSurviveEviction) {
    Settings settings{};
    settings.keep_prefix = "https://cdn.example.com/keep";
    auto& cache = openWith(settings, 100);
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

TEST_P(ExtPluginRoutes, AFailedGetIsAnsweredWithTheFallback) {
    Settings settings{};
    settings.fallback_key = "placeholder";
    auto& cache = openWith(settings);
    const std::vector<uint8_t> placeholder = bytes("offline placeholder");
    GetOptions asPlaceholder;
    asPlaceholder.cacheKey = "placeholder";
    ASSERT_EQ(cache.put("", placeholder.data(), placeholder.size(), asPlaceholder), "placeholder");

    const std::string url = "https://cdn.example.com/missing.jpg";
    unreachable(url);
    GetResult r = cache.get(url);

    EXPECT_TRUE(r.error.empty()) << r.error;
    EXPECT_TRUE(r.fromFallback);
    EXPECT_TRUE(r.fromCache);
    EXPECT_EQ(r.cacheKey, "placeholder");
    EXPECT_EQ(r.sizeBytes, static_cast<int64_t>(placeholder.size()));
    EXPECT_FALSE(r.uri.empty());

    const auto served = log_.named(MC_LOG_EVENT_PLUGIN_FALLBACK_SERVED);
    ASSERT_EQ(served.size(), 1u);
    EXPECT_EQ(served[0].fields.at(MC_LOG_FIELD_FALLBACK_KEY), "placeholder");
    EXPECT_NE(served[0].fields.at("error").find("network connection was lost"), std::string::npos);
}

TEST_P(ExtPluginRoutes, AFallbackThatIsNotStoredLeavesTheFailure) {
    Settings settings{};
    settings.fallback_key = "never-stored";
    auto& cache = openWith(settings);
    const std::string url = "https://cdn.example.com/missing.jpg";
    unreachable(url);

    GetResult r = cache.get(url);
    EXPECT_NE(r.error.find("network connection was lost"), std::string::npos) << r.error;
    EXPECT_FALSE(r.fromFallback);
    EXPECT_TRUE(log_.named(MC_LOG_EVENT_PLUGIN_FALLBACK_SERVED).empty());
}

TEST_P(ExtPluginRoutes, AThrownFailureIsAnsweredToo) {
    Settings settings{};
    settings.blocked_host = "blocked.example";
    settings.fallback_key = "placeholder";
    auto& cache = openWith(settings);
    const std::vector<uint8_t> placeholder = bytes("placeholder");
    GetOptions asPlaceholder;
    asPlaceholder.cacheKey = "placeholder";
    ASSERT_EQ(cache.put("", placeholder.data(), placeholder.size(), asPlaceholder), "placeholder");

    GetResult r = cache.get("https://blocked.example/a.jpg");
    EXPECT_TRUE(r.fromFallback);
    EXPECT_EQ(r.cacheKey, "placeholder");
}

INSTANTIATE_TEST_SUITE_P(
    Routes, ExtPluginRoutes,
    ::testing::Values(
        PluginRoute{"Wrapped",
                    [](const Settings& s) { return wrapped(gatekeeper(), mc_gatekeeper_example_new(&s)); }},
        PluginRoute{"Deferred",
                    [](const Settings& s) {
                        static const mc_cache_plugin_vtable_t vt = deferredGatekeeper();
                        return wrapped(vt, mc_gatekeeper_example_new(&s));
                    }},
        PluginRoute{"Registered",
                    [](const Settings& s) {
                        EXPECT_EQ(mc_gatekeeper_example_register(&s), 0);
                        return ext::takeCachePlugin(mc_cache_plugin_create("c-gatekeeper", nullptr));
                    }}),
    [](const ::testing::TestParamInfo<PluginRoute>& info) { return std::string(info.param.name); });

// ─── What a hook is shown ───────────────────────────────────────────────

namespace {

struct Seen {
    std::string hook, url, cacheKey, input, body;
    int64_t size = 0;
    int64_t bodyRead = 0;
};

std::mutex g_seenMutex;
std::vector<Seen> g_seen;

void see(const char* hook, const mc_plugin_ctx_t* ctx, mc_str_t input) {
    Seen s{hook, text(mc_plugin_ctx_url(ctx)), text(mc_plugin_ctx_cache_key(ctx)), text(input), {},
           mc_plugin_ctx_size(ctx), -1};
    uint8_t buffer[64] = {};
    s.bodyRead = mc_plugin_ctx_read_range(ctx, 0, sizeof buffer, buffer);
    if (s.bodyRead > 0) s.body.assign(reinterpret_cast<char*>(buffer), static_cast<size_t>(s.bodyRead));
    std::lock_guard<std::mutex> lock(g_seenMutex);
    g_seen.push_back(std::move(s));
}

std::vector<Seen> seen(const std::string& hook) {
    std::lock_guard<std::mutex> lock(g_seenMutex);
    std::vector<Seen> out;
    for (const auto& s : g_seen) {
        if (s.hook == hook) out.push_back(s);
    }
    return out;
}

mc_cache_plugin_vtable_t observer() {
    mc_cache_plugin_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.request_will_start = [](void*, const mc_plugin_ctx_t* ctx, mc_call_t* call) {
        see("start", ctx, {});
        mc_call_complete(call, MC_CALL_OK);
    };
    vt.cache_key_will_resolve = [](void*, const mc_plugin_ctx_t* ctx, mc_str_t key, mc_call_t* call) {
        see("key", ctx, key);
        mc_call_complete(call, MC_CALL_OK);
    };
    vt.cache_will_read = [](void*, const mc_plugin_ctx_t* ctx, mc_str_t path, mc_call_t* call) {
        see("read", ctx, path);
        mc_call_complete(call, MC_CALL_OK);
    };
    vt.cache_will_write = [](void*, const mc_plugin_ctx_t* ctx, mc_str_t path, mc_call_t* call) {
        see("write", ctx, path);
        mc_call_complete(call, MC_CALL_OK);
    };
    return vt;
}

}  // namespace

TEST_F(ExtPluginGet, HooksSeeTheRequestAndTheStoredBody) {
    {
        std::lock_guard<std::mutex> lock(g_seenMutex);
        g_seen.clear();
    }
    static const mc_cache_plugin_vtable_t vt = observer();
    auto& cache = open({wrapped(vt)});
    const std::string url = "https://cdn.example.com/seen.txt";
    serve(url, "hello, plugin");

    GetResult first = cache.get(url);
    ASSERT_TRUE(first.error.empty()) << first.error;
    ASSERT_TRUE(cache.get(url).fromCache);

    const auto starts = seen("start");
    ASSERT_EQ(starts.size(), 2u);
    EXPECT_EQ(starts[0].url, url);
    EXPECT_EQ(starts[0].bodyRead, -1) << "there is no body before the lookup";
    EXPECT_EQ(starts[0].size, -1);

    const auto keys = seen("key");
    ASSERT_EQ(keys.size(), 2u);
    EXPECT_EQ(keys[0].input, url);

    const auto writes = seen("write");
    ASSERT_EQ(writes.size(), 1u);
    EXPECT_EQ(writes[0].cacheKey, url);
    EXPECT_EQ(writes[0].size, 13);
    EXPECT_EQ(writes[0].body, "hello, plugin");
    EXPECT_EQ(writes[0].input, first.uri);

    const auto reads = seen("read");
    ASSERT_EQ(reads.size(), 1u);
    EXPECT_EQ(reads[0].body, "hello, plugin");
    EXPECT_FALSE(reads[0].input.empty());
}

TEST_F(ExtPluginGet, AnEmptyVtableIsAPluginThatDoesNothing) {
    mc_cache_plugin_vtable_t vt{};
    vt.struct_size = offsetof(mc_cache_plugin_vtable_t, request_will_start);
    auto& cache = open({wrapped(vt)});
    const std::string url = "https://cdn.example.com/plain.bin";
    serve(url, "plain");
    GetResult r = cache.get(url);
    EXPECT_TRUE(r.error.empty()) << r.error;
    EXPECT_EQ(r.cacheKey, url);
}

// ─── The statuses a hook answers with ───────────────────────────────────

TEST_F(ExtPluginGet, UnsupportedMeansCarryOnAsIfTheHookWereMissing) {
    mc_cache_plugin_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.request_will_start = [](void*, const mc_plugin_ctx_t*, mc_call_t* call) {
        mc_call_complete(call, MC_CALL_UNSUPPORTED);
    };
    vt.cache_key_will_resolve = [](void*, const mc_plugin_ctx_t*, mc_str_t, mc_call_t* call) {
        mc_call_set_bytes(call, "ignored", 7);
        mc_call_complete(call, MC_CALL_UNSUPPORTED);
    };
    auto& cache = open({wrapped(vt)});
    const std::string url = "https://cdn.example.com/u.bin";
    serve(url, "u");
    GetResult r = cache.get(url);
    EXPECT_TRUE(r.error.empty()) << r.error;
    EXPECT_EQ(r.cacheKey, url);
}

TEST_F(ExtPluginGet, AStatusAHookHasNoUseForFailsTheGet) {
    mc_cache_plugin_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.request_will_start = [](void*, const mc_plugin_ctx_t*, mc_call_t* call) {
        mc_call_complete(call, MC_CALL_NOT_FOUND);
    };
    auto& cache = open({wrapped(vt)});
    const std::string url = "https://cdn.example.com/nf.bin";
    serve(url, "nf");
    EXPECT_FALSE(cache.get(url).error.empty());
    EXPECT_EQ(http_->getRequestCount(url), 0);
}

TEST_F(ExtPluginGet, AFailedHookKeepsItsCodeOnTheResult) {
    mc_cache_plugin_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.request_will_start = [](void*, const mc_plugin_ctx_t*, mc_call_t* call) {
        mc_call_fail(call, MC_ERROR_CONFIG_ERROR, "no such tenant");
    };
    auto& cache = open({wrapped(vt)});
    GetResult r = cache.get("https://cdn.example.com/tenant.bin");
    EXPECT_EQ(r.errorCode, MC_ERROR_CONFIG_ERROR);
    EXPECT_NE(r.error.find("no such tenant"), std::string::npos) << r.error;
}

TEST_F(ExtPluginGet, AnEmptyResolvedKeyFailsTheGet) {
    mc_cache_plugin_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.cache_key_will_resolve = [](void*, const mc_plugin_ctx_t*, mc_str_t, mc_call_t* call) {
        mc_call_set_bytes(call, "", 0);
        mc_call_complete(call, MC_CALL_OK);
    };
    auto& cache = open({wrapped(vt)});
    const std::string url = "https://cdn.example.com/empty-key.bin";
    serve(url, "x");
    GetResult r = cache.get(url);
    EXPECT_NE(r.error.find("empty cache key"), std::string::npos) << r.error;
    EXPECT_FALSE(cache.has(""));
}

TEST_F(ExtPluginGet, ACancelledGetIsNotOfferedForRecovery) {
    static std::atomic<int> offered{0};
    mc_cache_plugin_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.handler_did_error = [](void*, const mc_plugin_ctx_t*, mc_str_t, mc_call_t* call) {
        offered.fetch_add(1);
        mc_call_complete(call, MC_CALL_NOT_FOUND);
    };
    auto& cache = open({wrapped(vt)});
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
    EXPECT_EQ(offered.load(), 0);
}

// ─── C++ plugins can answer with a stored entry too ─────────────────────

TEST_F(ExtPluginGet, ACppPluginAnswersThroughCacheMatch) {
    class Placeholder : public CachePlugin {
    public:
        std::string name() const override { return "placeholder"; }
        std::optional<GetResult> handlerDidError(const PluginContext& ctx, const std::string&) override {
            return ctx.cacheMatch ? ctx.cacheMatch("placeholder") : std::nullopt;
        }
    };
    auto& cache = open({std::make_shared<Placeholder>()});
    const std::vector<uint8_t> body = bytes("p");
    GetOptions asPlaceholder;
    asPlaceholder.cacheKey = "placeholder";
    ASSERT_EQ(cache.put("", body.data(), body.size(), asPlaceholder), "placeholder");

    GetOptions cacheOnly;
    cacheOnly.strategy = CacheStrategy::CacheOnly;
    GetResult r = cache.get("https://cdn.example.com/never-fetched.jpg", cacheOnly);
    EXPECT_TRUE(r.fromFallback) << r.error;
    EXPECT_EQ(r.cacheKey, "placeholder");
}

// ─── How a plugin's failures are contained ──────────────────────────────

TEST_F(ExtPluginGet, AFailingRecoveryIsLoggedAndTheNextPluginTries) {
    mc_cache_plugin_vtable_t failing{};
    failing.struct_size = sizeof failing;
    failing.handler_did_error = [](void*, const mc_plugin_ctx_t*, mc_str_t, mc_call_t* call) {
        mc_call_fail(call, nullptr, "recovery backend is down");
    };
    Settings settings{};
    settings.fallback_key = "placeholder";
    auto& cache = open({wrapped(failing), wrapped(gatekeeper(), mc_gatekeeper_example_new(&settings))});
    const std::vector<uint8_t> body = bytes("p");
    GetOptions asPlaceholder;
    asPlaceholder.cacheKey = "placeholder";
    ASSERT_EQ(cache.put("", body.data(), body.size(), asPlaceholder), "placeholder");

    const std::string url = "https://cdn.example.com/down.jpg";
    unreachable(url);
    GetResult r = cache.get(url);
    EXPECT_TRUE(r.fromFallback) << r.error;

    const auto failures = log_.named(MC_LOG_EVENT_PLUGIN_HOOK_FAILED);
    ASSERT_EQ(failures.size(), 1u);
    EXPECT_EQ(failures[0].fields.at("hook"), "handlerDidError");
    EXPECT_EQ(failures[0].fields.at("plugin"), "c-extension");
}

TEST_F(ExtPluginGet, AFailingEvictionVetoKeepsTheEntry) {
    mc_cache_plugin_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.cache_will_evict = [](void*, const mc_plugin_ctx_t*, mc_str_t, mc_call_t* call) {
        mc_call_fail(call, nullptr, "veto backend is down");
    };
    auto& cache = open({wrapped(vt)}, 100);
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

TEST_F(ExtPluginGet, AHookThatNeverAnswersTimesOutAndLosesTheBody) {
    static std::mutex mutex;
    static mc_call_t* pending = nullptr;
    static const mc_plugin_ctx_t* pendingCtx = nullptr;
    mc_cache_plugin_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.flags = MC_EXT_DEFERS;
    vt.call_timeout_ms = 50;
    vt.cache_will_write = [](void*, const mc_plugin_ctx_t* ctx, mc_str_t, mc_call_t* call) {
        std::lock_guard<std::mutex> lock(mutex);
        pending = call;
        pendingCtx = ctx;
    };
    auto& cache = open({wrapped(vt)});
    const std::string url = "https://cdn.example.com/hang.bin";
    serve(url, "late");
    const int64_t callsBefore = ext::liveCalls();

    GetResult r = cache.get(url);
    EXPECT_FALSE(r.error.empty());
    EXPECT_FALSE(cache.has(url)) << "a write hook that never answered rejects the download";

    std::lock_guard<std::mutex> lock(mutex);
    ASSERT_NE(pending, nullptr);
    uint8_t buffer[8];
    EXPECT_EQ(mc_plugin_ctx_read_range(pendingCtx, 0, 4, buffer), -1)
        << "the core has moved on from the body";
    EXPECT_EQ(text(mc_plugin_ctx_url(pendingCtx)), url) << "the request fields stay readable";
    mc_call_complete(pending, MC_CALL_OK);
    pending = nullptr;
    EXPECT_EQ(ext::liveCalls(), callsBefore);
}

// ─── Registration ───────────────────────────────────────────────────────

namespace {

int createNothing(void*, const char*, void** out) {
    *out = nullptr;
    return 0;
}

}  // namespace

TEST(ExtPluginRegistration, RejectsAnUnusableVtable) {
    auto expectRejected = [](const mc_cache_plugin_vtable_t* vt, const char* reason) {
        EXPECT_EQ(mc_register_cache_plugin("rejected", vt, createNothing, nullptr, nullptr), -1);
        EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);
        EXPECT_NE(lastError().find(reason), std::string::npos) << lastError();
        EXPECT_EQ(mc_cache_plugin_wrap(vt, nullptr), nullptr);
    };
    mc_cache_plugin_vtable_t vt = gatekeeper();
    expectRejected(nullptr, "null-vtable");
    vt.struct_size = offsetof(mc_cache_plugin_vtable_t, attach);
    expectRejected(&vt, "struct-too-small");
    vt = gatekeeper();
    vt.flags = 0x40;
    expectRejected(&vt, "unknown-flags");
    EXPECT_EQ(mc_has_cache_plugin_factory("rejected"), 0);

    vt = gatekeeper();
    EXPECT_EQ(mc_register_cache_plugin("", &vt, createNothing, nullptr, nullptr), -1);
    EXPECT_NE(lastError().find("empty-type-name"), std::string::npos) << lastError();
    EXPECT_EQ(mc_register_cache_plugin("no-create", &vt, nullptr, nullptr, nullptr), -1);
    EXPECT_NE(lastError().find("null-create"), std::string::npos) << lastError();
}

TEST(ExtPluginRegistration, AnOlderVtableIsReadUpToItsSize) {
    mc_cache_plugin_vtable_t vt = gatekeeper();
    vt.struct_size = offsetof(mc_cache_plugin_vtable_t, cache_will_read);
    Settings settings{};
    settings.magic = kMagic;
    auto plugin = wrapped(vt, mc_gatekeeper_example_new(&settings));
    ASSERT_NE(plugin, nullptr);
    PluginContext ctx;
    ctx.url = "https://cdn.example.com/x";
    EXPECT_NO_THROW(plugin->cacheWillWrite(ctx, "/nowhere")) << "hooks past struct_size are absent";
}

TEST(ExtPluginRegistration, CreateFindsARegisteredName) {
    Settings settings{};
    settings.key_prefix = "reg:";
    ASSERT_EQ(mc_gatekeeper_example_register(&settings), 0);
    EXPECT_EQ(mc_has_cache_plugin_factory("c-gatekeeper"), 1);

    auto plugin = ext::takeCachePlugin(mc_cache_plugin_create("c-gatekeeper", "{\"unused\":1}"));
    ASSERT_NE(plugin, nullptr);
    EXPECT_EQ(plugin->name(), "c-gatekeeper");
    PluginContext ctx;
    EXPECT_EQ(plugin->cacheKeyWillResolve(ctx, "k"), "reg:k");

    EXPECT_EQ(mc_unregister_cache_plugin("c-gatekeeper"), 1);
    EXPECT_EQ(mc_has_cache_plugin_factory("c-gatekeeper"), 0);
    EXPECT_EQ(plugin->cacheKeyWillResolve(ctx, "k"), "reg:k") << "a live instance outlives its registration";
}

TEST(ExtPluginRegistration, CreateRefusesAnUnknownName) {
    EXPECT_EQ(mc_cache_plugin_create("no-such-plugin", nullptr), nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);
    EXPECT_NE(lastError().find("no-such-plugin"), std::string::npos);
    EXPECT_EQ(mc_cache_plugin_create(nullptr, nullptr), nullptr);
    EXPECT_EQ(mc_cache_plugin_create("", nullptr), nullptr);
    mc_cache_plugin_release(nullptr);
}

TEST(ExtPluginRegistration, AFailingCreateIsAnExtensionFailure) {
    mc_cache_plugin_vtable_t vt = gatekeeper();
    ASSERT_EQ(mc_register_cache_plugin(
                  "ext-refuses", &vt, [](void*, const char*, void**) { return 3; }, nullptr, nullptr),
              0);
    EXPECT_EQ(mc_cache_plugin_create("ext-refuses", nullptr), nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_EXTENSION_FAILED);
    mc_unregister_cache_plugin("ext-refuses");
}

// ─── Plugins through mc_config_t ────────────────────────────────────────

namespace {

class ExtPluginConfig : public ::testing::Test {
protected:
    void SetUp() override {
        dir_ = tmpDir("capi");
        base_ = dir_.string();
        mc_config_init(&config_);
        config_.base_path = base_.c_str();
        config_.name = "c-plugin-host";
        config_.log_callback = &Recorder::callback;
        config_.log_user_data = &log_;
        config_.log_level = MC_LOG_DEBUG;
    }
    void TearDown() override {
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }

    fs::path dir_;
    std::string base_;
    mc_config_t config_{};
    Recorder log_;
};

std::atomic<int> g_destroyed{0};
std::atomic<const mc_ext_host_t*> g_host{nullptr};

}  // namespace

TEST_F(ExtPluginConfig, AFallbackReachesTheCResult) {
    Settings settings{};
    settings.blocked_host = "blocked.example";
    settings.fallback_key = "https://cdn.example.com/placeholder";
    ASSERT_EQ(mc_gatekeeper_example_register(&settings), 0);
    mc_cache_plugin_t plugins[] = {mc_cache_plugin_create("c-gatekeeper", nullptr)};
    ASSERT_NE(plugins[0], nullptr) << lastError();
    config_.plugins = plugins;
    config_.plugin_count = 1;
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << lastError();

    const std::vector<uint8_t> body = bytes("placeholder");
    char key[256] = {};
    ASSERT_EQ(mc_put(cache, "https://cdn.example.com/placeholder", body.data(), body.size(), nullptr,
                     key, sizeof key),
              0);

    mc_get_result_t r = mc_get(cache, "https://blocked.example/a.jpg", nullptr);
    EXPECT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(r.from_fallback, 1);
    EXPECT_EQ(r.from_cache, 1);
    EXPECT_STREQ(r.cache_key, key);
    mc_body_release(r.body);

    mc_get_result_t plain = mc_get(cache, "https://cdn.example.com/placeholder", nullptr);
    EXPECT_EQ(plain.from_fallback, 0);
    mc_body_release(plain.body);
    mc_destroy(cache);

    const auto served = log_.named(MC_LOG_EVENT_PLUGIN_FALLBACK_SERVED);
    ASSERT_EQ(served.size(), 1u);
    EXPECT_EQ(served[0].fields.at("cacheId"), "c-plugin-host");
    EXPECT_NE(served[0].fields.at("error").find("host is blocked"), std::string::npos);
    mc_unregister_cache_plugin("c-gatekeeper");
}

TEST_F(ExtPluginConfig, PluginsAreConsumedWhenCreateFails) {
    static const mc_cache_plugin_vtable_t vt = [] {
        mc_cache_plugin_vtable_t v{};
        v.struct_size = sizeof v;
        v.destroy = [](void*) { g_destroyed.fetch_add(1); };
        return v;
    }();
    const int before = g_destroyed.load();
    mc_cache_plugin_t plugins[] = {mc_cache_plugin_wrap(&vt, nullptr), mc_cache_plugin_wrap(&vt, nullptr)};
    config_.plugins = plugins;
    config_.plugin_count = 2;
    config_.index_adapter_type = "definitely-not-registered";
    EXPECT_EQ(mc_create(&config_), nullptr);
    EXPECT_EQ(g_destroyed.load(), before + 2);
}

TEST_F(ExtPluginConfig, LogsGoThroughTheOwningCache) {
    mc_cache_plugin_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.attach = [](void*, const mc_ext_host_t* host) { g_host = host; };
    mc_cache_plugin_t plugins[] = {mc_cache_plugin_wrap(&vt, nullptr)};
    config_.plugins = plugins;
    config_.plugin_count = 1;
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << lastError();
    ASSERT_NE(g_host.load(), nullptr);
    mc_ext_log(g_host.load(), MC_LOG_INFO, "example.plugin_said_hello", nullptr, 0);
    mc_destroy(cache);
    const auto hello = log_.named("example.plugin_said_hello");
    ASSERT_EQ(hello.size(), 1u);
    EXPECT_EQ(hello[0].fields.at("cacheId"), "c-plugin-host");
}
