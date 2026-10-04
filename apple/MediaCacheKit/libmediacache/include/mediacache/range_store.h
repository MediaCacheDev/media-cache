#pragma once
#include "range_map.h"
#include "logging.h"
#include "storage_adapter.h"
#include <string>
#include <optional>
#include <filesystem>
#include <unordered_map>
#include <memory>
#include <mutex>
#include <cstdint>

namespace mediacache {

/**
 * On-disk layout for cached entries inside the resolved cache root.
 *
 * Lives here (rather than `media_cache.h`) because `RangeStore` is the
 * lowest-level consumer; `MediaCacheConfig` then references it via the
 * normal include chain (`media_cache.h` -> `strategy_engine.h` ->
 * `download_manager.h` -> `range_store.h`).
 *
 * Mirrors the JS `StorageLayout` type in
 * `packages/media-cache/src/types.ts`:
 *
 * - `Mirror` (default) - sanitised cacheKey path segments become folders.
 *   `https://example.com/company/team/img.png` ->
 *   `<basePath>/example.com/company/team/img.png`. Inspectable; sibling
 *   URLs cluster naturally on disk. Matches the JS Node
 *   `FilesystemStorageAdapter` byte-for-byte.
 * - `Flat` - single dir, basename only. Forces `naming = "uuid"` (or
 *   triggers the deterministic hash-suffix collision-resolver) when two
 *   distinct keys collide on basename.
 * - `Hashed` - one opaque `<fnv1a64-hex(key)>` directory per entry.
 *   Pre-`layout` libmediacache behaviour, kept as opt-in for callers
 *   that need collision-free opaque storage (PII-bearing or very long
 *   keys).
 */
enum class StorageLayout {
    Mirror = 0,
    Flat = 1,
    Hashed = 2,
};

/**
 * The public two-value vocabulary for both video knobs - `videoStorageMode`
 * ("how are the bytes laid out?") and `videoEvictionMode` ("what unit does
 * eviction reclaim?"). Deliberately smaller than {@link VideoStorageMode}
 * below: which *physical* representation backs `Chunk` is a storage-capability
 * detail the engine negotiates, not a caller's choice.
 *
 * Config and per-session fields carry `std::optional<VideoShape>`, where
 * `std::nullopt` means "not specified". The distinction is load-bearing, not
 * cosmetic: a *chosen* value is honoured or loudly reconciled, a *defaulted*
 * one is quietly adapted (e.g. asking for `Chunk` eviction with the storage
 * mode left unset promotes storage to `Chunk`, whereas asking for it against an
 * explicit `Whole` warns and falls back).
 */
enum class VideoShape {
    Whole = 0,
    Chunk = 1,
};

/**
 * Physical on-disk shape for a single-source (non-HLS/DASH) video's bytes.
 * Internal: chosen from {@link VideoShape} plus adapter capability, never set
 * directly by a caller. Mirrors the JS internal `videoStorageMode`.
 *
 * - `Sparse` (default, legacy) - one file per key; `writeRange` pwrites at the
 *   true byte offset, gaps are filesystem sparse holes. `deleteRange` is
 *   **index-only** (no disk reclaim of a middle range); a chunk eviction frees
 *   real disk only when the whole video is evicted.
 * - `Segmented` - the key's bytes are split into fixed-size segment files
 *   (`<data>.seg.<N>`), each independently deletable. A chunk eviction
 *   (`deleteRange` of a segment-aligned span) `unlink`s the now-empty segment
 *   file → **real per-segment disk reclaim**, while serving stays a cheap read
 *   touching 1–2 segment files. This is the native equivalent of the web
 *   `segmented` mode and how the HLS path already behaves (one file per
 *   segment).
 *
 * KV/blob-style `chunked` (web) has no native analogue - native always has a
 * random-access filesystem - so the native surface is just Sparse vs Segmented.
 */
enum class VideoStorageMode {
    Sparse = 0,
    Segmented = 1,
};

/**
 * The per-key coverage record `RangeStore` persists: merged byte coverage
 * (`RangeMap` JSON), the chosen data filename, and the segment size (0 =
 * sparse). This is exactly the payload of the legacy `.index/<hash>.json`.
 */
struct RangeIndexRecord {
    std::string rangesJson;   ///< RangeMap::toJSON()
    std::string filename;     ///< empty when unset
    int64_t segmentSize = 0;  ///< 0 = sparse (single file)
};

/**
 * Where `RangeStore` reads/writes its per-key coverage record (design §6.5 /
 * p8). Inverting this dependency lets the cache route coverage into the **index
 * record** (so composite/range state lives only in the index, collapsing to two
 * surfaces) instead of a separate `.index/<hash>.json` file. The default - no
 * store injected - keeps the legacy file-per-key behaviour so a standalone
 * `RangeStore` (and its tests) work unchanged.
 *
 * NOTE (design §7.0 naming): this is the *internal* RangeStore→record routing
 * seam, deliberately NOT the host-facing byte/record backend. Do not rename it
 * to `IStorageAdapter`/`IIndexAdapter` (§7.1/§7.2) - those are a different,
 * broader abstraction; when `IIndexAdapter` lands, the CacheIndex-backed impl of
 * this seam becomes a thin shim over it.
 */
class IRangeIndexStore {
public:
    virtual ~IRangeIndexStore() = default;
    virtual void save(const std::string& key, const RangeIndexRecord& rec) = 0;
    virtual std::optional<RangeIndexRecord> load(const std::string& key) = 0;
    virtual void erase(const std::string& key) = 0;
};

/**
 * Where `RangeStore` reads/writes auxiliary per-key metadata sidecars - the
 * composite member map (`name = "members"`) and signed-URL cache (`name =
 * "signed-urls"`) - keyed by `(key, name)` (design §6.5 / p8). Inverting this,
 * like {@link IRangeIndexStore}, lets the cache fold these blobs into the index
 * record (collapsing to two surfaces) instead of `.members.json` /
 * `.signed-urls.json` sidecars. The default - no store injected - keeps the
 * legacy file-per-sidecar behaviour so a standalone `RangeStore` works as before.
 *
 * NOTE (design §7.0 naming): like {@link IRangeIndexStore}, this is the internal
 * RangeStore→record routing seam, not the host-facing backend (§7.1/§7.2).
 */
class IMetadataStore {
public:
    virtual ~IMetadataStore() = default;
    virtual void save(const std::string& key, const std::string& name,
                      const std::string& json) = 0;
    virtual std::optional<std::string> load(const std::string& key,
                                            const std::string& name) = 0;
    virtual void erase(const std::string& key, const std::string& name) = 0;
};

class MappedFile {
public:
    explicit MappedFile(const std::filesystem::path& path);
    ~MappedFile();

    MappedFile(const MappedFile&) = delete;
    MappedFile& operator=(const MappedFile&) = delete;
    MappedFile(MappedFile&& other) noexcept;
    MappedFile& operator=(MappedFile&& other) noexcept;

    const uint8_t* data() const;
    size_t size() const;
    bool valid() const { return addr_ != nullptr; }

private:
    void* addr_ = nullptr;
    size_t length_ = 0;
    int fd_ = -1;
};

class RangeStore {
public:

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log) {
        log_ = std::move(log);
        // The adapter is usually installed before the log arrives, so offer it
        // here as well as in setStorageAdapter - whichever happens last wins.
        if (storageAdapter_) storageAdapter_->attachLog(log_);
    }
    /**
     * Construct a RangeStore rooted at `baseDir` using `layout` for the
     * cacheKey -> physical-path mapping. Defaults to `StorageLayout::Mirror`
     * so behaviour matches the JS Node `FilesystemStorageAdapter`.
     */
    explicit RangeStore(std::filesystem::path baseDir,
                        StorageLayout layout);
    /** Back-compat overload - defaults to `Mirror` layout. */
    explicit RangeStore(std::filesystem::path baseDir);

    /**
     * Opt `key` into a physical storage shape. `Segmented` must be set BEFORE
     * the first `writeRange` for the key (so bytes land in segment files);
     * calling it on a key that already has sparse data on disk does not migrate
     * existing bytes. `segmentSize` is the fixed segment-file size in bytes
     * (clamped to a sane floor); ignored for `Sparse`. The mode is persisted in
     * the key's index sidecar so it survives reload. No-op (stays Sparse) when
     * `mode == Sparse`.
     */
    void setStorageMode(const std::string& key, VideoStorageMode mode,
                        int64_t segmentSize);

    /**
     * Current physical storage shape for `key`: `Segmented` when a segment size
     * is recorded (set via setStorageMode / restored on reload), else `Sparse`.
     * Used by the byte-range `get()` path to decide whether a single contiguous
     * file path (`getFilePath`) is meaningful - it only is for `Sparse`; a
     * `Segmented` key's bytes are spread across `<data>.seg.N`, so callers must
     * read ranges via `readRangeInto` (which spans segments) instead.
     */
    VideoStorageMode getStorageMode(const std::string& key) const;

    void writeRange(const std::string& key, int64_t fromBytes, const uint8_t* data, size_t length);

    /**
     * Install an existing on-disk file as the storage payload for `key` -
     * either via `rename(2)` (zero-copy when same filesystem; falls back to
     * copy + unlink across filesystem boundaries when the rename fails with
     * EXDEV) or a plain `copy_file`. After a successful install, the entry's
     * range index covers `[0, fileSize)` and `getCachedBytes` returns
     * `fileSize`.
     *
     * Returns the byte size of the installed file on success, -1 on failure
     * (source missing / unreadable / cannot create destination directory).
     * On failure the source file is left untouched even with `move = true`.
     *
     * If `key` already has data on disk, the previous payload is overwritten
     * (the new file replaces it). Caller is responsible for ensuring the
     * source is NOT inside the cache's storage tree - passing a path under
     * `getBaseDir()` returns -1 to avoid corrupting the index.
     */
    int64_t installFile(const std::string& key,
                        const std::filesystem::path& srcPath,
                        bool move);

    /**
     * Write the body of a network-only response where the caller can read it
     * by path without it becoming a cache entry: under
     * `baseDir_/.network-only/`, outside the index and the size budget, so a
     * cached entry for the same key keeps its bytes. One file per key, replaced
     * by the next network-only get for that key and removed by
     * `deleteAllData`; the directory is emptied when the store opens. Not
     * removed by `deleteAll(key)`, which runs on ordinary re-downloads and would
     * pull the file from under a caller still reading it.
     *
     * `extension` (e.g. ".mp4", or empty) is kept so players that sniff the
     * path still recognise the format. Returns the path, or nullopt when the
     * file could not be written.
     */
    std::optional<std::filesystem::path> writeNetworkOnly(const std::string& key,
                                                          const std::vector<uint8_t>& body,
                                                          const std::string& extension);

    std::optional<std::vector<uint8_t>> readRange(const std::string& key, int64_t fromBytes, int64_t toBytes);

    // Zero-copy read: copies from mmap directly into caller-provided buffer.
    // Returns bytes copied, or -1 if range not available.
    int readRangeInto(const std::string& key, int64_t fromBytes, int64_t toBytes,
                      uint8_t* dest, size_t destSize);

    struct PartialRead {
        std::vector<uint8_t> data;
        std::vector<ByteRange> coveredRanges;
    };
    PartialRead readAvailable(const std::string& key, int64_t fromBytes, int64_t toBytes);

    RangeMap getRangeMap(const std::string& key);
    std::vector<ByteRange> getMissing(const std::string& key, int64_t fromBytes, int64_t toBytes);
    bool isComplete(const std::string& key, int64_t totalSize);
    int64_t getCachedBytes(const std::string& key);

    /**
     * Best-effort "does this key have any physical bytes?" used by the strategy
     * engine's lazy self-heal (design §9.7 #4) to decide whether an entry with
     * empty coverage is a true phantom. Deliberately **conservative**: returns
     * true whenever coverage shows bytes, and when coverage is empty it only
     * returns false for a path/mmap backend whose single data file is confirmed
     * absent (or zero-length). Any case it cannot positively confirm as gone
     * (non-path/opaque backends) returns true, so a caller never deletes data it
     * failed to verify.
     */
    bool hasPhysicalData(const std::string& key);

    std::optional<std::filesystem::path> assembleFile(const std::string& key, int64_t totalSize);

    void deleteAll(const std::string& key);
    void deleteAllData();  // wipes every key's data from disk + memory

    /**
     * Drop every byte and all coverage for `key` while keeping its physical
     * identity - filename and segment mode - so an in-flight transfer keeps
     * writing to the same object.
     *
     * A whole-asset download pwrites over the live object from offset 0, and
     * `RangeMap` coverage only ever unions, so without a reset first: a
     * replacement shorter than the cached copy leaves the old tail in place, and
     * one that dies part-way leaves a prefix of the new asset spliced onto the
     * tail of the old - in both cases with coverage still claiming a complete
     * file. This is the no-staging answer to that (design doc §6.1); the
     * DownloadManager calls it on the first body byte of a whole-asset transfer.
     * Ranged transfers must never call it - accumulating coverage is the point.
     */
    void resetKey(const std::string& key);

    void deleteRange(const std::string& key, int64_t fromBytes, int64_t toBytes);

    void persistIndex(const std::string& key);
    void loadIndex(const std::string& key);

    /**
     * Inject where per-key coverage is persisted (design §6.5 / p8). When set,
     * `persistIndex`/`loadIndex`/`deleteAll` route the coverage record through
     * `store` (e.g. into the index `CacheEntry`) instead of the per-key
     * `.index/<hash>.json` file. Pass `nullptr` (default) for the legacy
     * file-per-key behaviour. Non-owning; the caller outlives the RangeStore.
     */
    void setIndexStore(IRangeIndexStore* store) { indexStore_ = store; }

    /**
     * Deterministic path for an auxiliary per-key metadata sidecar, resolved
     * from the key alone (like `indexPath`) and namespaced by `name`. Used for
     * the Layer-2 composite sidecars - the member map (`name = "members"`) and
     * the signed-URL cache (`name = "signed-urls"`) - mirroring the web
     * `${key}:<name>` storage entries. The JSON *schema* is identical across
     * stacks; only the physical path differs per layout (web adapters vs. the
     * native `.index/` namespace), which is fine since RN-web and RN-native
     * never share a cache directory.
     */
    std::filesystem::path metadataPath(const std::string& key,
                                       const std::string& name) const;

    /**
     * Read/write/erase an auxiliary per-key metadata sidecar by `(key, name)`.
     * Routes through the injected {@link IMetadataStore} when set (folding the
     * blob into the index record), else reads/writes the `metadataPath` file.
     * The JSON payload is opaque here - callers own the schema.
     */
    void writeMetadata(const std::string& key, const std::string& name,
                       const std::string& json);
    std::optional<std::string> readMetadata(const std::string& key,
                                            const std::string& name);
    void eraseMetadata(const std::string& key, const std::string& name);

    /**
     * Inject where per-key metadata sidecars are persisted (design §6.5 / p8).
     * `nullptr` (default) keeps the legacy `.<name>.json` file behaviour.
     * Non-owning; the caller outlives the RangeStore.
     */
    void setMetadataStore(IMetadataStore* store) { metadataStore_ = store; }

    /**
     * Replace the raw-bytes backend (design §7.1 / §11.2). `RangeStore` ALWAYS
     * has an adapter - the constructor installs a {@link FilesystemStorageAdapter}
     * default - and all byte I/O (write/read/install/delete/assemble) routes
     * through it using physical keys RangeStore derives (sparse → `<key>`,
     * segmented → `<key>#seg<N>`). The RangeMap coverage, segmentation and
     * missing-range logic stay here. Injecting a custom adapter swaps out the FS
     * default wholesale; the zero-copy mmap read path stays available to any
     * adapter that advertises `caps().mmap` + a `filePath()`. A non-FS backend
     * (e.g. SQLite) should be used with `Segmented` storage mode - see §11.4.
     * Passing nullptr is ignored (the FS default is retained). Lifetime is shared
     * via the `shared_ptr`.
     */
    void setStorageAdapter(std::shared_ptr<IStorageAdapter> adapter) {
        if (!adapter) return;
        storageAdapter_ = std::move(adapter);
        storageAdapter_->attachLog(log_);
        // Offered to every adapter, not just the built-in one: a host writing a
        // filesystem-backed backend of its own (an encrypting store, say) should
        // be able to reuse the layout rather than reimplement it. Anything that
        // keys blobs directly inherits the no-op and never sees it.
        attachPathResolverTo(*storageAdapter_);
    }
    bool hasStorageAdapter() const { return static_cast<bool>(storageAdapter_); }

    std::filesystem::path getBaseDir() const { return baseDir_; }

    void setFilename(const std::string& key, const std::string& filename);
    std::string getFilename(const std::string& key) const;
    std::filesystem::path getFilePath(const std::string& key) const;

    /**
     * The on-disk directory that *exclusively* holds `key`'s data, or nullopt
     * when the active layout co-locates multiple keys in one directory (Flat /
     * Mirror) and thus has no per-key directory to reclaim. Enables `sync()` to
     * precisely identify orphan directories - every top-level dir that maps to no
     * live key - instead of the old empty-dir heuristic (design §9.7 #6).
     */
    std::optional<std::filesystem::path> exclusiveKeyDir(const std::string& key) const;

private:
    /** Hand `adapter` this store's layout/filename policy (no-op for backends
     *  that key blobs directly). */
    void attachPathResolverTo(IStorageAdapter& adapter);

    log::Logger log_;
    std::filesystem::path baseDir_;
    StorageLayout layout_;
    IRangeIndexStore* indexStore_ = nullptr;  // non-owning; nullptr = file-per-key
    IMetadataStore* metadataStore_ = nullptr; // non-owning; nullptr = file-per-sidecar
    std::shared_ptr<IStorageAdapter> storageAdapter_;  // never null (FS default)
    mutable std::mutex mutex_;
    std::unordered_map<std::string, RangeMap> indices_;
    std::unordered_map<std::string, std::string> filenames_;  // key -> actual filename
    // key -> segment-file size in bytes. Presence (value > 0) means the key is
    // stored in `Segmented` mode; absent / 0 means `Sparse` (single file).
    std::unordered_map<std::string, int64_t> segmentSizes_;

    std::string hashKey(const std::string& key) const;
    /** Body of `loadIndex`. Caller must hold `mutex_`. */
    void loadIndexLocked(const std::string& key);
    /// `persistIndex` without the lock, for callers that already hold it.
    void persistIndexLocked(const std::string& key);
    /** Lazy cold-fromBytes hydration: when `key` has no in-memory coverage yet,
     *  load the persisted record once (marking the attempt with an empty map
     *  so misses don't re-hit the store). Restores streamed/warmed coverage
     *  after a process restart on every read/write accessor - without it,
     *  `getBufferedRanges`/`readRange` returned nothing until a `get()`
     *  happened to pass through StrategyEngine's own hydration, and a
     *  post-restart `writeRange` could clobber previously persisted coverage.
     *  Caller must hold `mutex_`. */
    void hydrateLocked(const std::string& key);
    /** Physical object key for the storage adapter: `<key>` (sparse) or
     *  `<key>#seg<N>` (segmented). Only used when `storageAdapter_` is set. */
    static std::string physSegKey(const std::string& key, int64_t segIndex);
    /** On-disk temp path used to materialise a contiguous file from a non-FS
     *  storage adapter (assembleFile). Lives under `baseDir_/.assembled/`. */
    std::filesystem::path assembledPath(const std::string& key) const;
    std::filesystem::path networkOnlyDir() const { return baseDir_ / ".network-only"; }
    /** Physical key (`<key>` sparse / `<key>#seg<N>` segmented) → on-disk path,
     *  applying the Mirror/Flat/Hashed layout + filename policy. This is the
     *  `PathResolver` handed to the default FilesystemStorageAdapter. Never
     *  existence-checks. Caller must hold `mutex_` (reads filenames_/segments). */
    std::optional<std::filesystem::path> resolvePhysicalPath(std::string_view physKey) const;
    /** Zero-copy fast path: mmap the whole object when the adapter advertises
     *  `caps().mmap` and exposes an existing `filePath()` (sparse FS). Returns
     *  nullopt otherwise (segmented / non-mmap backend), so the caller falls back
     *  to `readViaAdapter`. Caller must hold `mutex_`. */
    std::optional<MappedFile> mapWholeLocked(const std::string& key);
    /** Segment-file size for `key`, or 0 when the key is stored sparse.
     *  Caller must hold `mutex_`. */
    int64_t segmentSizeFor(const std::string& key) const;
    /** Physical path of segment `segIndex` for a segmented key (`<data>.seg.N`).
     *  Caller must hold `mutex_`. */
    std::filesystem::path segmentPath(const std::string& key,
                                      int64_t segIndex) const;
    /** Read `[fromBytes,toBytes)` for `key` via `storageAdapter_` (segmented across
     *  `<key>#seg<N>` or sparse `<key>`). Returns bytes read or -1. Caller must
     *  hold `mutex_`, have verified coverage, and have `storageAdapter_` set. */
    int64_t readViaAdapter(const std::string& key, int64_t segSize,
                           int64_t fromBytes, int64_t toBytes, uint8_t* dest);
    /** Returns the explicit filename set via setFilename(), or empty string
     *  if none - never the synthetic `data.bin` default. Used by dataPath
     *  to distinguish "user picked a name" from "no name yet". */
    std::string lookupFilename(const std::string& key) const;
    std::filesystem::path keyDir(const std::string& key) const;
    std::filesystem::path dataPath(const std::string& key) const;
    std::filesystem::path indexPath(const std::string& key) const;
};

}  // namespace mediacache
