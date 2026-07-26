#pragma once
#include "scalar_config.h"
#include "logging.h"
#include <cstdint>
#include <cstddef>
#include <string>
#include <string_view>
#include <optional>
#include <memory>
#include <functional>
#include <filesystem>

namespace mediacache {

/**
 * Host-swappable raw-bytes backend (design §7.1 / §11.2).
 *
 * `RangeStore` keeps ALL the valuable logic — `RangeMap` coverage, sparse vs
 * segmented bookkeeping, missing-range math, assembly — and derives an
 * already-namespaced *physical key* per object: sparse → `<key>`, segmented →
 * `<key>#seg<N>`. The adapter never sees a `RangeMap`; it is a dumb random-
 * access blob store keyed by that physical key. A custom backend therefore
 * implements four methods (plus optional fast paths) instead of re-deriving
 * range maps.
 *
 * The default backend is {@link FilesystemStorageAdapter}: `RangeStore` always
 * holds an `IStorageAdapter` (never null — same model as `CacheIndex` +
 * `IIndexAdapter`), and constructs the FS one when the host injects nothing. It
 * advertises `caps{mmap, installFile}` so the zero-copy mmap read path and the
 * `rename(2)` install fast path are preserved — behaviour is byte-for-byte the
 * pre-adapter inline code, just routed through the interface. A custom backend
 * (SQLite, encrypted KV, …) replaces it wholesale via config.
 */
struct IStorageAdapter {
    virtual ~IStorageAdapter() = default;

    /**
     * Optionally receives the owning cache's logger. Adapters are built by the
     * app and handed to the cache, so they cannot ask for one; the cache offers
     * it here instead. Default no-op, so an adapter written before this existed
     * — or used standalone — is unaffected and stays silent.
     */
    virtual void attachLog(const log::Logger&) {}

    /// Random-access write of `n` bytes at byte offset `off` within object `key`.
    virtual void writeAt(std::string_view key, int64_t off, const uint8_t* data, size_t n) = 0;
    /// Random-access read of up to `len` bytes at `off` into `dst`. Returns the
    /// number of bytes read, or -1 on a miss (object/offset absent).
    virtual int64_t readAt(std::string_view key, int64_t off, int64_t len, uint8_t* dst) = 0;
    /// Byte size of object `key`, or -1 if absent.
    virtual int64_t size(std::string_view key) = 0;
    /// Remove object `key` (no-op if absent).
    virtual void remove(std::string_view key) = 0;
    /// Total bytes across every object — drives the disk/budget accounting.
    virtual int64_t totalBytes() = 0;

    /// Capability flags — the core degrades gracefully when false (§9.4/§11.2).
    struct Caps {
        bool mmap = false;         ///< zero-copy mmap of a whole object (FS only)
        bool installFile = false;  ///< adopt an on-disk file via rename(2) (FS only)
    };
    virtual Caps caps() const { return {}; }

    // ── OPTIONAL fast paths (only honoured when the matching cap is set) ──

    /// Filesystem path of object `key` for zero-copy mmap / direct file serving
    /// (only meaningful when `caps().mmap`). nullopt → the caller reads via
    /// `readAt` and/or materialises a temp file. Absent objects return nullopt.
    virtual std::optional<std::filesystem::path> filePath(std::string_view /*key*/) {
        return std::nullopt;
    }

    /// Adopt an existing on-disk file as object `key` via rename(2)/copy (only
    /// when `caps().installFile`). Returns the installed byte size, or -1 to
    /// signal the caller should fall back to read-source + `writeAt`.
    virtual int64_t installFile(std::string_view /*key*/,
                                const std::filesystem::path& /*srcPath*/,
                                bool /*move*/) {
        return -1;
    }
};

/**
 * Default filesystem storage adapter — the byte-surface mirror of
 * {@link FilesystemIndexAdapter}. Reproduces RangeStore's former inline
 * filesystem I/O (mmap zero-copy reads via `filePath`, `rename(2)` installs)
 * exactly, so injecting nothing keeps behaviour identical.
 *
 * It is a *dumb blob store keyed by a physical key*; the layout / filename /
 * segmentation *policy* stays in `RangeStore`, which supplies a `PathResolver`
 * mapping a physical key (`<key>` sparse, `<key>#seg<N>` segmented) to the
 * on-disk path. This keeps the one place that knows the Mirror/Flat/Hashed
 * layout (and the filename→path rule shared with the index/metadata sidecars)
 * in `RangeStore`, while the byte mechanics live here behind the interface.
 */
class FilesystemStorageAdapter : public IStorageAdapter {
public:
    /// Maps a physical object key to its on-disk path. Returns nullopt only when
    /// the key is unresolvable (never existence-checked — see `filePath`).
    using PathResolver =
        std::function<std::optional<std::filesystem::path>(std::string_view physKey)>;

    /// @param resolver physical-key → path policy (owned by the caller's closure)
    /// @param baseDir  storage root, used only for `totalBytes()` accounting
    FilesystemStorageAdapter(PathResolver resolver, std::filesystem::path baseDir);

    void writeAt(std::string_view key, int64_t off, const uint8_t* data, size_t n) override;
    int64_t readAt(std::string_view key, int64_t off, int64_t len, uint8_t* dst) override;
    int64_t size(std::string_view key) override;
    void remove(std::string_view key) override;
    int64_t totalBytes() override;
    Caps caps() const override { return Caps{/*mmap=*/true, /*installFile=*/true}; }
    std::optional<std::filesystem::path> filePath(std::string_view key) override;
    int64_t installFile(std::string_view key, const std::filesystem::path& srcPath,
                        bool move) override;
    void attachLog(const log::Logger& log) override { log_ = log; }

private:
    std::string relativePath(const std::filesystem::path& path) const;

    log::Logger log_;
    PathResolver resolve_;
    std::filesystem::path baseDir_;
};

// ─── Custom storage-adapter factory registry ────────────────────────────────
//
// Identical mechanism to the index-adapter / eviction-policy / cache-plugin
// registries: register a factory by type name at library-load and select it by
// type name + `ScalarConfig` from the host language.
using StorageAdapterFactory = std::shared_ptr<IStorageAdapter> (*)(const ScalarConfig& config);

void registerStorageAdapterFactory(const std::string& typeName, StorageAdapterFactory factory);
std::shared_ptr<IStorageAdapter> createStorageAdapterFromFactory(const std::string& typeName,
                                                                 const ScalarConfig& config = {});
bool hasStorageAdapterFactory(const std::string& typeName);

}  // namespace mediacache
