// Implementation of the example SQLite storage + index adapters.
//
// Mirrors demo_plugins.cpp / demo_eviction_policies.cpp: it depends only on the
// public libmediacache headers (storage_adapter.h + index_adapter.h +
// scalar_config.h) plus a SQLite amalgamation, and is meant to be dropped into a
// tester app's native build target. This is exactly the code a downstream
// developer writes to provide their own "sqlite" backend (design §11.4/§11.6) -
// the cache core ships without it.
//
// ┌─ COPYING THIS INTO A REAL APP? ────────────────────────────────────────────┐
// │ You need ONLY: the two adapter classes + the openDb/helpers + the           │
// │ `__attribute__((constructor)) registerSqliteExampleAdapters()` registration.│
// │ Everything tagged "TEST-ONLY" below - the `sqlite_adapters_example.h`        │
// │ include, the `g_indexCreated`/`g_storageCreated`/`g_loaded` counters, and    │
// │ the whole `extern "C"` block at the bottom - exists purely so the e2e tests  │
// │ can assert the adapter was exercised. Delete all of it in production.        │
// └─────────────────────────────────────────────────────────────────────────────┘

#include "sqlite_adapters_example.h"  // TEST-ONLY (declares the counter C API)

// Same conditional-include pattern as demo_plugins.cpp - see the comment there
// for the full rationale (iOS xcframework framework-qualified headers vs Android
// NDK / desktop source build). Pulls in `IStorageAdapter` / `IIndexAdapter` +
// the factory registries + `ScalarConfig` helpers.
#if __has_include(<CMediaCache/mediacache/storage_adapter.h>)
#   include <CMediaCache/mediacache/storage_adapter.h>
#   include <CMediaCache/mediacache/index_adapter.h>
#else
#   include <mediacache/storage_adapter.h>
#   include <mediacache/index_adapter.h>
#endif

#include "sqlite3.h"

#include <atomic>
#include <chrono>
#include <cstring>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

namespace sqlite_example {
namespace {

// TEST-ONLY: instrumentation so tests can prove the "sqlite" factories ran.
// Not needed by the adapters themselves - drop these in a real app.
std::atomic<int> g_indexCreated{0};
std::atomic<int> g_storageCreated{0};

sqlite3* openDb(const std::string& path) {
    sqlite3* db = nullptr;
    if (sqlite3_open(path.c_str(), &db) != SQLITE_OK) {
        if (db) sqlite3_close(db);
        return nullptr;
    }
    // WAL + a busy timeout: one connection guarded by the adapter's own mutex
    // and the core's index/range locks, so this is plenty (design §11.8).
    sqlite3_busy_timeout(db, 5000);
    sqlite3_exec(db, "PRAGMA journal_mode=WAL;", nullptr, nullptr, nullptr);
    sqlite3_exec(db, "PRAGMA synchronous=NORMAL;", nullptr, nullptr, nullptr);
    return db;
}

void bindText(sqlite3_stmt* st, int idx, std::string_view s) {
    sqlite3_bind_text(st, idx, s.data(), static_cast<int>(s.size()), SQLITE_TRANSIENT);
}
std::string columnText(sqlite3_stmt* st, int col) {
    const char* t = reinterpret_cast<const char*>(sqlite3_column_text(st, col));
    int n = sqlite3_column_bytes(st, col);
    return std::string(t ? t : "", n);
}

// ─── SqliteIndexAdapter - the well-suited half (one row per entry) ──────────

class SqliteIndexAdapter final : public mediacache::IIndexAdapter {
public:
    explicit SqliteIndexAdapter(const std::string& dbPath) {
        db_ = openDb(dbPath);
        if (db_) {
            sqlite3_exec(
                db_,
                // One row per entry (opaque core-serialized record) + one row per
                // composite chunk keyed [parent,id] (tier-2 granularChunks): a
                // segment write touches a single chunk row instead of rewriting
                // the parent's whole packed record.
                //
                // The VIRTUAL generated columns expose the handful of fields the
                // tier-3 eviction query (evictionCandidates, below) sorts and
                // filters on - extracted from the core-owned record JSON at read
                // time, so the write path stays a single opaque upsert with zero
                // parsing. A real app that expects large indexes would mark them
                // STORED and index them; VIRTUAL keeps the example simple.
                "CREATE TABLE IF NOT EXISTS entries("
                "  cache_key TEXT PRIMARY KEY, record TEXT NOT NULL,"
                "  lastAccessedAt INTEGER GENERATED ALWAYS AS"
                "    (json_extract(record,'$.lastAccessedAt')) VIRTUAL,"
                "  accessCount INTEGER GENERATED ALWAYS AS"
                "    (json_extract(record,'$.accessCount')) VIRTUAL,"
                "  score REAL GENERATED ALWAYS AS"
                "    (json_extract(record,'$.score')) VIRTUAL,"
                "  pinned INTEGER GENERATED ALWAYS AS"
                "    (coalesce(json_extract(record,'$.pinned'),0)) VIRTUAL,"
                "  expiresAt INTEGER GENERATED ALWAYS AS"
                "    (coalesce(json_extract(record,'$.expiresAt'),0)) VIRTUAL,"
                "  parent_cache_key TEXT GENERATED ALWAYS AS"
                "    (json_extract(record,'$.parentCacheKey')) VIRTUAL"
                ") WITHOUT ROWID;"
                "CREATE TABLE IF NOT EXISTS chunks("
                "  parent TEXT NOT NULL, id TEXT NOT NULL, record TEXT NOT NULL,"
                "  PRIMARY KEY(parent, id)) WITHOUT ROWID;"
                "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);",
                nullptr, nullptr, nullptr);
        }
    }
    ~SqliteIndexAdapter() override {
        if (db_) sqlite3_close(db_);
    }

    std::optional<std::string> getEntry(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return std::nullopt;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "SELECT record FROM entries WHERE cache_key=?1;", -1, &st, nullptr);
        bindText(st, 1, cacheKey);
        std::optional<std::string> out;
        if (sqlite3_step(st) == SQLITE_ROW) out = columnText(st, 0);
        sqlite3_finalize(st);
        return out;
    }

    void putEntry(std::string_view cacheKey, std::string_view recordJson) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_,
            "INSERT INTO entries(cache_key,record) VALUES(?1,?2) "
            "ON CONFLICT(cache_key) DO UPDATE SET record=excluded.record;",
            -1, &st, nullptr);
        bindText(st, 1, cacheKey);
        bindText(st, 2, recordJson);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }

    void removeEntry(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "DELETE FROM entries WHERE cache_key=?1;", -1, &st, nullptr);
        bindText(st, 1, cacheKey);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }

    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "SELECT cache_key,record FROM entries;", -1, &st, nullptr);
        while (sqlite3_step(st) == SQLITE_ROW) {
            const char* k = reinterpret_cast<const char*>(sqlite3_column_text(st, 0));
            int kn = sqlite3_column_bytes(st, 0);
            const char* r = reinterpret_cast<const char*>(sqlite3_column_text(st, 1));
            int rn = sqlite3_column_bytes(st, 1);
            fn(std::string_view(k ? k : "", kn),
               std::string_view(r ? r : "", rn));
        }
        sqlite3_finalize(st);
    }

    std::optional<std::string> getMeta() override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return std::nullopt;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "SELECT v FROM meta WHERE k='meta';", -1, &st, nullptr);
        std::optional<std::string> out;
        if (sqlite3_step(st) == SQLITE_ROW) out = columnText(st, 0);
        sqlite3_finalize(st);
        return out;
    }

    void putMeta(std::string_view json) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_,
            "INSERT INTO meta(k,v) VALUES('meta',?1) "
            "ON CONFLICT(k) DO UPDATE SET v=excluded.v;",
            -1, &st, nullptr);
        bindText(st, 1, json);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }

    // ── Tier 2 (granularChunks) - per-chunk rows keyed [parent,id] ─────────
    // The core routes composite chunk tables here when caps().granularChunks is
    // set, so a 1000-segment video is 1000 small chunk rows updated one-at-a-time
    // instead of one ever-growing parent record rewritten on every segment.

    void putChunk(std::string_view parent, std::string_view id,
                  std::string_view chunkJson) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_,
            "INSERT INTO chunks(parent,id,record) VALUES(?1,?2,?3) "
            "ON CONFLICT(parent,id) DO UPDATE SET record=excluded.record;",
            -1, &st, nullptr);
        bindText(st, 1, parent);
        bindText(st, 2, id);
        bindText(st, 3, chunkJson);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }

    void removeChunk(std::string_view parent, std::string_view id) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "DELETE FROM chunks WHERE parent=?1 AND id=?2;", -1, &st, nullptr);
        bindText(st, 1, parent);
        bindText(st, 2, id);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }

    void removeChunks(std::string_view parent) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "DELETE FROM chunks WHERE parent=?1;", -1, &st, nullptr);
        bindText(st, 1, parent);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }

    void iterateChunks(
        const std::function<void(std::string_view, std::string_view, std::string_view)>& fn) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "SELECT parent,id,record FROM chunks;", -1, &st, nullptr);
        while (sqlite3_step(st) == SQLITE_ROW) {
            const char* p = reinterpret_cast<const char*>(sqlite3_column_text(st, 0));
            int pn = sqlite3_column_bytes(st, 0);
            const char* i = reinterpret_cast<const char*>(sqlite3_column_text(st, 1));
            int in = sqlite3_column_bytes(st, 1);
            const char* r = reinterpret_cast<const char*>(sqlite3_column_text(st, 2));
            int rn = sqlite3_column_bytes(st, 2);
            fn(std::string_view(p ? p : "", pn),
               std::string_view(i ? i : "", in),
               std::string_view(r ? r : "", rn));
        }
        sqlite3_finalize(st);
    }

    // ── Tier 3 (query) - backend-computed eviction candidates ──────────────
    // The reference implementation of tier-3 query pushdown
    // (tier3-query-pushdown-design.md §5.5): the core flushes its dirty keys
    // before every call, so ranking over these rows is ranking over current
    // state. `orderBy` maps onto the generated columns above; the derived
    // `decayRank` (§2.3) is the log-domain identity of the decay policy's
    // effectiveScore ordering - ln(score) + λ·lastAccessedAt ascending, with
    // score <= 0 rows first. Unrecognised `orderBy` returns {} so the core
    // falls back to its in-memory ranking (forward-compatible).
    //
    // NOTE: ln() needs SQLite's math functions (compile the amalgamation with
    // SQLITE_ENABLE_MATH_FUNCTIONS, as the gated test build does).
    std::vector<std::string> evictionCandidates(
        const mediacache::IndexQueryDescriptor& descriptor, int count,
        const mediacache::IndexEvictionFilters& filters) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return {};

        std::string orderExpr;
        if (descriptor.orderBy == "lastAccessedAt" ||
            descriptor.orderBy == "accessCount") {
            orderExpr = descriptor.orderBy;
        } else if (descriptor.orderBy == "decayRank") {
            orderExpr =
                "CASE WHEN score <= 0 THEN -1e308 "
                "ELSE ln(score) + :lambda * lastAccessedAt END";
        } else {
            return {};  // unknown ordering → core falls back to in-memory
        }

        // v1 ranks top-level rows only (§2.5); chunk candidates never push down.
        std::string sql =
            "SELECT cache_key FROM entries "
            "WHERE (parent_cache_key IS NULL OR parent_cache_key = '')";
        if (filters.excludePinned) sql += " AND pinned = 0";
        if (filters.notExpired)
            sql += " AND (expiresAt <= 0 OR expiresAt > :now)";
        sql += " ORDER BY " + orderExpr;
        sql += descriptor.ascending ? " ASC" : " DESC";
        sql += " LIMIT :count;";

        sqlite3_stmt* st = nullptr;
        if (sqlite3_prepare_v2(db_, sql.c_str(), -1, &st, nullptr) != SQLITE_OK) {
            sqlite3_finalize(st);
            return {};
        }
        if (int idx = sqlite3_bind_parameter_index(st, ":count"))
            sqlite3_bind_int(st, idx, count);
        if (int idx = sqlite3_bind_parameter_index(st, ":lambda"))
            sqlite3_bind_double(
                st, idx, mediacache::configDouble(descriptor.params, "lambda", 0.0));
        if (int idx = sqlite3_bind_parameter_index(st, ":now"))
            sqlite3_bind_int64(
                st, idx,
                std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::system_clock::now().time_since_epoch()).count());

        std::vector<std::string> cacheKeys;
        while (sqlite3_step(st) == SQLITE_ROW) cacheKeys.push_back(columnText(st, 0));
        sqlite3_finalize(st);
        return cacheKeys;
    }

    // granularChunks: real per-chunk rows (tier-2, above). query: tier-3
    // pushdown via the generated columns + evictionCandidates (above). `atomic`
    // advertises SQLite's `x=x+1`.
    Caps caps() const override { return Caps{/*granularChunks*/ true, /*query*/ true, /*atomic*/ true}; }

private:
    sqlite3* db_ = nullptr;
    std::mutex mu_;
};

// ─── SqliteStorageAdapter - the deliberately-forced half (bytes in a BLOB) ──

class SqliteStorageAdapter final : public mediacache::IStorageAdapter {
public:
    explicit SqliteStorageAdapter(const std::string& dbPath) {
        db_ = openDb(dbPath);
        if (db_) {
            sqlite3_exec(db_,
                "CREATE TABLE IF NOT EXISTS blobs(cache_key TEXT PRIMARY KEY, data BLOB NOT NULL) WITHOUT ROWID;",
                nullptr, nullptr, nullptr);
        }
    }
    ~SqliteStorageAdapter() override {
        if (db_) sqlite3_close(db_);
    }

    void writeAt(std::string_view cacheKey, int64_t off, const uint8_t* data, size_t n) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_ || !data || n == 0 || off < 0) return;
        // Read-modify-write the whole object BLOB (bounded by segment size in
        // the recommended Segmented mode). Zero-extend to cover gaps.
        std::vector<uint8_t> buf = loadBlob(cacheKey);
        int64_t need = off + static_cast<int64_t>(n);
        if (static_cast<int64_t>(buf.size()) < need) buf.resize(static_cast<size_t>(need), 0);
        std::memcpy(buf.data() + off, data, n);
        storeBlob(cacheKey, buf);
    }

    int64_t readAt(std::string_view cacheKey, int64_t off, int64_t len, uint8_t* dst) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_ || !dst || off < 0 || len <= 0) return -1;
        // substr() slices inside SQLite (1-based start). Absent row → -1.
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_,
            "SELECT substr(data, ?2, ?3) FROM blobs WHERE cache_key=?1;", -1, &st, nullptr);
        bindText(st, 1, cacheKey);
        sqlite3_bind_int64(st, 2, off + 1);
        sqlite3_bind_int64(st, 3, len);
        int64_t copied = -1;
        if (sqlite3_step(st) == SQLITE_ROW) {
            const void* blob = sqlite3_column_blob(st, 0);
            int bn = sqlite3_column_bytes(st, 0);
            if (bn > 0 && blob) std::memcpy(dst, blob, static_cast<size_t>(bn));
            copied = bn;  // may be 0 when off is at/after EOF
        }
        sqlite3_finalize(st);
        return copied;
    }

    int64_t size(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return -1;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "SELECT LENGTH(data) FROM blobs WHERE cache_key=?1;", -1, &st, nullptr);
        bindText(st, 1, cacheKey);
        int64_t out = -1;
        if (sqlite3_step(st) == SQLITE_ROW) out = sqlite3_column_int64(st, 0);
        sqlite3_finalize(st);
        return out;
    }

    void remove(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "DELETE FROM blobs WHERE cache_key=?1;", -1, &st, nullptr);
        bindText(st, 1, cacheKey);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }

    int64_t totalBytes() override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return 0;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "SELECT COALESCE(SUM(LENGTH(data)),0) FROM blobs;", -1, &st, nullptr);
        int64_t out = 0;
        if (sqlite3_step(st) == SQLITE_ROW) out = sqlite3_column_int64(st, 0);
        sqlite3_finalize(st);
        return out;
    }

    // No mmap / no rename(2): a SQLite-backed store loses zero-copy + install
    // fast paths (acceptable - §11.4). Every read goes through readAt; a get()
    // result has no file path, and hosts read its bytes through the cache.
    Caps caps() const override { return Caps{/*mmap*/ false, /*installFile*/ false}; }

private:
    std::vector<uint8_t> loadBlob(std::string_view cacheKey) {
        std::vector<uint8_t> out;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "SELECT data FROM blobs WHERE cache_key=?1;", -1, &st, nullptr);
        bindText(st, 1, cacheKey);
        if (sqlite3_step(st) == SQLITE_ROW) {
            const void* blob = sqlite3_column_blob(st, 0);
            int bn = sqlite3_column_bytes(st, 0);
            if (bn > 0 && blob) {
                const uint8_t* p = static_cast<const uint8_t*>(blob);
                out.assign(p, p + bn);
            }
        }
        sqlite3_finalize(st);
        return out;
    }
    void storeBlob(std::string_view cacheKey, const std::vector<uint8_t>& buf) {
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_,
            "INSERT INTO blobs(cache_key,data) VALUES(?1,?2) "
            "ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data;",
            -1, &st, nullptr);
        bindText(st, 1, cacheKey);
        sqlite3_bind_blob(st, 2, buf.empty() ? "" : reinterpret_cast<const char*>(buf.data()),
                          static_cast<int>(buf.size()), SQLITE_TRANSIENT);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }
    sqlite3* db_ = nullptr;
    std::mutex mu_;
};

// ─── Auto-registration ──────────────────────────────────────────────────────
//
// Same construction-time registration trick used by demo_plugins.cpp. Both
// factories root their db file at `<basePath>/index.sqlite` / `data.sqlite`
// (basePath is injected into the ScalarConfig by the core); a `path` override is
// honoured for hosts that want a custom location.

std::atomic<bool> g_loaded{false};  // TEST-ONLY (loaded-flag smoke check)

__attribute__((constructor))
void registerSqliteExampleAdapters() {
    mediacache::registerIndexAdapterFactory(
        "sqlite",
        [](const mediacache::ScalarConfig& cfg)
            -> std::shared_ptr<mediacache::IIndexAdapter> {
            g_indexCreated.fetch_add(1, std::memory_order_relaxed);  // TEST-ONLY
            std::string base = mediacache::configString(cfg, "basePath", ".");
            std::string path = mediacache::configString(cfg, "path", base + "/index.sqlite");
            return std::make_shared<SqliteIndexAdapter>(path);
        });

    mediacache::registerStorageAdapterFactory(
        "sqlite",
        [](const mediacache::ScalarConfig& cfg)
            -> std::shared_ptr<mediacache::IStorageAdapter> {
            g_storageCreated.fetch_add(1, std::memory_order_relaxed);  // TEST-ONLY
            std::string base = mediacache::configString(cfg, "basePath", ".");
            std::string path = mediacache::configString(cfg, "path", base + "/data.sqlite");
            return std::make_shared<SqliteStorageAdapter>(path);
        });

    g_loaded.store(true, std::memory_order_release);  // TEST-ONLY
}

}  // namespace
}  // namespace sqlite_example

// ─── TEST-ONLY: exported counter C API (called from host-language e2e tests) ──
//
// Delete this entire block (and the `sqlite_adapters_example.h` include + the
// `g_*` counters above) when copying the adapters into a real app - it exists
// only so tests can assert the "sqlite" factories were selected and ran.

extern "C" int mc_sqlite_example_loaded(void) {
    return sqlite_example::g_loaded.load(std::memory_order_acquire) ? 1 : 0;
}

extern "C" int mc_sqlite_example_index_created_count(void) {
    return sqlite_example::g_indexCreated.load(std::memory_order_relaxed);
}

extern "C" int mc_sqlite_example_storage_created_count(void) {
    return sqlite_example::g_storageCreated.load(std::memory_order_relaxed);
}

extern "C" void mc_sqlite_example_reset_counters(void) {
    sqlite_example::g_indexCreated.store(0, std::memory_order_relaxed);
    sqlite_example::g_storageCreated.store(0, std::memory_order_relaxed);
}
