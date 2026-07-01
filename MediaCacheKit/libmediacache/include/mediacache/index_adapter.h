#pragma once
#include "scalar_config.h"
#include <string>
#include <string_view>
#include <optional>
#include <functional>
#include <memory>
#include <filesystem>

namespace mediacache {

/**
 * Host-swappable metadata-index backend (design §7.2 / §11.3).
 *
 * `CacheIndex` keeps the authoritative in-memory `Map`, the per-entry
 * dirty/removed set, the coalesced flush cadence (§9.6) and ALL serialization
 * (`entryToJson` / `jsonToEntry`). The adapter is a small, dumb record store:
 * it only moves opaque `recordJson` strings keyed by the entry key. This means
 * a custom backend (SQLite, an encrypted KV, a shared DB) never re-implements
 * the hard, correctness-critical index logic — it implements six methods.
 *
 * Tier 1 (the six methods below) is mandatory because native is granular
 * per-entry already. Tiers 2/3 (per-chunk rows, query pushdown — §9.4) are
 * optional and advertised via {@link Caps}; the core degrades to the tier-1
 * packed-chunk path when they are false.
 */
struct IIndexAdapter {
    virtual ~IIndexAdapter() = default;

    /// Read one entry's serialized record, or nullopt if absent.
    virtual std::optional<std::string> getEntry(std::string_view key) = 0;
    /// Insert-or-replace one entry's serialized record.
    virtual void putEntry(std::string_view key, std::string_view recordJson) = 0;
    /// Remove one entry (no-op if absent).
    virtual void removeEntry(std::string_view key) = 0;
    /// Visit every stored entry (key + serialized record) — used on load and to
    /// prune orphans on a full snapshot.
    virtual void iterate(const std::function<void(std::string_view key,
                                                  std::string_view recordJson)>& fn) = 0;

    /// Read the small index-wide meta doc (lastActiveAt, format, legacy
    /// entries), or nullopt if none has been written.
    virtual std::optional<std::string> getMeta() = 0;
    /// Write the index-wide meta doc.
    virtual void putMeta(std::string_view json) = 0;

    // ── Tier 2 (iff caps().granularChunks) — per-chunk rows keyed [parent,id] ──
    //
    // When a backend advertises `granularChunks`, the core stops packing a
    // composite's chunk table into the parent's `recordJson` (design §6) and
    // instead persists one opaque record per chunk. A 1000-segment video then
    // costs O(changed) chunk-row writes per flush instead of rewriting the whole
    // growing parent record on every segment (O(n²) over a full download).
    //
    // `chunkJson` is core-owned serialization exactly like `recordJson` — the
    // adapter only stores/returns the bytes, it never parses them. All four
    // default to no-ops so tier-0/1 backends are entirely unaffected (the core
    // only calls them when `caps().granularChunks`).
    //
    /// Insert-or-replace one chunk's serialized record under its parent.
    virtual void putChunk(std::string_view parentKey, std::string_view chunkId,
                          std::string_view chunkJson) { (void)parentKey; (void)chunkId; (void)chunkJson; }
    /// Remove one chunk (no-op if absent).
    virtual void removeChunk(std::string_view parentKey, std::string_view chunkId) {
        (void)parentKey; (void)chunkId;
    }
    /// Remove every chunk belonging to a parent (called when the parent is removed).
    virtual void removeChunks(std::string_view parentKey) { (void)parentKey; }
    /// Visit every stored chunk across all parents — used on load to reattach
    /// chunk tables and on a full snapshot to prune orphaned chunk rows.
    virtual void iterateChunks(
        const std::function<void(std::string_view parentKey, std::string_view chunkId,
                                 std::string_view chunkJson)>& fn) { (void)fn; }

    /// §9.4 capability tiers — all optional, all default false.
    struct Caps {
        bool granularChunks = false;  ///< tier 2: per-chunk rows keyed [parent,id]
        bool query = false;           ///< tier 3: backend-computed eviction candidates
        bool atomic = false;          ///< native atomic counters (shared stats)
    };
    virtual Caps caps() const { return {}; }
};

/**
 * Default filesystem index adapter — one JSON file per entry under
 * `<indexDir>/entries/` (filename = FNV-1a hash of the key) plus a small meta
 * doc at the index file path itself. This is today's `CacheIndex` on-disk
 * layout, verbatim, so injecting nothing keeps behaviour identical.
 */
class FilesystemIndexAdapter : public IIndexAdapter {
public:
    explicit FilesystemIndexAdapter(std::string indexFilePath);

    std::optional<std::string> getEntry(std::string_view key) override;
    void putEntry(std::string_view key, std::string_view recordJson) override;
    void removeEntry(std::string_view key) override;
    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override;
    std::optional<std::string> getMeta() override;
    void putMeta(std::string_view json) override;

private:
    std::string indexFilePath_;
    std::filesystem::path entriesDir() const;
    std::filesystem::path entryPath(std::string_view key) const;
};

// ─── Custom index-adapter factory registry ──────────────────────────────────
//
// Mirrors the eviction-policy / cache-plugin registries (`eviction_policy.h`,
// `cache_plugin.h`): an app drops a `.cpp` into its own native target,
// registers a factory at library-load via `__attribute__((constructor))`, and
// selects it by type name + a `ScalarConfig` forwarded from the host language.
// No bytes cross the bridge — only a type name and a handful of scalar params.
using IndexAdapterFactory = std::shared_ptr<IIndexAdapter> (*)(const ScalarConfig& config);

void registerIndexAdapterFactory(const std::string& typeName, IndexAdapterFactory factory);
std::shared_ptr<IIndexAdapter> createIndexAdapterFromFactory(const std::string& typeName,
                                                             const ScalarConfig& config = {});
bool hasIndexAdapterFactory(const std::string& typeName);

}  // namespace mediacache
