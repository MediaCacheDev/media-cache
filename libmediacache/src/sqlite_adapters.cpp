// Bundled SQLite reference backends (design §11.4) — a worked example of the
// IStorageAdapter / IIndexAdapter contracts and the "shortcut" hosts get for
// free via the type name "sqlite". Compiled only when MEDIACACHE_WITH_SQLITE is
// set (default ON); see CMakeLists.txt.
//
// - SqliteIndexAdapter  — the well-suited half: one row per entry, `putEntry`
//   touches a single row (no whole-index rewrite — the §9.6 amplification fix).
// - SqliteStorageAdapter — the deliberately-forced half (bytes in a BLOB
//   column). Natural in Segmented mode (one row per `<key>#seg<N>`); sparse
//   writes are read-modify-write (O(blob)). Proves the interface, not speed.

#include <mediacache/storage_adapter.h>
#include <mediacache/index_adapter.h>
#include <mediacache/sqlite_adapter.h>

// This TU is glob-compiled by some SDK build systems (e.g. the iOS SwiftPM
// target auto-includes every src/*.cpp) that don't vendor the amalgamation.
// Guarding the whole body keeps it a harmless no-op there; CMake defines the
// flag (default ON) so the core/tests still get the "sqlite" factory.
#ifdef MEDIACACHE_WITH_SQLITE

#include "sqlite3.h"

#include <cstring>
#include <mutex>
#include <string>
#include <vector>

namespace mediacache {
namespace {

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

// ─── SqliteIndexAdapter ─────────────────────────────────────────────────────

class SqliteIndexAdapter final : public IIndexAdapter {
public:
    explicit SqliteIndexAdapter(const std::string& dbPath) {
        db_ = openDb(dbPath);
        if (db_) {
            sqlite3_exec(
                db_,
                "CREATE TABLE IF NOT EXISTS entries("
                "  key TEXT PRIMARY KEY, record TEXT NOT NULL,"
                "  last_access INTEGER, size INTEGER) WITHOUT ROWID;"
                "CREATE INDEX IF NOT EXISTS entries_last_access ON entries(last_access);"
                "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);",
                nullptr, nullptr, nullptr);
        }
    }
    ~SqliteIndexAdapter() override {
        if (db_) sqlite3_close(db_);
    }

    std::optional<std::string> getEntry(std::string_view key) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return std::nullopt;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "SELECT record FROM entries WHERE key=?1;", -1, &st, nullptr);
        bindText(st, 1, key);
        std::optional<std::string> out;
        if (sqlite3_step(st) == SQLITE_ROW) out = columnText(st, 0);
        sqlite3_finalize(st);
        return out;
    }

    void putEntry(std::string_view key, std::string_view recordJson) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_,
            "INSERT INTO entries(key,record) VALUES(?1,?2) "
            "ON CONFLICT(key) DO UPDATE SET record=excluded.record;",
            -1, &st, nullptr);
        bindText(st, 1, key);
        bindText(st, 2, recordJson);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }

    void removeEntry(std::string_view key) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "DELETE FROM entries WHERE key=?1;", -1, &st, nullptr);
        bindText(st, 1, key);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }

    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "SELECT key,record FROM entries;", -1, &st, nullptr);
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

    // last_access/size columns are present + indexed for a future tier-3
    // `evictionCandidates` (ORDER BY last_access LIMIT n); query stays false
    // until that path is wired. `atomic` advertises SQLite's `x=x+1`.
    Caps caps() const override { return Caps{/*granularChunks*/ false, /*query*/ false, /*atomic*/ true}; }

private:
    static void bindText(sqlite3_stmt* st, int idx, std::string_view s) {
        sqlite3_bind_text(st, idx, s.data(), static_cast<int>(s.size()), SQLITE_TRANSIENT);
    }
    static std::string columnText(sqlite3_stmt* st, int col) {
        const char* t = reinterpret_cast<const char*>(sqlite3_column_text(st, col));
        int n = sqlite3_column_bytes(st, col);
        return std::string(t ? t : "", n);
    }
    sqlite3* db_ = nullptr;
    std::mutex mu_;
};

// ─── SqliteStorageAdapter ───────────────────────────────────────────────────

class SqliteStorageAdapter final : public IStorageAdapter {
public:
    explicit SqliteStorageAdapter(const std::string& dbPath) {
        db_ = openDb(dbPath);
        if (db_) {
            sqlite3_exec(db_,
                "CREATE TABLE IF NOT EXISTS blobs(key TEXT PRIMARY KEY, data BLOB NOT NULL) WITHOUT ROWID;",
                nullptr, nullptr, nullptr);
        }
    }
    ~SqliteStorageAdapter() override {
        if (db_) sqlite3_close(db_);
    }

    void writeAt(std::string_view key, int64_t off, const uint8_t* data, size_t n) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_ || !data || n == 0 || off < 0) return;
        // Read-modify-write the whole object BLOB (bounded by segment size in
        // the recommended Segmented mode). Zero-extend to cover gaps.
        std::vector<uint8_t> buf = loadBlob(key);
        int64_t need = off + static_cast<int64_t>(n);
        if (static_cast<int64_t>(buf.size()) < need) buf.resize(static_cast<size_t>(need), 0);
        std::memcpy(buf.data() + off, data, n);
        storeBlob(key, buf);
    }

    int64_t readAt(std::string_view key, int64_t off, int64_t len, uint8_t* dst) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_ || !dst || off < 0 || len <= 0) return -1;
        // substr() slices inside SQLite (1-based start). Absent row → -1.
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_,
            "SELECT substr(data, ?2, ?3) FROM blobs WHERE key=?1;", -1, &st, nullptr);
        bindText(st, 1, key);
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

    int64_t size(std::string_view key) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return -1;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "SELECT LENGTH(data) FROM blobs WHERE key=?1;", -1, &st, nullptr);
        bindText(st, 1, key);
        int64_t out = -1;
        if (sqlite3_step(st) == SQLITE_ROW) out = sqlite3_column_int64(st, 0);
        sqlite3_finalize(st);
        return out;
    }

    void remove(std::string_view key) override {
        std::lock_guard<std::mutex> lk(mu_);
        if (!db_) return;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "DELETE FROM blobs WHERE key=?1;", -1, &st, nullptr);
        bindText(st, 1, key);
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
    // fast paths (acceptable — §11.4). Reads go through readAt; assembleFile
    // materialises a temp file on the real filesystem when needed.
    Caps caps() const override { return Caps{/*mmap*/ false, /*installFile*/ false}; }

private:
    static void bindText(sqlite3_stmt* st, int idx, std::string_view s) {
        sqlite3_bind_text(st, idx, s.data(), static_cast<int>(s.size()), SQLITE_TRANSIENT);
    }
    std::vector<uint8_t> loadBlob(std::string_view key) {
        std::vector<uint8_t> out;
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_, "SELECT data FROM blobs WHERE key=?1;", -1, &st, nullptr);
        bindText(st, 1, key);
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
    void storeBlob(std::string_view key, const std::vector<uint8_t>& buf) {
        sqlite3_stmt* st = nullptr;
        sqlite3_prepare_v2(db_,
            "INSERT INTO blobs(key,data) VALUES(?1,?2) "
            "ON CONFLICT(key) DO UPDATE SET data=excluded.data;",
            -1, &st, nullptr);
        bindText(st, 1, key);
        sqlite3_bind_blob(st, 2, buf.empty() ? "" : reinterpret_cast<const char*>(buf.data()),
                          static_cast<int>(buf.size()), SQLITE_TRANSIENT);
        sqlite3_step(st);
        sqlite3_finalize(st);
    }
    sqlite3* db_ = nullptr;
    std::mutex mu_;
};

}  // namespace

void ensureSqliteAdaptersRegistered() {
    static bool done = [] {
        registerStorageAdapterFactory(
            "sqlite", [](const ScalarConfig& cfg) -> std::shared_ptr<IStorageAdapter> {
                std::string base = configString(cfg, "basePath", ".");
                std::string path = configString(cfg, "path", base + "/data.sqlite");
                return std::make_shared<SqliteStorageAdapter>(path);
            });
        registerIndexAdapterFactory(
            "sqlite", [](const ScalarConfig& cfg) -> std::shared_ptr<IIndexAdapter> {
                std::string base = configString(cfg, "basePath", ".");
                std::string path = configString(cfg, "path", base + "/index.sqlite");
                return std::make_shared<SqliteIndexAdapter>(path);
            });
        return true;
    }();
    (void)done;
}

}  // namespace mediacache

#else  // !MEDIACACHE_WITH_SQLITE

namespace mediacache {
// No-op when SQLite isn't compiled in: the "sqlite" type name simply stays
// unregistered, so MediaCache construction errors clearly per §11.4/§11.5.
void ensureSqliteAdaptersRegistered() {}
}  // namespace mediacache

#endif  // MEDIACACHE_WITH_SQLITE
