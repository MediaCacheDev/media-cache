// Runs conformance/strategies.json, the strategy cases shared with the JS
// core's strategies-conformance.test.ts.
#include <gtest/gtest.h>
#include <mediacache/strategy_engine.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/download_manager.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/platform_http.h>
#include <nlohmann/json.hpp>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <functional>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

const std::string kCachedBody = "cached-body";
const std::string kNetworkBody = "network-body-longer";

int64_t nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

std::vector<uint8_t> bytes(const std::string& s) { return {s.begin(), s.end()}; }

CacheStrategy strategyNamed(const std::string& name) {
    if (name == "cache-first") return CacheStrategy::CacheFirst;
    if (name == "network-first") return CacheStrategy::NetworkFirst;
    if (name == "stale-while-revalidate") return CacheStrategy::StaleWhileRevalidate;
    if (name == "cache-only") return CacheStrategy::CacheOnly;
    if (name == "network-only") return CacheStrategy::NetworkOnly;
    ADD_FAILURE() << "unknown strategy " << name;
    return CacheStrategy::CacheFirst;
}

/** Which body a size identifies; the two bodies differ in length so a size is enough. */
std::string bodyOfSize(int64_t size) {
    if (size == static_cast<int64_t>(kCachedBody.size())) return "cached";
    if (size == static_cast<int64_t>(kNetworkBody.size())) return "network";
    return "unexpected size " + std::to_string(size);
}

bool pollUntil(const std::function<bool()>& done, int timeoutMs) {
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
    while (!done()) {
        if (std::chrono::steady_clock::now() > deadline) return false;
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    return true;
}

}  // namespace

class StrategyConformanceTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<CacheIndex> index;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<DownloadManager> downloads;
    std::unique_ptr<EvictionManager> eviction;
    std::unique_ptr<StrategyEngine> engine;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_strategy_conformance_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::remove_all(tmpDir);
        fs::create_directories(tmpDir);

        index = std::make_unique<CacheIndex>((tmpDir / "index.json").string());
        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        mockHttp = std::make_shared<MockPlatformHttp>();
        downloads = std::make_unique<DownloadManager>(*store, *teeBuffer, mockHttp, 2);
        eviction = std::make_unique<EvictionManager>(*index, *store);
        engine = std::make_unique<StrategyEngine>(*index, *store, *downloads, *eviction);

        RetryPolicy noRetry;
        noRetry.transport.enabled = false;
        noRetry.http.enabled = false;
        engine->setRetryPolicy(noRetry);
        downloads->start();
    }

    void TearDown() override {
        downloads->stop();
        fs::remove_all(tmpDir);
    }

    /** Writes the cached body in the state the case names. */
    void seed(const std::string& url, const std::string& entryState) {
        if (entryState == "none") return;
        auto data = bytes(kCachedBody);
        store->writeRange(url, 0, data.data(), data.size());

        CacheEntry entry;
        entry.key = url;
        entry.url = url;
        entry.totalSize = static_cast<int64_t>(data.size());
        entry.cachedBytes = entry.totalSize;
        entry.createdAt = nowMs();
        entry.lastAccessedAt = nowMs();
        entry.complete = true;
        if (entryState == "expired") {
            entry.expiresAt = nowMs() - 5000;
        } else if (entryState == "too-stale") {
            entry.expiresAt = nowMs() - 10000;
            entry.swrExpiresAt = nowMs() - 5000;
        }
        index->put(entry);
    }

    void setNetwork(const std::string& url, const std::string& network) {
        HttpResponse resp;
        if (network == "offline") {
            resp.error = "connection refused (offline)";
        } else if (network == "http-500") {
            resp.statusCode = 500;
            resp.body = bytes("server error");
        } else {
            resp.statusCode = 200;
            resp.body = bytes(kNetworkBody);
        }
        mockHttp->setResponse(url, resp);
    }

    std::string storedBody(const std::string& url) const {
        auto entry = index->get(url);
        if (!entry || !entry->complete) return "none";
        return bodyOfSize(entry->totalSize);
    }
};

TEST_F(StrategyConformanceTest, MatchesTheSharedConformanceCases) {
    std::ifstream in(MC_CONFORMANCE_DIR "/strategies.json");
    ASSERT_TRUE(in.good()) << "missing " MC_CONFORMANCE_DIR "/strategies.json";
    auto cases = nlohmann::json::parse(in).at("cases");
    ASSERT_FALSE(cases.empty());

    int n = 0;
    for (const auto& c : cases) {
        const auto name = c.at("name").get<std::string>();
        SCOPED_TRACE(name);
        const auto& expect = c.at("expect");
        const std::string url = "https://example.com/conformance/" + std::to_string(n++) + ".bin";

        seed(url, c.at("entry").get<std::string>());
        setNetwork(url, c.at("network").get<std::string>());
        engine->setStaleIfError(c.contains("staleIfError") ? 0 : kStaleIfErrorUnlimited);

        GetOptions opts;
        opts.strategy = strategyNamed(c.at("strategy").get<std::string>());
        opts.strategySet = true;
        GetResult r = engine->get(url, opts);

        std::string served;
        if (!r.error.empty() || r.uri.empty()) {
            served = "error";
        } else {
            served = bodyOfSize(r.sizeBytes);
            EXPECT_EQ(r.fromCache, served == "cached") << "fromCache disagrees with the body served";
        }
        EXPECT_EQ(served, expect.at("served").get<std::string>()) << "served";

        // A background revalidation finishes after get() returns; give one
        // that should not happen the chance to show up before checking.
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
        const bool fetchExpected = expect.at("fetched").get<bool>();
        if (fetchExpected) {
            pollUntil([&] { return mockHttp->getRequestCount(url) > 0; }, 2000);
            pollUntil([&] { return !downloads->isKeyInFlight(url); }, 2000);
        }
        EXPECT_EQ(mockHttp->getRequestCount(url) > 0, fetchExpected) << "fetched";

        if (expect.contains("stored")) {
            const auto want = expect.at("stored").get<std::string>();
            pollUntil([&] { return storedBody(url) == want; }, 1000);
            EXPECT_EQ(storedBody(url), want) << "stored";
        }
    }
}
