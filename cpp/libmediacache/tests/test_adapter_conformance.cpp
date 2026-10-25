// The contract every storage and index adapter is held to, run against the
// built-in filesystem adapters. A new C++ backend joins by adding a case.

#include <gtest/gtest.h>

#include <chrono>
#include <filesystem>
#include <functional>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include <mediacache/index_adapter.h>
#include <mediacache/storage_adapter.h>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

fs::path tmpDir(const std::string& tag) {
    auto p = fs::temp_directory_path() /
             ("mc_conformance_" + tag + "_" +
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
    ::testing::Values(StorageCase{"Filesystem", filesystemStorage}),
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
    ::testing::Values(IndexCase{"Filesystem", filesystemIndex}),
    [](const ::testing::TestParamInfo<IndexCase>& info) { return std::string(info.param.name); });
