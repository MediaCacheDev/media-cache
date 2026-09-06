// Scratch benchmark: footprint and cold-load cost of the index layouts.
// Not part of the build — compiled ad hoc against libmediacache.a. See
// docs/native-index-load-and-sqlite-design.md for the numbers it produced.
#include <mediacache/cache_index.h>

#include <chrono>
#include <cstdio>
#include <filesystem>
#include <string>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

CacheEntry makeEntry(int i) {
    CacheEntry e;
    e.key = "https://cdn.example.com/media/asset-" + std::to_string(i) + "/master.mp4";
    e.url = e.key;
    e.totalSize = 12'345'678;
    e.cachedBytes = 12'345'678;
    e.cachedPercent = 100.0;
    e.createdAt = 1'700'000'000'000 + i;
    e.lastAccessedAt = 1'700'000'900'000 + i;
    e.complete = true;
    e.etag = "\"abcdef0123456789-" + std::to_string(i) + "\"";
    e.lastModified = "Wed, 21 Oct 2015 07:28:00 GMT";
    e.tags = {"video", "hero", "tier-" + std::to_string(i % 4)};
    e.accessCount = i % 97;
    e.score = 0.5 + (i % 13) / 26.0;
    return e;
}

struct Usage {
    int files = 0;
    uintmax_t logical = 0;
    uintmax_t allocated = 0;
};

Usage measure(const fs::path& dir) {
    Usage u;
    std::error_code ec;
    for (auto it = fs::recursive_directory_iterator(dir, ec);
         !ec && it != fs::recursive_directory_iterator(); it.increment(ec)) {
        if (it->is_directory()) continue;
        ++u.files;
        const auto size = fs::file_size(it->path(), ec);
        if (ec) {
            ec.clear();
            continue;
        }
        u.logical += size;
        // Round to the 4 KiB block the filesystem actually charges for. This is
        // the whole point of the exercise: the logical total is not the bill.
        u.allocated += ((size + 4095) / 4096) * 4096;
    }
    return u;
}

void report(const char* label, const fs::path& dir, int64_t loadMs) {
    const Usage u = measure(dir);
    std::printf("%-34s %7d %10.2f MB %10.2f MB %7lld ms\n", label, u.files,
                u.logical / 1048576.0, u.allocated / 1048576.0,
                static_cast<long long>(loadMs));
}

int64_t coldLoadMs(const std::string& indexPath) {
    const auto t0 = std::chrono::steady_clock::now();
    CacheIndex idx(indexPath);
    idx.load();
    const auto t1 = std::chrono::steady_clock::now();
    if (idx.getAll().empty()) std::printf("  (warning: loaded nothing)\n");
    return std::chrono::duration_cast<std::chrono::milliseconds>(t1 - t0).count();
}

}  // namespace

int main(int argc, char** argv) {
    const int n = argc > 1 ? std::atoi(argv[1]) : 10'000;
    const fs::path root = fs::temp_directory_path() / "mc_bench_index_layout";

    std::printf("%d entries\n", n);
    std::printf("%-34s %7s %13s %13s %10s\n", "layout", "files", "logical", "allocated",
                "cold load");

    // ── Historical: one file per entry, no pack ────────────────────────────
    {
        const fs::path dir = root / "per-entry";
        fs::remove_all(dir);
        fs::create_directories(dir);
        const std::string indexPath = (dir / "index.json").string();
        {
            CacheIndex idx(indexPath);
            IndexCoherenceConfig coh;
            coh.shared = true;  // withholds replaceAll, so nothing packs
            idx.setCoherenceConfig(coh);
            for (int i = 0; i < n; ++i) idx.put(makeEntry(i));
            idx.persist();
        }
        report("per-entry files (historical)", dir, coldLoadMs(indexPath));
    }

    // ── Shipped: pack, empty tail ──────────────────────────────────────────
    {
        const fs::path dir = root / "packed";
        fs::remove_all(dir);
        fs::create_directories(dir);
        const std::string indexPath = (dir / "index.json").string();
        {
            CacheIndex idx(indexPath);
            for (int i = 0; i < n; ++i) idx.put(makeEntry(i));
            idx.persist();
        }
        report("pack, empty tail (shipped)", dir, coldLoadMs(indexPath));
    }

    // ── Shipped, mid-session: pack plus a tail of changes ──────────────────
    {
        const fs::path dir = root / "packed-tail";
        fs::remove_all(dir);
        fs::create_directories(dir);
        const std::string indexPath = (dir / "index.json").string();
        {
            CacheIndex idx(indexPath);
            IndexPersistConfig cfg;
            cfg.mode = IndexPersistMode::Through;
            for (int i = 0; i < n; ++i) idx.put(makeEntry(i));
            idx.persist();
            idx.setPersistConfig(cfg);
            for (int i = 0; i < 500; ++i) {
                CacheEntry e = makeEntry(i);
                e.accessCount += 1;
                idx.put(e);
                idx.schedulePersist();
            }
        }
        report("pack + 500-record tail", dir, coldLoadMs(indexPath));
    }

    fs::remove_all(root);
    return 0;
}
