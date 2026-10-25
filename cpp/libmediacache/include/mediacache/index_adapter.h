#pragma once
#include "scalar_config.h"
#include "logging.h"
#include <string>
#include <string_view>
#include <optional>
#include <functional>
#include <memory>
#include <mutex>
#include <utility>
#include <vector>
#include <cstdint>
#include <filesystem>

namespace mediacache {

/**
 * §9.4 tier 3 (tier3-query-pushdown-design.md §2.2) - how an eviction
 * policy's ordering maps onto backend columns, so a query-capable adapter can
 * rank candidates with `WHERE … ORDER BY … LIMIT` instead of the core sorting
 * every entry in memory.
 *
 * `orderBy` is an entry field name (`lastAccessedAt`, `accessCount`) or the
 * contracted derived name `decayRank` = `ln(score) + lambda * lastAccessedAt`
 * ascending (rows with `score <= 0` sort first - e.g.
 * `CASE WHEN score <= 0 THEN -1e308 ELSE ln(score) + :lambda * lastAccessedAt
 * END` in SQL); `lambda` arrives via `params`. Adapters that don't recognise
 * an `orderBy` must return an empty list so the core falls back to the
 * in-memory ranking.
 */
struct IndexQueryDescriptor {
    std::string orderBy;
    bool ascending = true;
    /** Numeric inputs a derived orderBy needs (e.g. decayRank's "lambda"). */
    ScalarConfig params;
};

/** Filters every tier-3 eviction query must honour (design §2.5). */
struct IndexEvictionFilters {
    bool excludePinned = true;
    /** Size eviction keeps expired entries as (prime) candidates. */
    bool notExpired = false;
};

/**
 * Host-swappable metadata-index backend (design §7.2 / §11.3).
 *
 * `CacheIndex` keeps the authoritative in-memory `Map`, the per-entry
 * dirty/removed set, the coalesced flush cadence (§9.6) and ALL serialization
 * (`entryToJson` / `jsonToEntry`). The adapter is a small, dumb record store:
 * it only moves opaque `recordJson` strings keyed by the entry key. This means
 * a custom backend (SQLite, an encrypted KV, a shared DB) never re-implements
 * the hard, correctness-critical index logic - it implements six methods.
 *
 * Tier 1 (the six methods below) is mandatory because native is granular
 * per-entry already. Tiers 2/3 (per-chunk rows, query pushdown - §9.4) are
 * optional and advertised via {@link Caps}; the core degrades to the tier-1
 * packed-chunk path when they are false.
 */
struct IIndexAdapter {
    virtual ~IIndexAdapter() = default;

    /**
     * Optionally receives the owning cache's logger. Adapters are built by the
     * app and handed to the cache, so they cannot ask for one; the cache offers
     * it here instead. Default no-op, so an adapter written before this existed
     * - or used standalone - is unaffected and stays silent.
     */
    virtual void attachLog(const log::Logger&) {}

    /// Read one entry's serialized record, or nullopt if absent.
    virtual std::optional<std::string> getEntry(std::string_view cacheKey) = 0;
    /// Insert-or-replace one entry's serialized record.
    virtual void putEntry(std::string_view cacheKey, std::string_view recordJson) = 0;
    /// Remove one entry (no-op if absent).
    virtual void removeEntry(std::string_view cacheKey) = 0;
    /// Visit every stored entry (key + serialized record) - used on load and to
    /// prune orphans on a full snapshot.
    virtual void iterate(const std::function<void(std::string_view cacheKey,
                                                  std::string_view recordJson)>& fn) = 0;

    /// Read the small index-wide meta doc (lastActiveAt, format, legacy
    /// entries), or nullopt if none has been written.
    virtual std::optional<std::string> getMeta() = 0;
    /// Write the index-wide meta doc.
    virtual void putMeta(std::string_view json) = 0;

    /**
     * "This is the entire authoritative set of entries" - replace whatever is
     * stored with exactly these records.
     *
     * The core calls this on a full-snapshot flush, which is the one moment it
     * can honestly make that claim: it holds the authoritative in-memory index
     * and no other realm is writing (it is NOT called when the index is shared
     * or read-through, where the core does not know the whole set).
     *
     * This exists because "here is everything" is something only the core knows
     * and every backend can exploit differently - a filesystem can write one
     * packed file and drop its delta tail, a SQL store can do it in a single
     * transaction, a memory store can swap a map. Expressing it as intent keeps
     * that choice in the backend instead of the core.
     *
     * The default implementation is exactly what the core used to do inline:
     * write every record, then remove any the store still holds that is not in
     * `records`. Adapters written before this existed keep working unchanged.
     */
    virtual void replaceAll(
        const std::vector<std::pair<std::string, std::string>>& records);

    /**
     * Tell the adapter that another realm may write this same store, so
     * anything it has concluded about the store's *layout* can be invalidated
     * underneath it between calls.
     *
     * Defaults to a no-op, because a backend that consults its own state on
     * every call - a SQL store, an in-memory map - has nothing to reconsider.
     * It matters for one that caches layout metadata: the filesystem adapter
     * memoises which generation is current, and a compaction in another realm
     * moves that pointer.
     *
     * Set from `CacheIndex::setCoherenceConfig` whenever `shared` or
     * `readThrough` is on. Note this says *may*: it is deliberately driven by
     * this realm's own configuration, since a realm cannot see how its
     * neighbours are configured, and a neighbour that wrongly believes it owns
     * the store alone is exactly the case worth surviving.
     */
    virtual void setFollowsExternalWrites(bool follows) { (void)follows; }

    // ── Tier 2 (iff caps().granularChunks) - per-chunk rows keyed [parent,id] ──
    //
    // When a backend advertises `granularChunks`, the core stops packing a
    // composite's chunk table into the parent's `recordJson` (design §6) and
    // instead persists one opaque record per chunk. A 1000-segment video then
    // costs O(changed) chunk-row writes per flush instead of rewriting the whole
    // growing parent record on every segment (O(n²) over a full download).
    //
    // `chunkJson` is core-owned serialization exactly like `recordJson` - the
    // adapter only stores/returns the bytes, it never parses them. All four
    // default to no-ops so tier-0/1 backends are entirely unaffected (the core
    // only calls them when `caps().granularChunks`).
    //
    /// Insert-or-replace one chunk's serialized record under its parent.
    virtual void putChunk(std::string_view parentCacheKey, std::string_view chunkId,
                          std::string_view chunkJson) { (void)parentCacheKey; (void)chunkId; (void)chunkJson; }
    /// Remove one chunk (no-op if absent).
    virtual void removeChunk(std::string_view parentCacheKey, std::string_view chunkId) {
        (void)parentCacheKey; (void)chunkId;
    }
    /// Remove every chunk belonging to a parent (called when the parent is removed).
    virtual void removeChunks(std::string_view parentCacheKey) { (void)parentCacheKey; }
    /// Visit every stored chunk across all parents - used on load to reattach
    /// chunk tables and on a full snapshot to prune orphaned chunk rows.
    virtual void iterateChunks(
        const std::function<void(std::string_view parentCacheKey, std::string_view chunkId,
                                 std::string_view chunkJson)>& fn) { (void)fn; }

    // ── Tier 3 (iff caps().query) - backend-computed eviction candidates ──
    //
    /// Return up to `count` keys in eviction order (first = first to evict),
    /// ranked per the descriptor and honouring the filters. Keys the core no
    /// longer knows (raced deletes) are skipped host-side; returning fewer
    /// than `count` - or empty for an unrecognised `orderBy` - is fine (the
    /// core falls back to in-memory ranking). The core flushes its dirty keys
    /// before every call, so the backend rows are current. Defaulted so every
    /// existing adapter stays source-compatible.
    virtual std::vector<std::string> evictionCandidates(
        const IndexQueryDescriptor& descriptor, int count,
        const IndexEvictionFilters& filters) {
        (void)descriptor; (void)count; (void)filters;
        return {};
    }

    /// §9.4 capability tiers - all optional, all default false.
    struct Caps {
        bool granularChunks = false;  ///< tier 2: per-chunk rows keyed [parent,id]
        bool query = false;           ///< tier 3: backend-computed eviction candidates
        bool atomic = false;          ///< native atomic counters (shared stats)
    };
    virtual Caps caps() const { return {}; }
};

/**
 * Default filesystem index adapter - the backend you get when nothing is
 * configured. Registered under the type name `"filesystem"` like any other, so
 * it is selectable, introspectable and replaceable by name rather than being a
 * special case inside the core.
 *
 * ## On-disk layout (private to this class)
 *
 * A record per file is the obvious layout and it is wrong on its own: 10k
 * ~500-byte records occupy 10k inodes and 39 MB of 4 KiB blocks to hold 5 MB of
 * JSON, and loading opens every one. So this packs - but packing alone is also
 * wrong, because rewriting one file per flush is the O(all)-writes problem the
 * per-record layout exists to avoid. The layout is therefore a **pack plus a
 * delta tail**, generation-stamped:
 *
 * ```
 *   index.json           the core's meta doc - opaque here, just stored
 *   entries.current      "7" - which generation is committed
 *   entries.pack.7       every record as of generation 7
 *   entries.7/<hash>.json    records changed since that pack
 *   entries.7/<hash>.del     keys deleted since that pack
 * ```
 *
 * `replaceAll` (the core saying "this is the whole set") writes the next pack
 * and then flips `entries.current` - and *that* single atomic rename is the
 * commit point. Crash before it and the previous generation is still intact and
 * complete; crash after and the new pack is authoritative with an empty tail.
 * Either way there is no window in which a stale record overlays a newer pack,
 * so no settling pass is needed and reclamation of the old generation is pure
 * housekeeping that can fail or be interrupted freely.
 *
 * Being able to do that is the point of owning the layout: a generation pointer
 * cannot be expressed through a key-value contract, so a core that tried to
 * manage this from outside would have to trade correctness for it.
 *
 * ## Compatibility
 *
 * No `entries.current` means generation 0, whose tail directory is `entries/`
 * with no pack - exactly the historical layout. An index written by any older
 * build therefore loads unchanged, and the first `replaceAll` migrates it to
 * generation 1. Tail records keep the historical shape (raw record JSON in
 * `<hash>.json`), so only the pack introduces a new file format.
 */
class FilesystemIndexAdapter : public IIndexAdapter {
public:
    explicit FilesystemIndexAdapter(std::string indexFilePath);

    std::optional<std::string> getEntry(std::string_view cacheKey) override;
    void putEntry(std::string_view cacheKey, std::string_view recordJson) override;
    void removeEntry(std::string_view cacheKey) override;
    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override;
    std::optional<std::string> getMeta() override;
    void putMeta(std::string_view json) override;
    void replaceAll(const std::vector<std::pair<std::string, std::string>>& records) override;
    void setFollowsExternalWrites(bool follows) override;
    void attachLog(const log::Logger& log) override { log_ = log; }

    /// Type name this adapter is registered under, for the factory registry.
    static constexpr const char* kTypeName = "filesystem";

private:
    log::Logger log_;
    std::string indexFilePath_;

    /**
     * Committed generation, cached after the first read of `entries.current`.
     *
     * Cacheable only while this realm is the store's sole writer: a pack is
     * produced by `replaceAll`, which the core withholds from an index that is
     * shared or read-through (it cannot claim to know the whole set), so such
     * an index stays at generation 0 and behaves as the historical layout did.
     *
     * That argument holds for *this* realm's own writes and says nothing about
     * a neighbour's. A realm sharing the directory while believing it owns the
     * store alone will compact and move the pointer, and a memoised generation
     * then reads a tail directory nobody writes to any more - every lookup
     * misses, and to read-through a miss is indistinguishable from another
     * realm having deleted the record. So when the core tells us other writers
     * exist (`setFollowsExternalWrites`), drop the memo and re-read the
     * pointer per lookup. That is one small read on a path the core only
     * reaches for a read-through refresh, never in a hot loop.
     *
     * Guarded regardless, since one adapter instance may be shared by two realms.
     */
    mutable std::mutex genMutex_;
    mutable std::optional<uint64_t> gen_;
    bool followsExternalWrites_ = false;

    std::filesystem::path indexDir() const;
    uint64_t generation() const;
    std::filesystem::path tailDir(uint64_t gen) const;
    std::filesystem::path packPath(uint64_t gen) const;
    std::filesystem::path generationPointerPath() const;
    std::filesystem::path tailRecordPath(std::string_view cacheKey, uint64_t gen) const;
    std::filesystem::path tombstonePath(std::string_view cacheKey, uint64_t gen) const;
};

// ─── Custom index-adapter factory registry ──────────────────────────────────
//
// Mirrors the eviction-policy / cache-plugin registries (`eviction_policy.h`,
// `cache_plugin.h`): an app drops a `.cpp` into its own native target,
// registers a factory at library-load via `__attribute__((constructor))`, and
// selects it by type name + a `ScalarConfig` forwarded from the host language.
// No bytes cross the bridge - only a type name and a handful of scalar params.
using IndexAdapterFactory = std::shared_ptr<IIndexAdapter> (*)(const ScalarConfig& config);

void registerIndexAdapterFactory(const std::string& typeName, IndexAdapterFactory factory);
std::shared_ptr<IIndexAdapter> createIndexAdapterFromFactory(const std::string& typeName,
                                                             const ScalarConfig& config = {});
bool hasIndexAdapterFactory(const std::string& typeName);
/** Whether a registration was removed. Removing an override of the built-in
    "filesystem" brings the built-in back; the built-in itself stays. */
bool unregisterIndexAdapterFactory(const std::string& typeName);

}  // namespace mediacache
