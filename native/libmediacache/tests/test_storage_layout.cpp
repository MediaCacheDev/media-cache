// Layout-aware RangeStore tests — exercise the three on-disk shapes
// (`Mirror`, `Flat`, `Hashed`) and pin the path-derivation invariants.
//
// The path-shape contract has to agree with the JS-side helpers in
// `packages/media-cache/src/cache-key.ts` (mirrorPath/flatPath/hashedPath)
// so adapters built on libmediacache and the Node FS adapter produce
// byte-for-byte identical on-disk trees for the same `(layout, key,
// filename)` triple. The unit tests below pin the C++ side; the JS side
// is pinned in `packages/media-cache/src/__tests__/storage-layout.test.ts`.

#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/range_store.h>
#include <filesystem>
#include <numeric>
#include <regex>

namespace fs = std::filesystem;
using namespace mediacache;

class StorageLayoutTest : public ::testing::Test {
protected:
    fs::path tmp_;

    void SetUp() override {
        tmp_ = fs::temp_directory_path() /
               ("mc_layout_test_" + std::to_string(::testing::UnitTest::GetInstance()
                                                      ->current_test_info()->name() == nullptr
                                                  ? 0 : (uint64_t)reinterpret_cast<uintptr_t>(this)));
        fs::remove_all(tmp_);
        fs::create_directories(tmp_);
    }
    void TearDown() override { fs::remove_all(tmp_); }

    static std::vector<uint8_t> bytes(size_t n, uint8_t v = 0xAB) {
        return std::vector<uint8_t>(n, v);
    }
};

// ─── Mirror layout ─────────────────────────────────────────────────────────

TEST_F(StorageLayoutTest, Mirror_PreservesUrlHierarchyAsFolders) {
    RangeStore store(tmp_, StorageLayout::Mirror);
    store.setFilename("https://cdn.example.com/team1/img.png", "img.png");

    auto data = bytes(64);
    store.writeRange("https://cdn.example.com/team1/img.png", 0, data.data(), data.size());

    fs::path expected = tmp_ / "cdn.example.com" / "team1" / "img.png";
    EXPECT_TRUE(fs::exists(expected)) << "expected " << expected;
    EXPECT_TRUE(fs::is_regular_file(expected));
    EXPECT_EQ(fs::file_size(expected), data.size());
}

TEST_F(StorageLayoutTest, Mirror_NoSetFilename_UsesUrlBasename) {
    // Without setFilename(), Mirror layout falls back to the URL's last
    // segment as the file name — matching the JS Node adapter and avoiding
    // the file-vs-folder collision that synthetic `data.bin` would create
    // when the user later renames via setFilename.
    RangeStore store(tmp_, StorageLayout::Mirror);
    auto data = bytes(8);
    store.writeRange("https://cdn.com/img.png", 0, data.data(), data.size());

    EXPECT_TRUE(fs::exists(tmp_ / "cdn.com" / "img.png"));
}

TEST_F(StorageLayoutTest, Mirror_SetFilenameDifferentFromUrl_ReplacesBasename) {
    // When the explicit filename differs from the URL basename, the URL's
    // last segment is REPLACED rather than turned into a folder. This
    // keeps setFilename() a simple file-to-file rename instead of a file-
    // to-directory swap.
    RangeStore store(tmp_, StorageLayout::Mirror);
    auto data = bytes(8);
    store.writeRange("https://cdn.com/team/img.png", 0, data.data(), data.size());
    store.setFilename("https://cdn.com/team/img.png", "renamed.png");

    EXPECT_FALSE(fs::exists(tmp_ / "cdn.com" / "team" / "img.png"));
    EXPECT_TRUE(fs::exists(tmp_ / "cdn.com" / "team" / "renamed.png"));
}

TEST_F(StorageLayoutTest, Mirror_SiblingKeysClusterUnderSharedFolder) {
    // The directly-observable user benefit of mirror layout: entries
    // sharing a URL prefix sit next to each other on disk.
    RangeStore store(tmp_, StorageLayout::Mirror);
    auto data = bytes(8);
    store.writeRange("https://cdn.com/team/a.png", 0, data.data(), data.size());
    store.writeRange("https://cdn.com/team/b.png", 0, data.data(), data.size());

    auto sibling = tmp_ / "cdn.com" / "team";
    int regularFiles = 0;
    for (auto& e : fs::directory_iterator(sibling)) {
        if (e.is_regular_file()) regularFiles++;
    }
    EXPECT_EQ(regularFiles, 2);
}

// ─── Flat layout ───────────────────────────────────────────────────────────

TEST_F(StorageLayoutTest, Flat_AllEntriesShareTheRootDirectory) {
    RangeStore store(tmp_, StorageLayout::Flat);
    store.setFilename("k1", "a.bin");
    store.setFilename("k2", "b.bin");

    auto data = bytes(4);
    store.writeRange("k1", 0, data.data(), data.size());
    store.writeRange("k2", 0, data.data(), data.size());

    EXPECT_TRUE(fs::exists(tmp_ / "a.bin"));
    EXPECT_TRUE(fs::exists(tmp_ / "b.bin"));
}

TEST_F(StorageLayoutTest, Flat_NoSetFilename_UsesPerKeyHashFallback) {
    // No setFilename() and Flat layout means we'd collide on the synthetic
    // default. The store mints a deterministic per-key fallback name
    // (`<hash>.bin`) so distinct keys still get distinct files.
    RangeStore store(tmp_, StorageLayout::Flat);
    auto data1 = bytes(4, 0x10);
    auto data2 = bytes(4, 0x20);
    store.writeRange("k1", 0, data1.data(), data1.size());
    store.writeRange("k2", 0, data2.data(), data2.size());

    auto r1 = store.readRange("k1", 0, 4);
    auto r2 = store.readRange("k2", 0, 4);
    ASSERT_TRUE(r1.has_value());
    ASSERT_TRUE(r2.has_value());
    EXPECT_EQ(*r1, data1);
    EXPECT_EQ(*r2, data2);
}

// ─── Hashed layout (legacy default) ────────────────────────────────────────

TEST_F(StorageLayoutTest, Hashed_WritesIntoOpaquePerKeyDir) {
    RangeStore store(tmp_, StorageLayout::Hashed);
    store.setFilename("https://cdn.com/img.png", "img.png");

    auto data = bytes(16);
    store.writeRange("https://cdn.com/img.png", 0, data.data(), data.size());

    int dirs = 0;
    fs::path hashedDir;
    for (auto& e : fs::directory_iterator(tmp_)) {
        if (e.is_directory() && e.path().filename().string()[0] != '.') {
            dirs++;
            hashedDir = e.path();
        }
    }
    EXPECT_EQ(dirs, 1);
    EXPECT_TRUE(std::regex_match(hashedDir.filename().string(), std::regex("^[0-9a-f]{16}$")));
    EXPECT_TRUE(fs::exists(hashedDir / "img.png"));
}

TEST_F(StorageLayoutTest, Hashed_TwoKeysProduceTwoDirs) {
    RangeStore store(tmp_, StorageLayout::Hashed);
    auto data = bytes(4);
    store.writeRange("k1", 0, data.data(), data.size());
    store.writeRange("k2", 0, data.data(), data.size());

    int dirs = 0;
    for (auto& e : fs::directory_iterator(tmp_)) {
        if (e.is_directory() && e.path().filename().string()[0] != '.') dirs++;
    }
    EXPECT_EQ(dirs, 2);
}

// ─── Cross-layout invariants ───────────────────────────────────────────────

TEST_F(StorageLayoutTest, Mirror_IndexLivesInDedicatedDotIndexFolder) {
    // Mirror's data path depends on the filename, but the index path must
    // NOT — otherwise loadIndex() couldn't find an entry whose filename
    // hasn't been loaded yet (chicken-and-egg). The store routes both
    // Mirror and Flat indexes to `<base>/.index/<hashKey>.json` so
    // discovery is deterministic from the key alone.
    RangeStore store(tmp_, StorageLayout::Mirror);
    store.setFilename("https://cdn.com/img.png", "img.png");
    auto data = bytes(8);
    store.writeRange("https://cdn.com/img.png", 0, data.data(), data.size());
    store.persistIndex("https://cdn.com/img.png");

    EXPECT_TRUE(fs::is_directory(tmp_ / ".index"));
    int idxFiles = 0;
    for (auto& e : fs::directory_iterator(tmp_ / ".index")) {
        if (e.is_regular_file()) idxFiles++;
    }
    EXPECT_EQ(idxFiles, 1);
}

// Custom (non-URL) cacheKey: the user passes
// `cacheKey: "assets/images/hero.jpg"` and expects real folders on disk.
// Mirror layout treats `/` as a path separator regardless of whether the
// key originated as a URL — slashes always become directory boundaries.
TEST_F(StorageLayoutTest, Mirror_CustomCacheKey_SlashesBecomeFolders) {
    RangeStore store(tmp_, StorageLayout::Mirror);
    auto data = bytes(8);
    store.writeRange("assets/images/hero.jpg", 0, data.data(), data.size());

    EXPECT_TRUE(fs::exists(tmp_ / "assets" / "images" / "hero.jpg"));
    EXPECT_TRUE(fs::is_regular_file(tmp_ / "assets" / "images" / "hero.jpg"));
}

TEST_F(StorageLayoutTest, Mirror_CustomCacheKey_FilenameOverrideReplacesLeaf) {
    // Same custom key, but caller pins an explicit filename — the leaf
    // segment ("hero.jpg") is REPLACED by the filename rather than turned
    // into a parent folder, matching the URL-shaped-key behaviour.
    RangeStore store(tmp_, StorageLayout::Mirror);
    store.setFilename("assets/images/hero.jpg", "thumb.jpg");
    auto data = bytes(8);
    store.writeRange("assets/images/hero.jpg", 0, data.data(), data.size());

    EXPECT_FALSE(fs::exists(tmp_ / "assets" / "images" / "hero.jpg"));
    EXPECT_TRUE(fs::exists(tmp_ / "assets" / "images" / "thumb.jpg"));
}

TEST_F(StorageLayoutTest, Mirror_DeleteAllOnlyRemovesOwnFiles) {
    // deleteAll for Mirror must not nuke sibling entries that happen to
    // share a parent directory with the deleted key.
    RangeStore store(tmp_, StorageLayout::Mirror);
    auto data = bytes(4);
    store.writeRange("https://cdn.com/team/a.png", 0, data.data(), data.size());
    store.writeRange("https://cdn.com/team/b.png", 0, data.data(), data.size());

    store.deleteAll("https://cdn.com/team/a.png");

    EXPECT_FALSE(fs::exists(tmp_ / "cdn.com" / "team" / "a.png"));
    EXPECT_TRUE(fs::exists(tmp_ / "cdn.com" / "team" / "b.png"));
}
