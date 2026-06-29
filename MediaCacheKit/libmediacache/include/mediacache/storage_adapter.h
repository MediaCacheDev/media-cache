#pragma once
#include "scalar_config.h"
#include <cstdint>
#include <cstddef>
#include <string>
#include <string_view>
#include <optional>
#include <memory>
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
 * The default — no adapter injected — keeps RangeStore's inline filesystem I/O
 * (mmap zero-copy reads, `rename(2)` installs), so existing behaviour is
 * unchanged. {@link FilesystemStorageAdapter} exposes that same FS behaviour
 * through this interface as a worked example / explicit opt-in.
 */
struct IStorageAdapter {
    virtual ~IStorageAdapter() = default;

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
