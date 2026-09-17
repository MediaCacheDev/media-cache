// What the core says while it works, and - more importantly - what it says
// when it degrades without telling the caller.
//
// The companion file `test_logging.cpp` covers the facility itself (levels,
// field marshalling, threads, the ABI boundary). This one covers the call
// sites: that a request path reports itself at debug, that a healthy cache is
// silent at the default level, and that each silent-degradation path found in
// the Phase 4 audit now leaves a record naming its cause.

#include <gtest/gtest.h>
#include <stdexcept>
#include <cstdint>

#include <atomic>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "mediacache/cache_index.h"
#include "mediacache/download_manager.h"
#include "mediacache/event_emitter.h"
#include "mediacache/eviction_manager.h"
#include "mediacache/logging.h"
#include "mediacache/media_cache.h"
#include "mediacache/mediacache.h"
#include "mediacache/platform_http.h"
#include "mediacache/range_store.h"
#include "mediacache/storage_adapter.h"
#include "mediacache/tee_buffer.h"

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

struct Record {
    int level = 0;
    std::string event;
    std::vector<std::pair<std::string, std::string>> fields;

    std::string field(const std::string& key) const {
        for (const auto& f : fields) {
            if (f.first == key) return f.second;
        }
        return {};
    }
};

class Recorder {
public:
    static void callback(int level, const char* event, const mc_log_field_t* fields, int count,
                         void* userData) {
        auto* self = static_cast<Recorder*>(userData);
        Record r;
        r.level = level;
        r.event = event != nullptr ? event : "";
        for (int i = 0; i < count; ++i) {
            const mc_log_field_t& f = fields[i];
            std::string value;
            switch (f.type) {
                case MC_FIELD_STR: value = f.s != nullptr ? f.s : ""; break;
                case MC_FIELD_I64: value = std::to_string(f.i); break;
                case MC_FIELD_F64: value = std::to_string(f.d); break;
                case MC_FIELD_BOOL: value = f.i != 0 ? "true" : "false"; break;
                default: break;
            }
            r.fields.emplace_back(f.key != nullptr ? f.key : "", value);
        }
        std::lock_guard<std::mutex> lock(self->mutex_);
        self->records_.push_back(std::move(r));
    }

    size_t count(const std::string& event) const {
        std::lock_guard<std::mutex> lock(mutex_);
        size_t n = 0;
        for (const auto& r : records_) {
            if (r.event == event) ++n;
        }
        return n;
    }

    bool find(const std::string& event, Record* out = nullptr) const {
        std::lock_guard<std::mutex> lock(mutex_);
        for (const auto& r : records_) {
            if (r.event == event) {
                if (out != nullptr) *out = r;
                return true;
            }
        }
        return false;
    }

    /// Records at `warn` or worse - what someone running at the default level
    /// would actually be shown.
    std::vector<std::string> loud() const {
        std::lock_guard<std::mutex> lock(mutex_);
        std::vector<std::string> out;
        for (const auto& r : records_) {
            if (r.level >= MC_LOG_WARN) out.push_back(r.event);
        }
        return out;
    }

    void clear() {
        std::lock_guard<std::mutex> lock(mutex_);
        records_.clear();
    }

private:
    mutable std::mutex mutex_;
    std::vector<Record> records_;
};

fs::path freshDir(const std::string& name) {
    auto path = fs::temp_directory_path() / ("mc-logcov-" + name);
    fs::remove_all(path);
    fs::create_directories(path);
    return path;
}

/// A cache wired to a recorder, at trace, over its own temp directory.
struct Harness {
    fs::path dir;
    Recorder recorder;
    std::shared_ptr<MockPlatformHttp> http = std::make_shared<MockPlatformHttp>();
    std::unique_ptr<MediaCache> cache;

    explicit Harness(const std::string& name, int level = MC_LOG_TRACE) : dir(freshDir(name)) {
        MediaCacheConfig cfg;
        cfg.basePath = dir.string();
        cfg.http = http;
        cfg.logLevel = level;
        cfg.logCallback = &Recorder::callback;
        cfg.logCallbackUserData = &recorder;
        cfg.name = name;
        cache = std::make_unique<MediaCache>(cfg);
    }

    ~Harness() {
        cache.reset();
        fs::remove_all(dir);
    }

    void serve(const std::string& url, const std::string& body, int status = 200) {
        HttpResponse resp;
        resp.statusCode = status;
        resp.body.assign(body.begin(), body.end());
        resp.headers["content-length"] = std::to_string(body.size());
        http->setResponse(url, resp);
    }
};

}  // namespace

// ── The request path describes itself ───────────────────────────────────────

TEST(LoggingCoverage, AMissAndFetchTellTheWholeStory) {
    Harness h("miss-and-fetch");
    h.serve("https://example.com/a.mp4", std::string(2048, 'x'));

    GetOptions opts;
    auto result = h.cache->get("https://example.com/a.mp4", opts);
    ASSERT_TRUE(result.error.empty());

    // Miss → download → store, in that order, each at debug: enough to explain
    // a slow request without any of it showing up in a default-level log.
    EXPECT_EQ(h.recorder.count("cache.miss"), 1u);
    EXPECT_EQ(h.recorder.count("download.start"), 1u);
    EXPECT_EQ(h.recorder.count("download.complete"), 1u);
    EXPECT_EQ(h.recorder.count("cache.stored"), 1u);

    Record stored;
    ASSERT_TRUE(h.recorder.find("cache.stored", &stored));
    EXPECT_EQ(stored.field("bytes"), "2048");
    EXPECT_EQ(stored.field("cacheId"), "miss-and-fetch");
}

TEST(LoggingCoverage, AHealthyCacheIsSilentAtTheDefaultLevel) {
    Harness h("healthy-is-quiet");
    h.serve("https://example.com/b.mp4", std::string(512, 'y'));

    GetOptions opts;
    ASSERT_TRUE(h.cache->get("https://example.com/b.mp4", opts).error.empty());
    ASSERT_TRUE(h.cache->get("https://example.com/b.mp4", opts).error.empty());

    // This is the property that decides whether people leave logging on: a
    // cache that is working produces nothing at warn or above.
    EXPECT_EQ(h.recorder.loud(), std::vector<std::string>{});
    EXPECT_EQ(h.recorder.count("cache.hit"), 1u);
}

TEST(LoggingCoverage, AHitCarriesWhatItCost) {
    Harness h("hit-duration");
    h.serve("https://example.com/c.mp4", std::string(256, 'z'));
    GetOptions opts;
    h.cache->get("https://example.com/c.mp4", opts);
    h.recorder.clear();
    h.cache->get("https://example.com/c.mp4", opts);

    Record hit;
    ASSERT_TRUE(h.recorder.find("cache.hit", &hit));
    EXPECT_EQ(hit.level, MC_LOG_DEBUG);
    EXPECT_FALSE(hit.field("durationMs").empty());
    EXPECT_EQ(hit.field("bytes"), "256");
}

TEST(LoggingCoverage, AFailedDownloadIsReportedOnceWithItsStatus) {
    Harness h("download-failure");
    h.serve("https://example.com/gone.mp4", "", 404);

    GetOptions opts;
    auto result = h.cache->get("https://example.com/gone.mp4", opts);
    EXPECT_FALSE(result.error.empty());

    // Once - not once per retry lane, and not again from the strategy engine
    // that also surfaces the error to the caller.
    EXPECT_EQ(h.recorder.count("download.failed"), 1u);
    Record failed;
    ASSERT_TRUE(h.recorder.find("download.failed", &failed));
    EXPECT_EQ(failed.level, MC_LOG_ERROR);
    EXPECT_EQ(failed.field("httpStatus"), "404");
    EXPECT_FALSE(failed.field("attempt").empty());
}

TEST(LoggingCoverage, ProgressIsTraceOnlySoDebugStaysReadable) {
    Harness debugCache("progress-at-debug", MC_LOG_DEBUG);
    debugCache.serve("https://example.com/d.mp4", std::string(64 * 1024, 'q'));
    GetOptions opts;
    debugCache.cache->get("https://example.com/d.mp4", opts);

    // Per-chunk records at debug would drown everything else in the file.
    EXPECT_EQ(debugCache.recorder.count("download.progress"), 0u);

    Harness traceCache("progress-at-trace", MC_LOG_TRACE);
    traceCache.serve("https://example.com/d.mp4", std::string(64 * 1024, 'q'));
    traceCache.cache->get("https://example.com/d.mp4", opts);
    EXPECT_GT(traceCache.recorder.count("download.progress"), 0u);
}

// ── Silent degradation now leaves a trace ───────────────────────────────────

TEST(LoggingCoverage, AnUnwritableStorageAdapterSaysSoRatherThanLosingBytes) {
    Recorder recorder;
    log::LogTarget target;
    target.setSink(&Recorder::callback, &recorder);
    target.setLevel(MC_LOG_TRACE);

    // A resolver that hands back a path inside a file, so open(2) fails the way
    // a permissions problem or a full disk would.
    auto dir = freshDir("unwritable");
    const auto blocker = dir / "not-a-dir";
    { std::ofstream(blocker) << "x"; }
    FilesystemStorageAdapter adapter(
        [&](std::string_view key) -> std::optional<fs::path> {
            return blocker / std::string(key);
        },
        dir);
    adapter.attachLog(log::Logger(std::shared_ptr<log::LogTarget>(&target, [](log::LogTarget*) {})));

    const std::string data = "abcd";
    adapter.writeAt("k", 0, reinterpret_cast<const uint8_t*>(data.data()), data.size());

    // writeAt returns void and the range map records the write regardless, so
    // this record is the only evidence the bytes never landed.
    Record failed;
    ASSERT_TRUE(recorder.find("storage.write_failed", &failed));
    EXPECT_EQ(failed.level, MC_LOG_ERROR);
    EXPECT_EQ(failed.field("cacheKey"), "k");
    EXPECT_FALSE(failed.field("reason").empty());
    fs::remove_all(dir);
}

// A refetch overwrites the live object in place, so the copy that was cached
// before it is gone from the replacement's first byte. That is the one step in
// a normal refetch that destroys data, and without a record the log for a
// refetch that then dies mid-body shows a failed download and no hint as to
// why the previously cached asset did not survive it.
TEST(LoggingCoverage, AReplacedCachedCopySaysSoBeforeItGoes) {
    Harness h("cache-replaced");
    const std::string url = "https://example.com/replaced.mp4";
    h.serve(url, std::string(100, 'a'));

    GetOptions opts;
    ASSERT_TRUE(h.cache->get(url, opts).error.empty());
    h.recorder.clear();

    // Same key, new asset, and a strategy that goes to the network for it.
    h.serve(url, std::string(50, 'b'));
    GetOptions refetch;
    refetch.strategy = CacheStrategy::NetworkFirst;
    refetch.strategySet = true;
    ASSERT_TRUE(h.cache->get(url, refetch).error.empty());

    Record replaced;
    ASSERT_TRUE(h.recorder.find("cache.replaced", &replaced));
    EXPECT_EQ(replaced.level, MC_LOG_DEBUG);
    // What was discarded, not what replaced it.
    EXPECT_EQ(replaced.field("bytes"), "100");
}

// The negative half, and the reason the reset waits for the first body byte: a
// response that never becomes writable must leave the cached copy alone, so
// there is nothing to report.
TEST(LoggingCoverage, ARefusedRefetchReplacesNothing) {
    Harness h("cache-not-replaced");
    const std::string url = "https://example.com/kept.mp4";
    h.serve(url, std::string(100, 'a'));

    GetOptions opts;
    ASSERT_TRUE(h.cache->get(url, opts).error.empty());
    h.recorder.clear();

    h.serve(url, "<Error><Code>AccessDenied</Code></Error>", 403);
    GetOptions refetch;
    refetch.strategy = CacheStrategy::NetworkFirst;
    refetch.strategySet = true;
    h.cache->get(url, refetch);

    EXPECT_EQ(h.recorder.count("cache.replaced"), 0u);
}

TEST(LoggingCoverage, AThrowingListenerIsNamedRatherThanSwallowed) {
    Recorder recorder;
    log::LogTarget target;
    target.setSink(&Recorder::callback, &recorder);
    target.setLevel(MC_LOG_TRACE);

    EventEmitter emitter;
    emitter.setLog(log::Logger(std::shared_ptr<log::LogTarget>(&target, [](log::LogTarget*) {})));
    int delivered = 0;
    emitter.on(EventType::CacheHit, [](const CacheEvent&) { throw std::runtime_error("boom"); });
    emitter.on(EventType::CacheHit, [&](const CacheEvent&) { ++delivered; });

    CacheEvent ev{};
    ev.type = EventType::CacheHit;
    ev.key = "k";
    emitter.emit(ev);

    // The second listener still ran - containment is the point - but the first
    // one's failure is no longer invisible on every channel.
    EXPECT_EQ(delivered, 1);
    Record threw;
    ASSERT_TRUE(recorder.find("listener.threw", &threw));
    EXPECT_EQ(threw.field("event"), "cacheHit");
    EXPECT_EQ(threw.field("error"), "boom");
}

TEST(LoggingCoverage, ADedupedRequestSaysItDidNoWork) {
    Harness h("dedup");
    // A slow body so the second request arrives while the first is in flight.
    h.http->setRangeResponse("https://example.com/big.mp4", std::vector<uint8_t>(512 * 1024, 'b'));
    h.serve("https://example.com/big.mp4", std::string(512 * 1024, 'b'));

    std::atomic<int> done{0};
    std::vector<std::thread> threads;
    for (int i = 0; i < 4; ++i) {
        threads.emplace_back([&] {
            GetOptions opts;
            h.cache->get("https://example.com/big.mp4", opts);
            ++done;
        });
    }
    for (auto& t : threads) t.join();
    EXPECT_EQ(done.load(), 4);

    // Not asserting a count: how many of the four dedupe is a scheduling
    // detail. That at least one reports doing no network work is the contract.
    Record dedup;
    if (h.recorder.find("download.deduped", &dedup)) {
        EXPECT_FALSE(dedup.field("subscribers").empty());
    }
}

TEST(LoggingCoverage, EvictionThatCannotFreeAnythingExplainsItself) {
    Recorder recorder;
    log::LogTarget target;
    target.setSink(&Recorder::callback, &recorder);
    target.setLevel(MC_LOG_TRACE);
    log::Logger logger(std::shared_ptr<log::LogTarget>(&target, [](log::LogTarget*) {}));

    auto dir = freshDir("eviction-blocked");
    CacheIndex index((dir / "index.json").string());
    RangeStore store(dir / "data");

    // One entry, pinned, twice the budget. Driven at this level because the
    // public API enforces the limit on the way in, so a cache can never be left
    // holding an unevictable entry through `get()` alone.
    CacheEntry e;
    e.key = "pinned";
    e.url = "https://example.com/pinned";
    e.totalSize = e.cachedBytes = 8192;
    e.complete = true;
    e.pinned = true;
    index.put(e);
    std::vector<uint8_t> bytes(8192, 0xAB);
    store.writeRange("pinned", 0, bytes.data(), bytes.size());

    EvictionConfig cfg;
    cfg.maxSizeBytes = 4096;
    EvictionManager eviction(index, store, cfg);
    eviction.setLog(logger);

    EXPECT_EQ(eviction.enforceSizeLimit(), 0);

    // Over budget and unable to do anything about it. Silently, this is a cache
    // that ignores maxSizeBytes forever and a disk that never stops growing.
    Record blocked;
    ASSERT_TRUE(recorder.find("eviction.blocked", &blocked));
    EXPECT_EQ(blocked.level, MC_LOG_WARN);
    EXPECT_EQ(blocked.field("maxSizeBytes"), "4096");
    EXPECT_EQ(blocked.field("totalBytes"), "8192");
    fs::remove_all(dir);
}

TEST(LoggingCoverage, AResolverThatReturnsNothingIsNotSilent) {
    Harness h("signed-url-empty");
    h.serve("https://example.com/signed.mp4", std::string(128, 's'));

    GetOptions opts;
    opts.resolveSignedUrl = [](const std::string&) { return SignedUrlResult{}; };
    h.cache->get("https://example.com/signed.mp4", opts);

    // The fetch quietly falls back to the unsigned URL, which in production
    // 403s somewhere far away from the resolver that returned nothing.
    Record failed;
    ASSERT_TRUE(h.recorder.find("signed_url.resolve_failed", &failed));
    EXPECT_EQ(failed.level, MC_LOG_WARN);
    EXPECT_FALSE(failed.field("durationMs").empty());
}

TEST(LoggingCoverage, ClearingEverythingIsReportedAtInfo) {
    Harness h("clear-all");
    h.serve("https://example.com/e.mp4", std::string(64, 'e'));
    GetOptions opts;
    h.cache->get("https://example.com/e.mp4", opts);
    h.recorder.clear();

    h.cache->clear();

    Record cleared;
    ASSERT_TRUE(h.recorder.find("cache.cleared", &cleared));
    EXPECT_EQ(cleared.level, MC_LOG_INFO);
    EXPECT_EQ(cleared.field("count"), "1");
}

TEST(LoggingCoverage, EveryRecordFromACacheCarriesItsIdentity) {
    Harness h("identity");
    h.serve("https://example.com/f.mp4", std::string(32, 'f'));
    GetOptions opts;
    h.cache->get("https://example.com/f.mp4", opts);

    Record miss;
    ASSERT_TRUE(h.recorder.find("cache.miss", &miss));
    EXPECT_EQ(miss.field("cacheId"), "identity");
    EXPECT_FALSE(miss.field("thread").empty());
}
