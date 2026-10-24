// Storage and index adapters implemented in C (mediacache_ext.h).
//
// The conformance suites hold every adapter to one contract: the built-in
// filesystem adapters, the plain-C "c-memory" example, and that example behind
// a deferring vtable that completes each call on another thread, after the
// method has returned - the way a Dart `NativeCallable.listener` behaves. A C
// adapter is therefore checked against exactly what the core expects of a C++
// one. The rest covers the C API around them: registration, instances and
// their lifetimes, the host services, and how a host's failures surface.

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
#include <set>
#include <string>
#include <thread>
#include <vector>

#include <mediacache/ext_instances.h>
#include <mediacache/extension.h>
#include <mediacache/index_adapter.h>
#include <mediacache/mediacache.h>
#include <mediacache/storage_adapter.h>
#include <nlohmann/json.hpp>

#include "memory_adapters_example.h"

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

fs::path tmpDir(const std::string& tag) {
    auto p = fs::temp_directory_path() /
             ("mc_ext_" + tag + "_" +
              std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(p);
    return p;
}

std::string hexOf(std::string_view s) {
    static const char* digits = "0123456789abcdef";
    std::string out;
    for (unsigned char c : s) {
        out += digits[c >> 4];
        out += digits[c & 0xf];
    }
    return out.empty() ? "empty" : out;
}

mc_str_t str(std::string_view s) { return mc_str_t{s.data(), s.size()}; }

// ─── The c-memory example behind a deferring vtable ─────────────────────

struct Deferred {
    void* inner;
};

void* innerOf(void* self) { return static_cast<Deferred*>(self)->inner; }

template <typename Fn>
void later(Fn fn) {
    std::thread(std::move(fn)).detach();
}

const mc_storage_adapter_vtable_t& memStorage() { return *mc_memory_example_storage_vtable(); }
const mc_index_adapter_vtable_t& memIndex() { return *mc_memory_example_index_vtable(); }

mc_storage_adapter_vtable_t deferredStorageVtable() {
    mc_storage_adapter_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.flags = MC_EXT_DEFERS;
    vt.call_timeout_ms = 10'000;
    vt.destroy = [](void* self) {
        memStorage().destroy(innerOf(self));
        delete static_cast<Deferred*>(self);
    };
    vt.attach = [](void* self, const mc_ext_host_t* host) { memStorage().attach(innerOf(self), host); };
    vt.write_at = [](void* self, mc_str_t key, int64_t off, const uint8_t* data, size_t len,
                     mc_call_t* call) {
        later([=] { memStorage().write_at(innerOf(self), key, off, data, len, call); });
    };
    vt.read_at = [](void* self, mc_str_t key, int64_t off, uint8_t* dst, size_t len,
                    mc_call_t* call) {
        later([=] { memStorage().read_at(innerOf(self), key, off, dst, len, call); });
    };
    vt.remove = [](void* self, mc_str_t key, mc_call_t* call) {
        later([=] { memStorage().remove(innerOf(self), key, call); });
    };
    vt.size = [](void* self, mc_str_t key, mc_call_t* call) {
        later([=] { memStorage().size(innerOf(self), key, call); });
    };
    vt.total_bytes = [](void* self, mc_call_t* call) {
        later([=] { memStorage().total_bytes(innerOf(self), call); });
    };
    return vt;
}

mc_index_adapter_vtable_t deferredIndexVtable() {
    mc_index_adapter_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.flags = MC_EXT_DEFERS;
    vt.call_timeout_ms = 10'000;
    vt.caps = memIndex().caps;
    vt.destroy = [](void* self) {
        memIndex().destroy(innerOf(self));
        delete static_cast<Deferred*>(self);
    };
    vt.attach = [](void* self, const mc_ext_host_t* host) { memIndex().attach(innerOf(self), host); };
    vt.get_entry = [](void* self, mc_str_t key, mc_call_t* call) {
        later([=] { memIndex().get_entry(innerOf(self), key, call); });
    };
    vt.put_entry = [](void* self, mc_str_t key, mc_str_t record, mc_call_t* call) {
        later([=] { memIndex().put_entry(innerOf(self), key, record, call); });
    };
    vt.remove_entry = [](void* self, mc_str_t key, mc_call_t* call) {
        later([=] { memIndex().remove_entry(innerOf(self), key, call); });
    };
    vt.iterate = [](void* self, mc_call_t* call) {
        later([=] { memIndex().iterate(innerOf(self), call); });
    };
    vt.get_meta = [](void* self, mc_call_t* call) {
        later([=] { memIndex().get_meta(innerOf(self), call); });
    };
    vt.put_meta = [](void* self, mc_str_t json, mc_call_t* call) {
        later([=] { memIndex().put_meta(innerOf(self), json, call); });
    };
    vt.replace_all = [](void* self, const mc_str_t* keys, const mc_str_t* records, size_t n,
                        mc_call_t* call) {
        later([=] { memIndex().replace_all(innerOf(self), keys, records, n, call); });
    };
    vt.put_chunk = [](void* self, mc_str_t parent, mc_str_t id, mc_str_t record, mc_call_t* call) {
        later([=] { memIndex().put_chunk(innerOf(self), parent, id, record, call); });
    };
    vt.remove_chunk = [](void* self, mc_str_t parent, mc_str_t id, mc_call_t* call) {
        later([=] { memIndex().remove_chunk(innerOf(self), parent, id, call); });
    };
    vt.remove_chunks = [](void* self, mc_str_t parent, mc_call_t* call) {
        later([=] { memIndex().remove_chunks(innerOf(self), parent, call); });
    };
    vt.iterate_chunks = [](void* self, mc_call_t* call) {
        later([=] { memIndex().iterate_chunks(innerOf(self), call); });
    };
    return vt;
}

std::shared_ptr<IStorageAdapter> memoryStorage() {
    return ext::takeStorageAdapter(
        mc_storage_adapter_wrap(&memStorage(), mc_memory_example_storage_new()));
}

std::shared_ptr<IStorageAdapter> deferredStorage() {
    static const mc_storage_adapter_vtable_t vt = deferredStorageVtable();
    return ext::takeStorageAdapter(
        mc_storage_adapter_wrap(&vt, new Deferred{mc_memory_example_storage_new()}));
}

std::shared_ptr<IIndexAdapter> memoryIndex() {
    return ext::takeIndexAdapter(mc_index_adapter_wrap(&memIndex(), mc_memory_example_index_new()));
}

std::shared_ptr<IIndexAdapter> deferredIndex() {
    static const mc_index_adapter_vtable_t vt = deferredIndexVtable();
    return ext::takeIndexAdapter(
        mc_index_adapter_wrap(&vt, new Deferred{mc_memory_example_index_new()}));
}

// ─── Log capture ────────────────────────────────────────────────────────

struct Record {
    std::string event;
    std::map<std::string, std::string> fields;
};

struct Recorder {
    std::mutex mutex;
    std::vector<Record> records;

    static void callback(int, const char* event, const mc_log_field_t* fields, int count,
                         void* userData) {
        auto* self = static_cast<Recorder*>(userData);
        Record r;
        r.event = event != nullptr ? event : "";
        for (int i = 0; i < count; ++i) {
            const mc_log_field_t& f = fields[i];
            r.fields[f.key] = f.type == MC_FIELD_STR ? std::string(f.s) : std::to_string(f.i);
        }
        std::lock_guard<std::mutex> lock(self->mutex);
        self->records.push_back(std::move(r));
    }

    std::vector<Record> withEvent(const std::string& event) {
        std::lock_guard<std::mutex> lock(mutex);
        std::vector<Record> out;
        for (const auto& r : records) {
            if (r.event == event) out.push_back(r);
        }
        return out;
    }
};

}  // namespace

// ─── Storage conformance ────────────────────────────────────────────────

namespace {

struct StorageCase {
    const char* name;
    std::function<std::shared_ptr<IStorageAdapter>(const fs::path& dir)> make;
};

std::shared_ptr<IStorageAdapter> filesystemStorage(const fs::path& dir) {
    return std::make_shared<FilesystemStorageAdapter>(
        [dir](std::string_view key) -> std::optional<fs::path> { return dir / hexOf(key); }, dir);
}

}  // namespace

class StorageConformance : public ::testing::TestWithParam<StorageCase> {
protected:
    void SetUp() override {
        dir_ = tmpDir("storage");
        adapter_ = GetParam().make(dir_);
        ASSERT_NE(adapter_, nullptr);
    }
    void TearDown() override {
        adapter_.reset();
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }

    void write(std::string_view key, int64_t off, const std::string& bytes) {
        adapter_->writeAt(key, off, reinterpret_cast<const uint8_t*>(bytes.data()), bytes.size());
    }

    // What a read returns, as a string, or "<miss>".
    std::string read(std::string_view key, int64_t off, int64_t len) {
        std::string buf(static_cast<size_t>(len), '\xff');
        const int64_t n = adapter_->readAt(key, off, len, reinterpret_cast<uint8_t*>(buf.data()));
        if (n < 0) return "<miss>";
        buf.resize(static_cast<size_t>(n));
        return buf;
    }

    fs::path dir_;
    std::shared_ptr<IStorageAdapter> adapter_;
};

TEST_P(StorageConformance, WriteThenReadRoundTrips) {
    write("k", 0, "hello world");
    EXPECT_EQ(read("k", 0, 11), "hello world");
    EXPECT_EQ(read("k", 6, 5), "world");
}

TEST_P(StorageConformance, WritingPastTheEndLeavesAZeroGap) {
    write("k", 0, "ab");
    write("k", 6, "yz");
    EXPECT_EQ(read("k", 0, 8), std::string("ab\0\0\0\0yz", 8));
}

TEST_P(StorageConformance, AnOverwriteReplacesOnlyItsRange) {
    write("k", 0, "0123456789");
    write("k", 3, "abc");
    EXPECT_EQ(read("k", 0, 10), "012abc6789");
}

TEST_P(StorageConformance, AReadRunningPastTheEndIsShort) {
    write("k", 0, "0123456789");
    EXPECT_EQ(read("k", 7, 10), "789");
    EXPECT_EQ(read("k", 10, 4), "");
    EXPECT_EQ(read("k", 20, 4), "");
}

TEST_P(StorageConformance, AMissingObjectIsAMiss) {
    EXPECT_EQ(read("never-written", 0, 4), "<miss>");
    EXPECT_EQ(adapter_->size("never-written"), -1);
}

TEST_P(StorageConformance, SizeIsTheHighestByteWritten) {
    write("k", 0, "abc");
    write("k", 10, "z");
    EXPECT_EQ(adapter_->size("k"), 11);
}

TEST_P(StorageConformance, RemoveForgetsTheObjectAndToleratesAbsence) {
    write("k", 0, "abc");
    adapter_->remove("k");
    EXPECT_EQ(read("k", 0, 3), "<miss>");
    EXPECT_EQ(adapter_->size("k"), -1);
    adapter_->remove("k");
    adapter_->remove("never-written");
}

TEST_P(StorageConformance, KeysAreExactAndIndependent) {
    const std::vector<std::string> keys = {"a", "ab", "a#seg0", "a#seg1", "dir/a", "ü/ñ", " "};
    for (size_t i = 0; i < keys.size(); ++i) write(keys[i], 0, "value-" + std::to_string(i));
    for (size_t i = 0; i < keys.size(); ++i) {
        EXPECT_EQ(read(keys[i], 0, 7), "value-" + std::to_string(i)) << keys[i];
    }
    adapter_->remove("a");
    EXPECT_EQ(read("a", 0, 7), "<miss>");
    EXPECT_EQ(read("ab", 0, 7), "value-1");
}

TEST_P(StorageConformance, ConcurrentWritesToDistinctKeys) {
    constexpr int kThreads = 6;
    constexpr int kChunks = 32;
    std::vector<std::thread> threads;
    for (int t = 0; t < kThreads; ++t) {
        threads.emplace_back([this, t] {
            const std::string key = "thread-" + std::to_string(t);
            for (int c = 0; c < kChunks; ++c) write(key, c * 4, std::string(4, static_cast<char>('a' + t)));
        });
    }
    for (auto& thread : threads) thread.join();
    for (int t = 0; t < kThreads; ++t) {
        EXPECT_EQ(read("thread-" + std::to_string(t), 0, kChunks * 4),
                  std::string(kChunks * 4, static_cast<char>('a' + t)));
    }
}

INSTANTIATE_TEST_SUITE_P(
    Adapters, StorageConformance,
    ::testing::Values(StorageCase{"Filesystem", filesystemStorage},
                      StorageCase{"CMemory", [](const fs::path&) { return memoryStorage(); }},
                      StorageCase{"CMemoryDeferred", [](const fs::path&) { return deferredStorage(); }}),
    [](const ::testing::TestParamInfo<StorageCase>& info) { return std::string(info.param.name); });

// ─── Index conformance ──────────────────────────────────────────────────

namespace {

struct IndexCase {
    const char* name;
    std::function<std::shared_ptr<IIndexAdapter>(const fs::path& dir)> make;
};

std::shared_ptr<IIndexAdapter> filesystemIndex(const fs::path& dir) {
    return std::make_shared<FilesystemIndexAdapter>((dir / "index.json").string());
}

// Records carry their key, as the core's do, because an adapter may report an
// empty key from `iterate` and leave the core to read it from the record.
std::string recordFor(const std::string& key, const std::string& value) {
    return "{\"cacheKey\":\"" + key + "\",\"v\":\"" + value + "\"}";
}

}  // namespace

class IndexConformance : public ::testing::TestWithParam<IndexCase> {
protected:
    void SetUp() override {
        dir_ = tmpDir("index");
        adapter_ = GetParam().make(dir_);
        ASSERT_NE(adapter_, nullptr);
    }
    void TearDown() override {
        adapter_.reset();
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }

    // Every record `iterate` yields, checking each comes with its own key or
    // with none.
    std::multiset<std::string> iterated() {
        std::multiset<std::string> records;
        adapter_->iterate([&](std::string_view key, std::string_view record) {
            if (!key.empty()) {
                EXPECT_NE(record.find("\"cacheKey\":\"" + std::string(key) + "\""), std::string_view::npos)
                    << "key " << key << " came with another key's record";
            }
            records.emplace(record);
        });
        return records;
    }

    fs::path dir_;
    std::shared_ptr<IIndexAdapter> adapter_;
};

TEST_P(IndexConformance, AMissingEntryIsAbsent) {
    EXPECT_FALSE(adapter_->getEntry("never-written").has_value());
}

TEST_P(IndexConformance, PutGetAndReplace) {
    adapter_->putEntry("k", recordFor("k", "1"));
    EXPECT_EQ(adapter_->getEntry("k"), recordFor("k", "1"));
    adapter_->putEntry("k", recordFor("k", "2"));
    EXPECT_EQ(adapter_->getEntry("k"), recordFor("k", "2"));
}

TEST_P(IndexConformance, RemoveForgetsTheEntryAndToleratesAbsence) {
    adapter_->putEntry("k", recordFor("k", "1"));
    adapter_->removeEntry("k");
    EXPECT_FALSE(adapter_->getEntry("k").has_value());
    adapter_->removeEntry("k");
    adapter_->removeEntry("never-written");
}

TEST_P(IndexConformance, IterateVisitsEveryRecordOnce) {
    for (const char* key : {"a", "b", "dir/c"}) adapter_->putEntry(key, recordFor(key, "x"));
    adapter_->putEntry("b", recordFor("b", "y"));
    adapter_->removeEntry("a");
    EXPECT_EQ(iterated(), (std::multiset<std::string>{recordFor("b", "y"), recordFor("dir/c", "x")}));
}

TEST_P(IndexConformance, MetaIsAbsentUntilWritten) {
    EXPECT_FALSE(adapter_->getMeta().has_value());
    adapter_->putMeta("{\"format\":1}");
    EXPECT_EQ(adapter_->getMeta(), "{\"format\":1}");
}

TEST_P(IndexConformance, ReplaceAllKeepsExactlyTheGivenSet) {
    for (const char* key : {"a", "b", "c"}) adapter_->putEntry(key, recordFor(key, "old"));
    adapter_->replaceAll({{"b", recordFor("b", "new")}, {"d", recordFor("d", "new")}});
    EXPECT_FALSE(adapter_->getEntry("a").has_value());
    EXPECT_FALSE(adapter_->getEntry("c").has_value());
    EXPECT_EQ(adapter_->getEntry("b"), recordFor("b", "new"));
    EXPECT_EQ(iterated(), (std::multiset<std::string>{recordFor("b", "new"), recordFor("d", "new")}));
}

TEST_P(IndexConformance, ChunkRowsWhenGranular) {
    if (!adapter_->caps().granularChunks) GTEST_SKIP() << "no granular-chunks tier";
    adapter_->putChunk("p1", "seg0", "{\"o\":0}");
    adapter_->putChunk("p1", "seg1", "{\"o\":1}");
    adapter_->putChunk("p2", "seg0", "{\"o\":9}");
    adapter_->putChunk("p1", "seg1", "{\"o\":2}");

    auto chunks = [this] {
        std::set<std::string> out;
        adapter_->iterateChunks([&](std::string_view p, std::string_view id, std::string_view r) {
            out.insert(std::string(p) + "|" + std::string(id) + "|" + std::string(r));
        });
        return out;
    };
    EXPECT_EQ(chunks(), (std::set<std::string>{"p1|seg0|{\"o\":0}", "p1|seg1|{\"o\":2}",
                                               "p2|seg0|{\"o\":9}"}));
    adapter_->removeChunk("p1", "seg0");
    adapter_->removeChunk("p1", "absent");
    EXPECT_EQ(chunks(), (std::set<std::string>{"p1|seg1|{\"o\":2}", "p2|seg0|{\"o\":9}"}));
    adapter_->removeChunks("p1");
    EXPECT_EQ(chunks(), (std::set<std::string>{"p2|seg0|{\"o\":9}"}));
}

INSTANTIATE_TEST_SUITE_P(
    Adapters, IndexConformance,
    ::testing::Values(IndexCase{"Filesystem", filesystemIndex},
                      IndexCase{"CMemory", [](const fs::path&) { return memoryIndex(); }},
                      IndexCase{"CMemoryDeferred", [](const fs::path&) { return deferredIndex(); }}),
    [](const ::testing::TestParamInfo<IndexCase>& info) { return std::string(info.param.name); });

// ─── A whole cache over C adapters ──────────────────────────────────────

namespace {

class CacheOverCAdapters : public ::testing::Test {
protected:
    void SetUp() override {
        ASSERT_EQ(mc_memory_example_register(), 0);
        dir_ = tmpDir("cache");
        base_ = dir_.string();
        liveBefore_ = mc_memory_example_live_instances();
        mc_config_init(&config_);
        config_.base_path = base_.c_str();
    }
    void TearDown() override {
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }

    // Puts a body, reads it back through the cache, then destroys the cache.
    void roundTrip() {
        mc_cache_t cache = mc_create(&config_);
        ASSERT_NE(cache, nullptr) << mc_last_error();
        const std::string body = "the body of the entry";
        char key[256] = {};
        ASSERT_EQ(mc_put(cache, "https://cdn.example.com/a.bin",
                         reinterpret_cast<const uint8_t*>(body.data()),
                         static_cast<int64_t>(body.size()), nullptr, key, sizeof key),
                  0)
            << mc_last_error();
        EXPECT_EQ(mc_has(cache, key), 1);
        std::string out(body.size(), '\0');
        EXPECT_EQ(mc_read_blocking(cache, key, 0, static_cast<int64_t>(body.size()),
                                   reinterpret_cast<uint8_t*>(out.data()), out.size()),
                  static_cast<int>(body.size()))
            << mc_last_error();
        EXPECT_EQ(out, body);
        mc_destroy(cache);
        EXPECT_EQ(mc_memory_example_live_instances(), liveBefore_) << "destroy did not run";
    }

    fs::path dir_;
    std::string base_;
    int liveBefore_ = 0;
    mc_config_t config_{};
};

}  // namespace

TEST_F(CacheOverCAdapters, SelectedByRegisteredTypeName) {
    config_.storage_adapter_type = "c-memory";
    config_.index_adapter_type = "c-memory";
    roundTrip();
}

TEST_F(CacheOverCAdapters, PassedAsInstances) {
    config_.storage_adapter = mc_storage_adapter_wrap(&memStorage(), mc_memory_example_storage_new());
    config_.index_adapter = mc_index_adapter_wrap(&memIndex(), mc_memory_example_index_new());
    roundTrip();
}

TEST_F(CacheOverCAdapters, PassedAsDeferringInstances) {
    static const mc_storage_adapter_vtable_t storage = deferredStorageVtable();
    static const mc_index_adapter_vtable_t index = deferredIndexVtable();
    config_.storage_adapter =
        mc_storage_adapter_wrap(&storage, new Deferred{mc_memory_example_storage_new()});
    config_.index_adapter = mc_index_adapter_wrap(&index, new Deferred{mc_memory_example_index_new()});
    roundTrip();
}

TEST_F(CacheOverCAdapters, InstancesAreConsumedWhenCreateFails) {
    config_.storage_adapter = mc_storage_adapter_wrap(&memStorage(), mc_memory_example_storage_new());
    config_.index_adapter_type = "definitely-not-registered";
    EXPECT_EQ(mc_create(&config_), nullptr);
    EXPECT_EQ(mc_memory_example_live_instances(), liveBefore_);
}

TEST_F(CacheOverCAdapters, AnUnusedHandleCanBeReleased) {
    mc_storage_adapter_release(
        mc_storage_adapter_wrap(&memStorage(), mc_memory_example_storage_new()));
    mc_index_adapter_release(mc_index_adapter_wrap(&memIndex(), mc_memory_example_index_new()));
    mc_storage_adapter_release(nullptr);
    mc_index_adapter_release(nullptr);
    EXPECT_EQ(mc_memory_example_live_instances(), liveBefore_);
}

// ─── Registration ───────────────────────────────────────────────────────

namespace {

int createMemoryStorage(void*, const char*, void** out) {
    *out = mc_memory_example_storage_new();
    return 0;
}

int createMemoryIndex(void*, const char*, void** out) {
    *out = mc_memory_example_index_new();
    return 0;
}

std::string lastError() { return mc_last_error(); }

}  // namespace

TEST(ExtRegistration, RejectsAnUnusableStorageVtable) {
    auto expectRejected = [](const mc_storage_adapter_vtable_t* vt, const char* reason,
                             const char* name = "rejected", mc_ext_create_fn create = createMemoryStorage) {
        EXPECT_EQ(mc_register_storage_adapter(name, vt, create, nullptr, nullptr), -1) << reason;
        EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR) << reason;
        EXPECT_NE(lastError().find(reason), std::string::npos) << lastError();
    };
    mc_storage_adapter_vtable_t vt = memStorage();
    expectRejected(nullptr, "null-vtable");
    expectRejected(&vt, "empty-type-name", "");
    expectRejected(&vt, "null-create", "rejected", nullptr);

    vt.struct_size = offsetof(mc_storage_adapter_vtable_t, read_at);
    expectRejected(&vt, "struct-too-small");
    vt = memStorage();
    vt.flags = 0x80;
    expectRejected(&vt, "unknown-flags");
    vt = memStorage();
    vt.read_at = nullptr;
    expectRejected(&vt, "missing-method");
    EXPECT_NE(lastError().find("read_at"), std::string::npos);

    EXPECT_FALSE(hasStorageAdapterFactory("rejected"));
    vt = memStorage();
    vt.remove = nullptr;
    EXPECT_EQ(mc_storage_adapter_wrap(&vt, nullptr), nullptr);
}

TEST(ExtRegistration, RejectsAnIncompleteIndexTier) {
    mc_index_adapter_vtable_t vt = memIndex();
    vt.caps = 0x100;
    EXPECT_EQ(mc_index_adapter_wrap(&vt, nullptr), nullptr);
    EXPECT_NE(lastError().find("unknown-caps"), std::string::npos);

    vt = memIndex();
    vt.put_chunk = nullptr;
    EXPECT_EQ(mc_index_adapter_wrap(&vt, nullptr), nullptr);
    EXPECT_NE(lastError().find("incomplete-cap"), std::string::npos);
    EXPECT_NE(lastError().find("put_chunk"), std::string::npos);

    vt = memIndex();
    vt.caps = MC_INDEX_CAP_QUERY;
    EXPECT_EQ(mc_register_index_adapter("rejected", &vt, createMemoryIndex, nullptr, nullptr), -1);
    EXPECT_NE(lastError().find("eviction_candidates"), std::string::npos);

    vt = memIndex();
    vt.get_meta = nullptr;
    EXPECT_EQ(mc_index_adapter_wrap(&vt, nullptr), nullptr);
    EXPECT_NE(lastError().find("get_meta"), std::string::npos);
}

TEST(ExtRegistration, ARejectionIsLogged) {
    Recorder recorder;
    mc_set_log_callback(&Recorder::callback, &recorder);
    mc_set_log_level(MC_LOG_TRACE);
    mc_storage_adapter_vtable_t vt = memStorage();
    vt.write_at = nullptr;
    EXPECT_EQ(mc_register_storage_adapter("logged", &vt, createMemoryStorage, nullptr, nullptr), -1);
    mc_set_log_callback(nullptr, nullptr);
    mc_set_log_level(MC_LOG_WARN);

    const auto records = recorder.withEvent(MC_LOG_EVENT_EXTENSION_REGISTRATION_REJECTED);
    ASSERT_EQ(records.size(), 1u);
    EXPECT_EQ(records[0].fields.at("extensionKind"), "storage-adapter");
    EXPECT_EQ(records[0].fields.at("reason"), "missing-method");
    EXPECT_EQ(records[0].fields.at("typeName"), "logged");
    EXPECT_EQ(records[0].fields.at("message"), "write_at");
}

TEST(ExtRegistration, TheVtableIsCopiedSoItNeedNotOutliveRegistration) {
    auto vt = std::make_unique<mc_storage_adapter_vtable_t>(memStorage());
    mc_storage_adapter_t handle = mc_storage_adapter_wrap(vt.get(), mc_memory_example_storage_new());
    std::memset(vt.get(), 0, sizeof *vt);
    vt.reset();
    auto adapter = ext::takeStorageAdapter(handle);
    adapter->writeAt("k", 0, reinterpret_cast<const uint8_t*>("x"), 1);
    EXPECT_EQ(adapter->size("k"), 1);
}

TEST(ExtRegistration, MethodsPastAnOlderStructSizeAreAbsent) {
    mc_storage_adapter_vtable_t vt = memStorage();
    vt.struct_size = offsetof(mc_storage_adapter_vtable_t, size);
    auto adapter = ext::takeStorageAdapter(mc_storage_adapter_wrap(&vt, mc_memory_example_storage_new()));
    ASSERT_NE(adapter, nullptr);
    adapter->writeAt("k", 0, reinterpret_cast<const uint8_t*>("abc"), 3);
    EXPECT_EQ(adapter->size("k"), -1) << "size lies past struct_size, so it must not be called";
    EXPECT_EQ(adapter->totalBytes(), 0);
}

TEST(ExtRegistration, UnregisterReportsWhetherAnythingWasRemoved) {
    ASSERT_EQ(mc_register_index_adapter("ext-unregister", &memIndex(), createMemoryIndex, nullptr,
                                        nullptr),
              0);
    EXPECT_TRUE(hasIndexAdapterFactory("ext-unregister"));
    EXPECT_EQ(mc_unregister_index_adapter("ext-unregister"), 1);
    EXPECT_EQ(mc_unregister_index_adapter("ext-unregister"), 0);
    EXPECT_EQ(mc_unregister_index_adapter(nullptr), 0);
    EXPECT_EQ(mc_unregister_storage_adapter("filesystem"), 0) << "the built-in stays";
}

namespace {

struct Release {
    std::atomic<int> count{0};
    static void fn(void* data) { static_cast<Release*>(data)->count.fetch_add(1); }
};

struct CreateSpy {
    std::string configJson;
    int rc = 0;
    static int fn(void* data, const char* configJson, void** out) {
        auto* self = static_cast<CreateSpy*>(data);
        self->configJson = configJson;
        if (self->rc != 0) return self->rc;
        *out = mc_memory_example_storage_new();
        return 0;
    }
};

}  // namespace

TEST(ExtRegistration, FactoryDataIsReleasedOnceNothingCanUseIt) {
    const auto dir = tmpDir("release");
    const std::string base = dir.string();
    Release release;
    ASSERT_EQ(mc_register_storage_adapter("ext-release", &memStorage(), createMemoryStorage,
                                          &release, &Release::fn),
              0);
    mc_config_t config;
    mc_config_init(&config);
    config.base_path = base.c_str();
    config.storage_adapter_type = "ext-release";
    mc_cache_t cache = mc_create(&config);
    ASSERT_NE(cache, nullptr) << mc_last_error();

    EXPECT_EQ(mc_unregister_storage_adapter("ext-release"), 1);
    EXPECT_EQ(release.count.load(), 0) << "the cache's adapter still came from it";
    mc_destroy(cache);
    EXPECT_EQ(release.count.load(), 1);

    Release first;
    Release second;
    mc_register_storage_adapter("ext-replace", &memStorage(), createMemoryStorage, &first, &Release::fn);
    mc_register_storage_adapter("ext-replace", &memStorage(), createMemoryStorage, &second, &Release::fn);
    EXPECT_EQ(first.count.load(), 1) << "replacing a registration releases the old one";
    EXPECT_EQ(second.count.load(), 0);
    mc_unregister_storage_adapter("ext-replace");
    EXPECT_EQ(second.count.load(), 1);
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST(ExtRegistration, CreateReceivesTheScalarConfigWithBasePath) {
    const auto dir = tmpDir("config");
    const std::string base = dir.string();
    CreateSpy spy;
    ASSERT_EQ(mc_register_storage_adapter("ext-config", &memStorage(), &CreateSpy::fn, &spy, nullptr), 0);
    mc_config_t config;
    mc_config_init(&config);
    config.base_path = base.c_str();
    config.storage_adapter_type = "ext-config";
    config.storage_adapter_config_json = "{\"keyId\":\"k1\",\"rounds\":3,\"strict\":true}";
    mc_cache_t cache = mc_create(&config);
    ASSERT_NE(cache, nullptr) << mc_last_error();
    mc_destroy(cache);
    mc_unregister_storage_adapter("ext-config");

    const auto json = nlohmann::json::parse(spy.configJson);
    EXPECT_EQ(json.at("basePath"), base);
    EXPECT_EQ(json.at("keyId"), "k1");
    EXPECT_EQ(json.at("rounds"), 3);
    EXPECT_EQ(json.at("strict"), true);
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST(ExtRegistration, AFailingCreateFailsMcCreate) {
    const auto dir = tmpDir("create_fails");
    const std::string base = dir.string();
    CreateSpy spy;
    spy.rc = 7;
    ASSERT_EQ(mc_register_storage_adapter("ext-fails", &memStorage(), &CreateSpy::fn, &spy, nullptr), 0);
    mc_config_t config;
    mc_config_init(&config);
    config.base_path = base.c_str();
    config.storage_adapter_type = "ext-fails";
    EXPECT_EQ(mc_create(&config), nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_EXTENSION_FAILED);
    EXPECT_NE(lastError().find("storage-adapter \"ext-fails\" create failed (7)"), std::string::npos)
        << lastError();
    mc_unregister_storage_adapter("ext-fails");
    std::error_code ec;
    fs::remove_all(dir, ec);
}

// ─── Host services ──────────────────────────────────────────────────────

namespace {

std::atomic<const mc_ext_host_t*> g_attachedHost{nullptr};

mc_storage_adapter_vtable_t hostCapturingStorage() {
    mc_storage_adapter_vtable_t vt = memStorage();
    vt.attach = [](void* self, const mc_ext_host_t* host) {
        g_attachedHost = host;
        memStorage().attach(self, host);
    };
    return vt;
}

}  // namespace

TEST(ExtHost, LogsGoThroughTheOwningCache) {
    const auto dir = tmpDir("host_log");
    const std::string base = dir.string();
    Recorder recorder;
    const mc_storage_adapter_vtable_t vt = hostCapturingStorage();
    mc_config_t config;
    mc_config_init(&config);
    config.base_path = base.c_str();
    config.name = "host-test";
    config.log_callback = &Recorder::callback;
    config.log_user_data = &recorder;
    config.log_level = MC_LOG_TRACE;
    config.storage_adapter = mc_storage_adapter_wrap(&vt, mc_memory_example_storage_new());
    mc_cache_t cache = mc_create(&config);
    ASSERT_NE(cache, nullptr) << mc_last_error();
    const mc_ext_host_t* host = g_attachedHost.load();
    ASSERT_NE(host, nullptr);

    EXPECT_EQ(mc_ext_log_enabled(host, MC_LOG_DEBUG), 1);
    mc_log_field_t field{"cacheKey", MC_FIELD_STR, "k", 0, 0.0};
    mc_ext_log(host, MC_LOG_INFO, "example.adapter_said_hello", &field, 1);
    mc_destroy(cache);

    const auto records = recorder.withEvent("example.adapter_said_hello");
    ASSERT_EQ(records.size(), 1u);
    EXPECT_EQ(records[0].fields.at("cacheKey"), "k");
    EXPECT_EQ(records[0].fields.at("cacheId"), "host-test");
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST(ExtHost, ResolvesPathsThroughTheCacheLayout) {
    const auto dir = tmpDir("host_path");
    const std::string base = dir.string();
    const mc_storage_adapter_vtable_t vt = hostCapturingStorage();
    mc_config_t config;
    mc_config_init(&config);
    config.base_path = base.c_str();
    config.storage_adapter = mc_storage_adapter_wrap(&vt, mc_memory_example_storage_new());
    mc_cache_t cache = mc_create(&config);
    ASSERT_NE(cache, nullptr) << mc_last_error();
    const mc_ext_host_t* host = g_attachedHost.load();
    ASSERT_NE(host, nullptr);

    char path[1024] = {};
    const int64_t len = mc_ext_resolve_path(host, str("photos/cat.jpg"), path, sizeof path);
    ASSERT_GT(len, 0);
    EXPECT_EQ(static_cast<size_t>(len), std::strlen(path));
    EXPECT_EQ(std::string(path).rfind(base, 0), 0u) << path;

    char tiny[4] = {'x', 'x', 'x', 'x'};
    EXPECT_EQ(mc_ext_resolve_path(host, str("photos/cat.jpg"), tiny, sizeof tiny), len)
        << "a short buffer still learns the full length";
    EXPECT_EQ(std::strlen(tiny), 3u);
    mc_destroy(cache);

    EXPECT_EQ(mc_ext_resolve_path(nullptr, str("k"), path, sizeof path), -1);
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST(ExtHost, AnIndexHostHasNoPaths) {
    static const mc_ext_host_t* indexHost = nullptr;
    mc_index_adapter_vtable_t vt = memIndex();
    vt.attach = [](void* self, const mc_ext_host_t* host) {
        indexHost = host;
        memIndex().attach(self, host);
    };
    auto adapter = ext::takeIndexAdapter(mc_index_adapter_wrap(&vt, mc_memory_example_index_new()));
    ASSERT_NE(indexHost, nullptr);
    char path[64];
    EXPECT_EQ(mc_ext_resolve_path(indexHost, str("k"), path, sizeof path), -1);
}

// ─── How a host's failures surface ──────────────────────────────────────

TEST(ExtFailures, AnUnreadableBackendFailsReadsInsteadOfMissing) {
    const auto dir = tmpDir("unreadable");
    const std::string base = dir.string();
    mc_storage_adapter_vtable_t vt = memStorage();
    vt.read_at = [](void*, mc_str_t, int64_t, uint8_t*, size_t, mc_call_t* call) {
        mc_call_complete(call, MC_CALL_UNSUPPORTED);
    };
    mc_config_t config;
    mc_config_init(&config);
    config.base_path = base.c_str();
    config.storage_adapter = mc_storage_adapter_wrap(&vt, mc_memory_example_storage_new());
    mc_cache_t cache = mc_create(&config);
    ASSERT_NE(cache, nullptr) << mc_last_error();

    char key[256] = {};
    ASSERT_EQ(mc_put(cache, "https://cdn.example.com/w.bin", reinterpret_cast<const uint8_t*>("abcd"),
                     4, nullptr, key, sizeof key),
              0);
    EXPECT_EQ(mc_has(cache, key), 1);
    uint8_t buf[4];
    EXPECT_EQ(mc_read_blocking(cache, key, 0, 4, buf, sizeof buf), -1);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_STORAGE_UNREADABLE) << lastError();
    mc_destroy(cache);
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST(ExtFailures, AFailedCallCarriesTheHostsCode) {
    mc_storage_adapter_vtable_t vt = memStorage();
    vt.write_at = [](void*, mc_str_t, int64_t, const uint8_t*, size_t, mc_call_t* call) {
        mc_call_fail(call, MC_ERROR_STORAGE_ERROR, "disk full");
    };
    auto adapter = ext::takeStorageAdapter(mc_storage_adapter_wrap(&vt, mc_memory_example_storage_new()));
    try {
        adapter->writeAt("k", 0, reinterpret_cast<const uint8_t*>("x"), 1);
        FAIL() << "writeAt did not throw";
    } catch (const ExtensionError& e) {
        EXPECT_STREQ(e.code(), MC_ERROR_STORAGE_ERROR);
        EXPECT_STREQ(e.what(), "storage-adapter write_at: disk full");
    }
}

TEST(ExtFailures, MalformedResultsAreFailuresNotGarbage) {
    mc_storage_adapter_vtable_t storage = memStorage();
    storage.read_at = [](void*, mc_str_t, int64_t, uint8_t*, size_t len, mc_call_t* call) {
        mc_call_set_int(call, static_cast<int64_t>(len) + 1);
        mc_call_complete(call, MC_CALL_OK);
    };
    auto s = ext::takeStorageAdapter(mc_storage_adapter_wrap(&storage, mc_memory_example_storage_new()));
    uint8_t buf[4];
    EXPECT_THROW(s->readAt("k", 0, 4, buf), ExtensionError);

    mc_index_adapter_vtable_t index = memIndex();
    index.iterate = [](void*, mc_call_t* call) {
        mc_call_push_str(call, str("a key without its record"));
        mc_call_complete(call, MC_CALL_OK);
    };
    index.get_entry = [](void*, mc_str_t, mc_call_t* call) { mc_call_complete(call, MC_CALL_OK); };
    auto x = ext::takeIndexAdapter(mc_index_adapter_wrap(&index, mc_memory_example_index_new()));
    EXPECT_THROW(x->iterate([](std::string_view, std::string_view) {}), ExtensionError);
    EXPECT_THROW(x->getEntry("k"), ExtensionError);
}

TEST(ExtFailures, ADeferredCallThatNeverCompletesTimesOut) {
    static std::mutex mutex;
    static std::vector<mc_call_t*> pending;
    mc_storage_adapter_vtable_t vt = memStorage();
    vt.flags = MC_EXT_DEFERS;
    vt.call_timeout_ms = 50;
    vt.write_at = [](void*, mc_str_t, int64_t, const uint8_t*, size_t, mc_call_t* call) {
        std::lock_guard<std::mutex> lock(mutex);
        pending.push_back(call);
    };
    const int64_t callsBefore = ext::liveCalls();
    auto adapter = ext::takeStorageAdapter(mc_storage_adapter_wrap(&vt, mc_memory_example_storage_new()));
    try {
        adapter->writeAt("k", 0, reinterpret_cast<const uint8_t*>("x"), 1);
        FAIL() << "writeAt did not time out";
    } catch (const ExtensionError& e) {
        EXPECT_STREQ(e.code(), MC_ERROR_EXTENSION_TIMEOUT);
    }
    adapter.reset();

    std::lock_guard<std::mutex> lock(mutex);
    ASSERT_EQ(pending.size(), 1u);
    mc_call_complete(pending.front(), MC_CALL_OK);
    pending.clear();
    EXPECT_EQ(ext::liveCalls(), callsBefore);
}

TEST(ExtFailures, ReplaceAllFallsBackWhenTheHostDeclines) {
    mc_index_adapter_vtable_t vt = memIndex();
    vt.replace_all = [](void*, const mc_str_t*, const mc_str_t*, size_t, mc_call_t* call) {
        mc_call_complete(call, MC_CALL_UNSUPPORTED);
    };
    auto adapter = ext::takeIndexAdapter(mc_index_adapter_wrap(&vt, mc_memory_example_index_new()));
    adapter->putEntry("a", recordFor("a", "old"));
    adapter->replaceAll({{"b", recordFor("b", "new")}});
    EXPECT_FALSE(adapter->getEntry("a").has_value());
    EXPECT_EQ(adapter->getEntry("b"), recordFor("b", "new"));
}
