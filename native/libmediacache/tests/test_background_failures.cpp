// Failure containment for host-supplied components (adapters, policies,
// plugins) when they are called from the core's own threads.
//
// The index flush worker, the eviction cleanup thread, and the sync worker all
// call into code the host can replace. A throw on one of those threads has no
// caller to land in, so before this suite it terminated the process. Each case
// arms a component to throw, then checks three things: the process survives, the
// failure is logged under its documented event and reason, and the cache
// recovers once the component does.

#include <gtest/gtest.h>

#include <atomic>
#include <chrono>
#include <filesystem>
#include <functional>
#include <map>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include <mediacache/cache_index.h>
#include <mediacache/cache_plugin.h>
#include <mediacache/cache_sync.h>
#include <mediacache/event_emitter.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/eviction_policy.h>
#include <mediacache/index_adapter.h>
#include <mediacache/logging.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <mediacache/range_store.h>
#include <mediacache/storage_adapter.h>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

struct Record {
    std::string event;
    std::map<std::string, std::string> fields;
};

class Recorder {
public:
    Recorder() : target_(std::make_shared<log::LogTarget>()) {
        target_->setSink(&Recorder::callback, this);
        target_->setLevel(MC_LOG_TRACE);
    }

    log::Logger logger() const { return log::Logger(target_); }

    std::vector<Record> withEvent(const std::string& event) const {
        std::lock_guard<std::mutex> lock(mutex_);
        std::vector<Record> out;
        for (const auto& r : records_) {
            if (r.event == event) out.push_back(r);
        }
        return out;
    }

    bool hasReason(const std::string& event, const std::string& reason) const {
        for (const auto& r : withEvent(event)) {
            auto it = r.fields.find("reason");
            if (it != r.fields.end() && it->second == reason) return true;
        }
        return false;
    }

private:
    static void callback(int, const char* event, const mc_log_field_t* fields, int count,
                         void* userData) {
        auto* self = static_cast<Recorder*>(userData);
        Record r;
        r.event = event != nullptr ? event : "";
        for (int i = 0; i < count; ++i) {
            const mc_log_field_t& f = fields[i];
            r.fields[f.key] = f.type == MC_FIELD_STR ? std::string(f.s) : std::to_string(f.i);
        }
        std::lock_guard<std::mutex> lock(self->mutex_);
        self->records_.push_back(std::move(r));
    }

    std::shared_ptr<log::LogTarget> target_;
    mutable std::mutex mutex_;
    std::vector<Record> records_;
};

bool waitUntil(const std::function<bool()>& done, int timeoutMs = 3000) {
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
    while (std::chrono::steady_clock::now() < deadline) {
        if (done()) return true;
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
    return done();
}

fs::path makeTmpDir(const std::string& tag) {
    auto p = fs::temp_directory_path() /
             ("mc_bgfail_" + tag + "_" +
              std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(p);
    return p;
}

CacheEntry makeEntry(const std::string& cacheKey, int64_t bytes, int64_t lastAccessedAt) {
    CacheEntry e;
    e.cacheKey = cacheKey;
    e.url = "https://cdn.example.com/" + cacheKey;
    e.totalSize = bytes;
    e.cachedBytes = bytes;
    e.createdAt = 1000;
    e.lastAccessedAt = lastAccessedAt;
    e.complete = true;
    return e;
}

/** An in-memory index backend whose writes fail while `failing` is set. */
struct FlakyIndexAdapter : IIndexAdapter {
    std::atomic<bool> failing{false};
    std::atomic<int> writeAttempts{0};

    bool has(const std::string& cacheKey) const {
        std::lock_guard<std::mutex> lock(mutex);
        return entries.count(cacheKey) != 0;
    }

    std::optional<std::string> getEntry(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lock(mutex);
        auto it = entries.find(std::string(cacheKey));
        return it == entries.end() ? std::nullopt : std::optional<std::string>(it->second);
    }
    void putEntry(std::string_view cacheKey, std::string_view rec) override {
        ++writeAttempts;
        if (failing) throw std::runtime_error("disk full");
        std::lock_guard<std::mutex> lock(mutex);
        entries[std::string(cacheKey)] = std::string(rec);
    }
    void removeEntry(std::string_view cacheKey) override {
        if (failing) throw std::runtime_error("disk full");
        std::lock_guard<std::mutex> lock(mutex);
        entries.erase(std::string(cacheKey));
    }
    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override {
        std::lock_guard<std::mutex> lock(mutex);
        for (const auto& [k, v] : entries) fn(k, v);
    }
    std::optional<std::string> getMeta() override {
        std::lock_guard<std::mutex> lock(mutex);
        return meta.empty() ? std::nullopt : std::optional<std::string>(meta);
    }
    void putMeta(std::string_view json) override {
        ++writeAttempts;
        if (failing) throw std::runtime_error("disk full");
        std::lock_guard<std::mutex> lock(mutex);
        meta = std::string(json);
    }

private:
    mutable std::mutex mutex;
    std::unordered_map<std::string, std::string> entries;
    std::string meta;
};

/**
 * In-memory storage whose `remove` throws for one named key, and whose
 * `caps()` throws while `capsFailing` is set.
 */
class FlakyStorageAdapter final : public IStorageAdapter {
public:
    std::string failRemoveFor;
    std::atomic<bool> capsFailing{false};

    void writeAt(std::string_view cacheKey, int64_t off, const uint8_t* data, size_t n) override {
        std::lock_guard<std::mutex> lock(mutex_);
        auto& blob = blobs_[std::string(cacheKey)];
        if (blob.size() < static_cast<size_t>(off) + n) blob.resize(static_cast<size_t>(off) + n);
        std::copy(data, data + n, blob.begin() + off);
    }
    int64_t readAt(std::string_view cacheKey, int64_t off, int64_t len, uint8_t* dst) override {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = blobs_.find(std::string(cacheKey));
        if (it == blobs_.end() || off >= static_cast<int64_t>(it->second.size())) return -1;
        const int64_t n = std::min<int64_t>(len, static_cast<int64_t>(it->second.size()) - off);
        std::copy(it->second.begin() + off, it->second.begin() + off + n, dst);
        return n;
    }
    int64_t size(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = blobs_.find(std::string(cacheKey));
        return it == blobs_.end() ? -1 : static_cast<int64_t>(it->second.size());
    }
    void remove(std::string_view cacheKey) override {
        if (cacheKey == failRemoveFor) throw std::runtime_error("object is locked");
        std::lock_guard<std::mutex> lock(mutex_);
        blobs_.erase(std::string(cacheKey));
    }
    int64_t totalBytes() override {
        std::lock_guard<std::mutex> lock(mutex_);
        int64_t total = 0;
        for (const auto& [_, blob] : blobs_) total += static_cast<int64_t>(blob.size());
        return total;
    }
    Caps caps() const override {
        if (capsFailing) throw std::runtime_error("backend offline");
        return {};
    }

private:
    std::mutex mutex_;
    std::map<std::string, std::vector<uint8_t>> blobs_;
};

struct ThrowingPolicy : IEvictionPolicy {
    std::string type() const override { return "throwing"; }
    void onAccess(CacheEntry&, int64_t) override {}
    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>&, int) override {
        throw std::runtime_error("ranking failed");
    }
};

struct ThrowingEvictPlugin : CachePlugin {
    std::string name() const override { return "throwing-evict"; }
    bool cacheWillEvict(const PluginContext&, const std::string&) override {
        throw std::runtime_error("plugin is broken");
    }
};

class EvictionFailureTest : public ::testing::Test {
protected:
    fs::path dir_;
    std::shared_ptr<FlakyStorageAdapter> storage_;
    std::unique_ptr<CacheIndex> index_;
    std::unique_ptr<RangeStore> store_;
    Recorder recorder_;

    void SetUp() override {
        dir_ = makeTmpDir("eviction");
        index_ = std::make_unique<CacheIndex>((dir_ / "index.json").string());
        store_ = std::make_unique<RangeStore>(dir_ / "data");
        storage_ = std::make_shared<FlakyStorageAdapter>();
        store_->setStorageAdapter(storage_);
    }

    void TearDown() override {
        store_.reset();
        index_.reset();
        fs::remove_all(dir_);
    }

    void add(const std::string& cacheKey, int64_t bytes, int64_t lastAccessedAt) {
        index_->put(makeEntry(cacheKey, bytes, lastAccessedAt));
        std::vector<uint8_t> data(static_cast<size_t>(bytes), 0xAB);
        store_->writeRange(cacheKey, 0, data.data(), data.size());
    }

    std::unique_ptr<EvictionManager> manager(EvictionConfig config) {
        auto m = std::make_unique<EvictionManager>(*index_, *store_, std::move(config));
        m->setLog(recorder_.logger());
        return m;
    }
};

}  // namespace

// ── Index flush ─────────────────────────────────────────────────────────────

TEST(IndexFlushFailureTest, FlushThreadSurvivesAndRetriesUntilTheBackendRecovers) {
    Recorder recorder;
    auto adapter = std::make_shared<FlakyIndexAdapter>();
    CacheIndex index(adapter);
    index.setLog(recorder.logger());
    index.setFlushRetryBaseMsForTest(10);

    adapter->failing = true;
    index.put(makeEntry("a", 10, 1000));
    index.schedulePersist();

    // Retried at least once while the backend was still down, so the retry
    // does not wait for another mutation to come along.
    ASSERT_TRUE(waitUntil([&] { return recorder.withEvent(MC_LOG_EVENT_INDEX_FLUSH_FAILED).size() >= 2; }));
    EXPECT_TRUE(recorder.hasReason(MC_LOG_EVENT_INDEX_FLUSH_FAILED, "coalesced"));
    EXPECT_EQ(recorder.withEvent(MC_LOG_EVENT_INDEX_FLUSH_FAILED)[0].fields["error"], "disk full");

    adapter->failing = false;
    EXPECT_TRUE(waitUntil([&] { return adapter->has("a"); }));
}

TEST(IndexFlushFailureTest, FailedWriteThroughFallsBackToTheBackgroundRetry) {
    Recorder recorder;
    auto adapter = std::make_shared<FlakyIndexAdapter>();
    CacheIndex index(adapter);
    index.setLog(recorder.logger());
    index.setFlushRetryBaseMsForTest(10);
    IndexPersistConfig cfg;
    cfg.mode = IndexPersistMode::Through;
    index.setPersistConfig(cfg);

    adapter->failing = true;
    index.put(makeEntry("a", 10, 1000));
    EXPECT_NO_THROW(index.schedulePersist());
    EXPECT_TRUE(recorder.hasReason(MC_LOG_EVENT_INDEX_FLUSH_FAILED, "write-through"));

    adapter->failing = false;
    EXPECT_TRUE(waitUntil([&] { return adapter->has("a"); }));
}

TEST(IndexFlushFailureTest, ExplicitPersistThrowsButStillReachesTheBackendLater) {
    auto adapter = std::make_shared<FlakyIndexAdapter>();
    CacheIndex index(adapter);
    index.setFlushRetryBaseMsForTest(10);

    adapter->failing = true;
    index.put(makeEntry("a", 10, 1000));
    // The caller asked for a synchronous write, so the caller hears it failed.
    EXPECT_THROW(index.persist(), std::runtime_error);

    adapter->failing = false;
    EXPECT_TRUE(waitUntil([&] { return adapter->has("a"); }));
}

TEST(IndexFlushFailureTest, DisposeLogsInsteadOfThrowing) {
    Recorder recorder;
    auto adapter = std::make_shared<FlakyIndexAdapter>();
    auto index = std::make_unique<CacheIndex>(adapter);
    index->setLog(recorder.logger());

    adapter->failing = true;
    index->put(makeEntry("a", 10, 1000));
    index->schedulePersist();
    EXPECT_NO_THROW(index->dispose());
    EXPECT_NO_THROW(index.reset());
    EXPECT_TRUE(recorder.hasReason(MC_LOG_EVENT_INDEX_FLUSH_FAILED, "dispose"));
}

TEST(IndexFlushFailureTest, MediaCacheTeardownSurvivesAFailingIndexBackend) {
    auto dir = makeTmpDir("teardown");
    auto adapter = std::make_shared<FlakyIndexAdapter>();
    MediaCacheConfig config;
    config.basePath = dir.string();
    config.http = std::make_shared<MockPlatformHttp>();
    config.indexAdapter = adapter;
    auto cache = std::make_unique<MediaCache>(config);

    std::vector<uint8_t> data = {1, 2, 3, 4};
    cache->put("https://cdn.example.com/a.bin", data.data(), data.size());

    adapter->failing = true;
    const int attemptsBefore = adapter->writeAttempts.load();
    EXPECT_NO_THROW(cache.reset());
    // Teardown did try to write, so the case is about surviving the failure,
    // not about the write being skipped.
    EXPECT_GT(adapter->writeAttempts.load(), attemptsBefore);
    fs::remove_all(dir);
}

// ── Eviction ────────────────────────────────────────────────────────────────

TEST_F(EvictionFailureTest, AKeyWhoseRemovalThrowsIsSkippedAndTheRestAreEvicted) {
    add("bad", 100, 1000);  // least recently used: first in line
    add("a", 100, 2000);
    add("c", 100, 3000);
    storage_->failRemoveFor = "bad";

    EvictionConfig config;
    config.maxSizeBytes = 250;
    auto m = manager(config);

    int evicted = 0;
    EXPECT_NO_THROW(evicted = m->evict());
    EXPECT_EQ(evicted, 1);
    EXPECT_TRUE(index_->has("bad"));
    EXPECT_FALSE(index_->has("a"));
    EXPECT_TRUE(index_->has("c"));

    auto failures = recorder_.withEvent(MC_LOG_EVENT_EVICTION_FAILED);
    ASSERT_EQ(failures.size(), 1u);
    EXPECT_EQ(failures[0].fields["reason"], "remove-threw");
    EXPECT_EQ(failures[0].fields["cacheKey"], "bad");
    EXPECT_EQ(failures[0].fields["error"], "object is locked");
}

TEST_F(EvictionFailureTest, APassBlockedOnlyByFailedRemovalsSaysSo) {
    add("bad", 100, 1000);
    storage_->failRemoveFor = "bad";

    EvictionConfig config;
    config.maxSizeBytes = 50;
    auto m = manager(config);

    EXPECT_NO_THROW(m->evict());
    EXPECT_TRUE(index_->has("bad"));
    // Tried once, not once per ranking round.
    EXPECT_EQ(recorder_.withEvent(MC_LOG_EVENT_EVICTION_FAILED).size(), 1u);
    EXPECT_TRUE(recorder_.hasReason(MC_LOG_EVENT_EVICTION_BLOCKED, "removal-failed"));
}

TEST_F(EvictionFailureTest, APolicyThatThrowsEndsThePassWithoutEscaping) {
    add("a", 100, 1000);

    EvictionConfig config;
    config.maxSizeBytes = 50;
    config.policy = std::make_shared<ThrowingPolicy>();
    auto m = manager(config);

    EXPECT_NO_THROW(m->evict());
    EXPECT_NO_THROW(m->enforceSizeLimit());
    EXPECT_TRUE(index_->has("a"));
    EXPECT_TRUE(recorder_.hasReason(MC_LOG_EVENT_EVICTION_FAILED, "policy-threw"));
}

TEST_F(EvictionFailureTest, APluginThatThrowsFromCacheWillEvictVetoes) {
    add("a", 100, 1000);

    CachePluginRegistry plugins({std::make_shared<ThrowingEvictPlugin>()});
    plugins.setLog(recorder_.logger());
    EvictionConfig config;
    config.maxSizeBytes = 50;
    auto m = manager(config);
    m->setPluginRegistry(&plugins);

    EXPECT_NO_THROW(m->evict());
    EXPECT_TRUE(index_->has("a"));

    auto failures = recorder_.withEvent(MC_LOG_EVENT_PLUGIN_HOOK_FAILED);
    ASSERT_EQ(failures.size(), 1u);
    EXPECT_EQ(failures[0].fields["hook"], "cacheWillEvict");
    EXPECT_EQ(failures[0].fields["plugin"], "throwing-evict");
    EXPECT_EQ(failures[0].fields["cacheKey"], "a");
    EXPECT_EQ(failures[0].fields["error"], "plugin is broken");
    EXPECT_TRUE(recorder_.hasReason(MC_LOG_EVENT_EVICTION_BLOCKED, "all-candidates-vetoed"));
}

TEST_F(EvictionFailureTest, CleanupThreadSurvivesAThrowingStage) {
    EvictionConfig config;
    config.cleanupIntervalMs = 10;
    config.storagePressure.enabled = true;
    auto m = manager(config);

    std::atomic<int> probes{0};
    m->setDeviceFreeBytesProvider([&]() -> int64_t {
        ++probes;
        throw std::runtime_error("statfs failed");
    });
    m->startBackgroundCleanup();
    // Still ticking after the first throw.
    EXPECT_TRUE(waitUntil([&] { return probes.load() >= 3; }));
    m->stopBackgroundCleanup();

    EXPECT_TRUE(recorder_.hasReason(MC_LOG_EVENT_EVICTION_FAILED, "storage-pressure"));
}

// ── Sync ────────────────────────────────────────────────────────────────────

TEST(SyncFailureTest, StartupPassThatThrowsIsReportedAndDoesNotCountAsDone) {
    auto dir = makeTmpDir("sync");
    Recorder recorder;
    CacheIndex index((dir / "index.json").string());
    RangeStore store(dir / "data");
    auto storage = std::make_shared<FlakyStorageAdapter>();
    store.setStorageAdapter(storage);
    EventEmitter events;

    // Indexed but never written, so the pass has to ask the backend about it.
    index.put(makeEntry("a", 100, 1000));
    storage->capsFailing = true;

    {
        CacheSyncEngine sync(index, store, events);
        sync.setLog(recorder.logger());
        SyncConfig config;
        config.onStartup = true;
        sync.start(config);

        // Returns when the pass fails, not when the wait times out.
        const auto startedAt = std::chrono::steady_clock::now();
        EXPECT_FALSE(sync.waitForStartupSync(3000));
        EXPECT_LT(std::chrono::steady_clock::now() - startedAt, std::chrono::seconds(2));
        EXPECT_TRUE(recorder.hasReason(MC_LOG_EVENT_INDEX_SYNC_FAILED, "on-startup"));
        auto failures = recorder.withEvent(MC_LOG_EVENT_INDEX_SYNC_FAILED);
        ASSERT_FALSE(failures.empty());
        EXPECT_EQ(failures[0].fields["error"], "backend offline");
        sync.stop();
    }
    storage->capsFailing = false;
    fs::remove_all(dir);
}
