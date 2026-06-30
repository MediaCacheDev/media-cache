// Tests for the host-swappable persistence backends (design §11):
//   - IIndexAdapter / IStorageAdapter factory registries
//   - the example SQLite adapters ("sqlite") from tester-plugins/ — NOT bundled
//     in the core; compiled into this binary only when the example is enabled
//   - MediaCache config injection (index + storage), incl. persistence across
//     reopen and the "unknown type → throw" contract
//   - a user-authored custom C++ index adapter selected by type name
//
// SQLite-specific cases are guarded by MEDIACACHE_SQLITE_EXAMPLE (set by
// -DMC_BUILD_SQLITE_EXAMPLE_TESTS=ON after scripts/fetch_sqlite.sh); the
// custom-adapter and factory-registry contract tests run regardless. The
// example's __attribute__((constructor)) registers the "sqlite" factories at
// startup, so no explicit registration call is needed here.

#include <gtest/gtest.h>
#include <mediacache/media_cache.h>
#include <mediacache/mediacache.h>  // C ABI
#include <mediacache/platform_http.h>
#include <mediacache/index_adapter.h>
#include <mediacache/storage_adapter.h>

#include <atomic>
#include <chrono>
#include <filesystem>
#include <memory>
#include <thread>
#include <unordered_map>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {
fs::path makeTmpDir(const std::string& tag) {
    auto p = fs::temp_directory_path() /
             ("mc_adapters_" + tag + "_" +
              std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(p);
    return p;
}
}  // namespace

// ─── Factory registry contract (always) ─────────────────────────────────────

TEST(AdapterFactoryTest, UnknownTypeReturnsNull) {
    EXPECT_EQ(createIndexAdapterFromFactory("does-not-exist"), nullptr);
    EXPECT_EQ(createStorageAdapterFromFactory("does-not-exist"), nullptr);
    EXPECT_FALSE(hasIndexAdapterFactory("does-not-exist"));
    EXPECT_FALSE(hasStorageAdapterFactory("does-not-exist"));
}

TEST(AdapterFactoryTest, UnknownAdapterTypeThrowsAtConstruction) {
    auto tmp = makeTmpDir("unknown");
    MediaCacheConfig config;
    config.basePath = tmp.string();
    config.http = std::make_shared<MockPlatformHttp>();
    config.indexAdapterType = "no-such-backend";
    EXPECT_THROW({ MediaCache c(config); }, std::runtime_error);
    fs::remove_all(tmp);
}

// ─── Custom user-authored C++ index adapter (always) ────────────────────────
//
// Demonstrates the §11.6 mechanism: an app registers a factory by type name and
// selects it from config — exactly how a host would drop in an encrypted/shared
// backend. Here it is a counting in-memory store so the test can assert the core
// actually routed persistence through it.

namespace {
struct CountingMemoryIndexAdapter : IIndexAdapter {
    static std::atomic<int> puts;
    std::unordered_map<std::string, std::string> store;
    std::string meta;

    std::optional<std::string> getEntry(std::string_view key) override {
        auto it = store.find(std::string(key));
        if (it == store.end()) return std::nullopt;
        return it->second;
    }
    void putEntry(std::string_view key, std::string_view rec) override {
        store[std::string(key)] = std::string(rec);
        ++puts;
    }
    void removeEntry(std::string_view key) override { store.erase(std::string(key)); }
    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override {
        for (auto& [k, v] : store) fn(k, v);
    }
    std::optional<std::string> getMeta() override {
        return meta.empty() ? std::nullopt : std::optional<std::string>(meta);
    }
    void putMeta(std::string_view j) override { meta = std::string(j); }
};
std::atomic<int> CountingMemoryIndexAdapter::puts{0};
}  // namespace

TEST(CustomIndexAdapterTest, RegisteredFactoryIsUsedByMediaCache) {
    registerIndexAdapterFactory(
        "counting-mem", [](const ScalarConfig&) -> std::shared_ptr<IIndexAdapter> {
            return std::make_shared<CountingMemoryIndexAdapter>();
        });
    EXPECT_TRUE(hasIndexAdapterFactory("counting-mem"));

    CountingMemoryIndexAdapter::puts = 0;
    auto tmp = makeTmpDir("custom");
    auto http = std::make_shared<MockPlatformHttp>();

    MediaCacheConfig config;
    config.basePath = tmp.string();
    config.http = http;
    config.indexAdapterType = "counting-mem";
    auto cache = std::make_unique<MediaCache>(config);

    std::vector<uint8_t> data = {1, 2, 3, 4, 5};
    std::string key = cache->put("https://cdn.example.com/a.bin", data.data(), data.size());
    EXPECT_TRUE(cache->has(key));

    cache.reset();  // flush
    EXPECT_GT(CountingMemoryIndexAdapter::puts.load(), 0);
    fs::remove_all(tmp);
}

#ifdef MEDIACACHE_SQLITE_EXAMPLE

// ─── Example SQLite adapters via the factory directly ───────────────────────

class SqliteAdapterDirectTest : public ::testing::Test {
protected:
    fs::path tmp;
    void SetUp() override {
        // The example's __attribute__((constructor)) already registered "sqlite".
        tmp = makeTmpDir("sqlite_direct");
    }
    void TearDown() override { fs::remove_all(tmp); }
};

TEST_F(SqliteAdapterDirectTest, IndexRoundTrip) {
    ScalarConfig cfg;
    cfg["basePath"] = tmp.string();
    auto idx = createIndexAdapterFromFactory("sqlite", cfg);
    ASSERT_NE(idx, nullptr);

    idx->putEntry("k1", R"({"key":"k1","v":1})");
    idx->putEntry("k2", R"({"key":"k2","v":2})");
    auto r1 = idx->getEntry("k1");
    ASSERT_TRUE(r1.has_value());
    EXPECT_NE(r1->find("\"v\":1"), std::string::npos);

    int seen = 0;
    idx->iterate([&](std::string_view k, std::string_view) { (void)k; ++seen; });
    EXPECT_EQ(seen, 2);

    idx->removeEntry("k1");
    EXPECT_FALSE(idx->getEntry("k1").has_value());

    idx->putMeta(R"({"lastActiveAt":123})");
    auto m = idx->getMeta();
    ASSERT_TRUE(m.has_value());
    EXPECT_NE(m->find("123"), std::string::npos);

    EXPECT_TRUE(idx->caps().atomic);
}

TEST_F(SqliteAdapterDirectTest, StorageRoundTripSparseAndSegments) {
    ScalarConfig cfg;
    cfg["basePath"] = tmp.string();
    auto st = createStorageAdapterFromFactory("sqlite", cfg);
    ASSERT_NE(st, nullptr);

    // Sparse-style key with a gap (zero-extension) then an overwrite.
    std::vector<uint8_t> a = {1, 2, 3, 4};
    st->writeAt("vid", 0, a.data(), a.size());
    std::vector<uint8_t> b = {9, 9};
    st->writeAt("vid", 8, b.data(), b.size());  // gap [4,8) zero-filled
    EXPECT_EQ(st->size("vid"), 10);

    uint8_t buf[10] = {0};
    EXPECT_EQ(st->readAt("vid", 0, 10, buf), 10);
    EXPECT_EQ(buf[0], 1);
    EXPECT_EQ(buf[3], 4);
    EXPECT_EQ(buf[4], 0);  // gap
    EXPECT_EQ(buf[8], 9);

    // Segmented-style physical keys are just independent rows.
    std::vector<uint8_t> s0 = {7, 7, 7};
    st->writeAt("vid#seg0", 0, s0.data(), s0.size());
    EXPECT_EQ(st->size("vid#seg0"), 3);

    EXPECT_EQ(st->totalBytes(), 13);  // 10 + 3

    st->remove("vid");
    EXPECT_EQ(st->size("vid"), -1);
    EXPECT_EQ(st->readAt("vid", 0, 4, buf), -1);
    EXPECT_EQ(st->totalBytes(), 3);

    EXPECT_FALSE(st->caps().mmap);
}

// ─── End-to-end MediaCache on SQLite (both surfaces) ─────────────────────────

// End-to-end: a download caches its bytes + index record through the SQLite
// backends, both survive a process restart, and the index is loaded back from
// the SQLite file on reopen. Storage durability is asserted by reading the
// bytes straight back out of the persisted data.sqlite (independent of the
// separate, pre-existing coverage-rehydration-on-restart path, which behaves
// identically on the filesystem default).
TEST(SqliteMediaCacheTest, GetCachesThroughSqliteAndPersists) {
    auto tmp = makeTmpDir("sqlite_e2e");
    auto http = std::make_shared<MockPlatformHttp>();

    std::string url = "https://cdn.example.com/movie.bin";
    std::vector<uint8_t> body = {11, 22, 33, 44, 55, 66, 77, 88};
    {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = body;
        resp.headers["content-length"] = std::to_string(body.size());
        http->setResponse(url, resp);
    }

    auto makeConfig = [&]() {
        MediaCacheConfig config;
        config.basePath = tmp.string();
        config.http = http;
        config.indexAdapterType = "sqlite";
        config.storageAdapterType = "sqlite";
        return config;
    };

    std::string key;
    {
        auto cache = std::make_unique<MediaCache>(makeConfig());
        auto r = cache->get(url);  // downloads through the mock + caches via SQLite
        ASSERT_TRUE(r.error.empty()) << r.error;
        key = r.key;
        ASSERT_TRUE(cache->has(key));
        auto bytes = cache->readBlocking(key, 0, 8, std::chrono::milliseconds(2000));
        ASSERT_TRUE(bytes.has_value());
        ASSERT_EQ(bytes->size(), 8u);
        EXPECT_EQ((*bytes)[0], 11);
        EXPECT_EQ((*bytes)[7], 88);
        cache.reset();  // flush index + close DBs
    }

    // The on-disk SQLite files must exist after a clean shutdown.
    EXPECT_TRUE(fs::exists(tmp / "index.sqlite"));
    EXPECT_TRUE(fs::exists(tmp / "data.sqlite"));

    // Index durability: the entry record is loaded back from index.sqlite.
    {
        auto cache = std::make_unique<MediaCache>(makeConfig());
        EXPECT_TRUE(cache->has(key));
        auto meta = cache->getMetadata(key);
        ASSERT_TRUE(meta.has_value());
        EXPECT_EQ(meta->totalSize, 8);
    }

    // Storage durability: the bytes are still in data.sqlite (sparse key == the
    // cache key, written at offset 0 by the full-body download).
    {
        ScalarConfig cfg;
        cfg["basePath"] = tmp.string();
        auto st = createStorageAdapterFromFactory("sqlite", cfg);
        ASSERT_NE(st, nullptr);
        EXPECT_EQ(st->size(key), 8);
        uint8_t buf[8] = {0};
        EXPECT_EQ(st->readAt(key, 0, 8, buf), 8);
        EXPECT_EQ(buf[0], 11);
        EXPECT_EQ(buf[7], 88);
    }

    fs::remove_all(tmp);
}

// ─── C ABI: select SQLite by type name + JSON scalar config ─────────────────

TEST(SqliteCapiTest, CreateWithSqliteAdaptersAndRoundTrip) {
    auto tmp = makeTmpDir("sqlite_capi");
    mc_config_t cfg;
    std::memset(&cfg, 0, sizeof(cfg));
    std::string base = tmp.string();
    cfg.base_path = base.c_str();
    cfg.default_ttl = MC_TTL_UNSET;
    cfg.index_adapter_type = "sqlite";
    cfg.storage_adapter_type = "sqlite";
    cfg.storage_adapter_config_json = "{\"someParam\":1}";  // flattened, ignored by sqlite

    mc_cache_t cache = mc_create(&cfg);
    ASSERT_NE(cache, nullptr);

    std::vector<uint8_t> data(64);
    for (size_t i = 0; i < data.size(); ++i) data[i] = static_cast<uint8_t>(i);
    mc_composite_write_member(cache, "vid", "seg0", data.data(),
                              static_cast<int64_t>(data.size()), MC_TTL_UNSET);
    EXPECT_EQ(mc_composite_has_member(cache, "vid", "seg0"), 1);

    std::vector<uint8_t> buf(64);
    int n = mc_composite_read_member(cache, "vid", "seg0", buf.data(), buf.size());
    ASSERT_EQ(n, 64);
    EXPECT_EQ(buf, data);

    mc_destroy(cache);
    EXPECT_TRUE(fs::exists(tmp / "index.sqlite"));
    EXPECT_TRUE(fs::exists(tmp / "data.sqlite"));
    fs::remove_all(tmp);
}

TEST(SqliteCapiTest, UnknownAdapterTypeReturnsNull) {
    auto tmp = makeTmpDir("capi_unknown");
    mc_config_t cfg;
    std::memset(&cfg, 0, sizeof(cfg));
    std::string base = tmp.string();
    cfg.base_path = base.c_str();
    cfg.default_ttl = MC_TTL_UNSET;
    cfg.index_adapter_type = "definitely-not-registered";
    EXPECT_EQ(mc_create(&cfg), nullptr);
    fs::remove_all(tmp);
}

#endif  // MEDIACACHE_SQLITE_EXAMPLE
