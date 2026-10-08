#include <mediacache/index_adapter.h>
#include <functional>
#include <cstdint>
#include <mediacache/cache_key.h>

#include <fstream>
#include <sstream>
#include <iomanip>
#include <unordered_map>
#include <unordered_set>
#include <sys/stat.h>

namespace mediacache {

namespace {

// Iterative mkdir -p (matches range_store.cpp / cache_index.cpp helpers).
bool mkdirs_ia(const std::string& path) {
    if (path.empty() || path[0] != '/') return false;
    std::string built;
    built.reserve(path.size());
    for (size_t i = 0; i < path.size(); ++i) {
        built += path[i];
        if (path[i] == '/' || i == path.size() - 1) {
            struct stat st;
            if (::stat(built.c_str(), &st) == 0) {
                if (!S_ISDIR(st.st_mode)) return false;
                continue;
            }
            if (::mkdir(built.c_str(), 0755) != 0 && errno != EEXIST) return false;
        }
    }
    return true;
}

// FNV-1a hash → 16 hex chars, matching CacheIndex's legacy `entryFileName`
// so an index written by the pre-adapter build still loads.
std::string entryFileStem(std::string_view cacheKey) {
    uint64_t h = fnv1a64(std::string(cacheKey));
    std::ostringstream oss;
    oss << std::hex << std::setfill('0') << std::setw(16) << h;
    return oss.str();
}

std::string entryFileName(std::string_view cacheKey) { return entryFileStem(cacheKey) + ".json"; }
std::string tombstoneFileName(std::string_view cacheKey) { return entryFileStem(cacheKey) + ".del"; }

std::optional<std::string> readFileIfPresent(const std::filesystem::path& p) {
    std::ifstream in(p, std::ios::binary);
    if (!in.good()) return std::nullopt;
    return std::string((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
}

/**
 * Pack framing: `<keylen> <key><recordJson>\n` per record.
 *
 * Length-prefixing the key rather than delimiting it means any key survives
 * verbatim, including one containing a space or a newline, and the record then
 * runs to the line end - safe because the core emits compact JSON, in which a
 * literal newline cannot appear outside an escape. It also means this adapter
 * reads its own pack without parsing the records: `iterate` hands them over as
 * the opaque strings the contract says they are, and the core parses once, as
 * it would have for a directory of files.
 */
std::string framePackedRecord(std::string_view cacheKey, std::string_view recordJson) {
    std::string line = std::to_string(cacheKey.size());
    line += ' ';
    line.append(cacheKey);
    line.append(recordJson);
    line += '\n';
    return line;
}

/// Visit every record in the pack at `path`. A missing pack visits nothing; a
/// truncated or malformed tail stops the walk, yielding the records before it.
void forEachPackedRecord(
    const std::filesystem::path& path,
    const std::function<void(std::string_view cacheKey, std::string_view recordJson)>& fn) {
    auto content = readFileIfPresent(path);
    if (!content) return;
    const std::string& buf = *content;

    size_t pos = 0;
    while (pos < buf.size()) {
        const size_t sp = buf.find(' ', pos);
        if (sp == std::string::npos) return;
        size_t keyLen = 0;
        try {
            keyLen = static_cast<size_t>(std::stoull(buf.substr(pos, sp - pos)));
        } catch (const std::exception&) {
            return;
        }
        const size_t keyStart = sp + 1;
        if (keyStart + keyLen > buf.size()) return;
        const size_t recordStart = keyStart + keyLen;
        size_t eol = buf.find('\n', recordStart);
        if (eol == std::string::npos) eol = buf.size();
        fn(std::string_view(buf).substr(keyStart, keyLen),
           std::string_view(buf).substr(recordStart, eol - recordStart));
        pos = eol + 1;
    }
}

/**
 * Write `content` to `target` via a sibling temp and a rename.
 *
 * `rename(2)` within a directory is atomic, so a reader sees either the whole
 * previous file or the whole new one - never a truncated prefix. A plain
 * truncating write can be interrupted, and both readers here treat a
 * half-written file as damaged: `load()` skips an unparseable record (leaving its
 * bytes unaccounted, so the cache sits over budget by an amount nothing can see)
 * and treats an unparseable meta doc as absent (silently resetting
 * `lastActiveAt`, which changes what the idle decay sweep evicts next run).
 *
 * The temp gets a `.tmp` suffix, which also keeps it out of `iterate()` - that
 * filters on `.json`, so a leftover temp is never mistaken for a record.
 *
 * Returns false if the content could not be durably placed, in which case
 * whatever was already at `target` is left untouched.
 */
bool writeFileAtomically(const std::filesystem::path& target, std::string_view content) {
    std::filesystem::path tmp = target;
    tmp += ".tmp";
    {
        std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
        if (!out.good()) return false;
        out << content;
        out.flush();
        if (!out.good()) {  // out of space, or the write failed
            out.close();
            std::error_code ec;
            std::filesystem::remove(tmp, ec);
            return false;
        }
    }
    std::error_code ec;
    std::filesystem::rename(tmp, target, ec);
    if (ec) {
        std::filesystem::remove(tmp, ec);
        return false;
    }
    return true;
}

}  // namespace

// ─── IIndexAdapter defaults ─────────────────────────────────────────────────

void IIndexAdapter::replaceAll(
    const std::vector<std::pair<std::string, std::string>>& records) {
    // Write every record, then drop anything the store still holds that is not
    // among them - what the core used to do inline, so an adapter that predates
    // this method behaves exactly as it did.
    //
    // Note the one requirement this places on `iterate`: it has to name the
    // records it yields. Adapters are permitted to yield an empty key (the
    // record carries it, and the core parses), and such an adapter must
    // override this method - there is nothing here to name its orphans with.
    std::unordered_set<std::string_view> keep;
    keep.reserve(records.size());
    for (const auto& [cacheKey, _] : records) keep.insert(cacheKey);

    std::vector<std::string> stale;
    iterate([&](std::string_view cacheKey, std::string_view) {
        if (!cacheKey.empty() && keep.count(cacheKey) == 0) stale.emplace_back(cacheKey);
    });
    for (const auto& cacheKey : stale) removeEntry(cacheKey);
    for (const auto& [cacheKey, record] : records) putEntry(cacheKey, record);
}

// ─── FilesystemIndexAdapter ─────────────────────────────────────────────────

FilesystemIndexAdapter::FilesystemIndexAdapter(std::string indexFilePath)
    : indexFilePath_(std::move(indexFilePath)) {}

std::filesystem::path FilesystemIndexAdapter::indexDir() const {
    return std::filesystem::path(indexFilePath_).parent_path();
}

std::filesystem::path FilesystemIndexAdapter::generationPointerPath() const {
    return indexDir() / "entries.current";
}

// Generation 0 is the historical layout: tail records in `entries/`, no pack.
// Keeping that as a real generation rather than a separate mode means an index
// written by any older build needs no migration step to be readable.
std::filesystem::path FilesystemIndexAdapter::tailDir(uint64_t gen) const {
    return gen == 0 ? indexDir() / "entries"
                    : indexDir() / ("entries." + std::to_string(gen));
}

std::filesystem::path FilesystemIndexAdapter::packPath(uint64_t gen) const {
    return indexDir() / ("entries.pack." + std::to_string(gen));
}

std::filesystem::path FilesystemIndexAdapter::tailRecordPath(std::string_view cacheKey,
                                                             uint64_t gen) const {
    return tailDir(gen) / entryFileName(cacheKey);
}

std::filesystem::path FilesystemIndexAdapter::tombstonePath(std::string_view cacheKey,
                                                            uint64_t gen) const {
    return tailDir(gen) / tombstoneFileName(cacheKey);
}

void FilesystemIndexAdapter::setFollowsExternalWrites(bool follows) {
    std::lock_guard<std::mutex> lk(genMutex_);
    followsExternalWrites_ = follows;
    // Whatever we concluded before being told this was concluded under the
    // assumption we were alone.
    if (follows) gen_.reset();
}

uint64_t FilesystemIndexAdapter::generation() const {
    std::lock_guard<std::mutex> lk(genMutex_);
    if (gen_ && !followsExternalWrites_) return *gen_;
    uint64_t g = 0;
    std::ifstream in(generationPointerPath());
    if (in.good()) {
        std::string text((std::istreambuf_iterator<char>(in)),
                         std::istreambuf_iterator<char>());
        // A damaged pointer means falling back to generation 0, whose tail is
        // the historical `entries/` directory. That loses whatever a pack held,
        // which is why the pointer is only ever placed by an atomic rename.
        try {
            g = static_cast<uint64_t>(std::stoull(text));
        } catch (const std::exception&) {
            g = 0;
        }
    }
    gen_ = g;
    return g;
}

std::optional<std::string> FilesystemIndexAdapter::getEntry(std::string_view cacheKey) {
    const uint64_t gen = generation();

    // Tail first: it is newer than the pack by construction. A tombstone there
    // is the record's absence, stated positively, and must win over the pack.
    if (std::filesystem::exists(tombstonePath(cacheKey, gen))) return std::nullopt;
    if (auto content = readFileIfPresent(tailRecordPath(cacheKey, gen))) return content;

    // Falling through to a pack scan is not the hot path and cannot become one:
    // `getEntry` is only reached by the read-through refresh, and a read-through
    // index never gets a pack (see the note on `gen_`). It is implemented
    // faithfully anyway rather than returning nullopt, because a wrong "absent"
    // here reads as "another realm deleted it" and would drop a live entry.
    std::optional<std::string> found;
    forEachPackedRecord(packPath(gen), [&](std::string_view k, std::string_view record) {
        if (!found && k == cacheKey) found = std::string(record);
    });
    return found;
}

void FilesystemIndexAdapter::putEntry(std::string_view cacheKey, std::string_view recordJson) {
    const uint64_t gen = generation();
    mkdirs_ia(tailDir(gen).string());
    // Re-adding a key the pack has and the tail tombstoned: the tombstone has to
    // go, or the record it now shadows would read as absent.
    if (gen != 0) {
        std::error_code ec;
        std::filesystem::remove(tombstonePath(cacheKey, gen), ec);
    }
    if (!writeFileAtomically(tailRecordPath(cacheKey, gen), recordJson)) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_FLUSH_FAILED, log::reason("record-write"),
                log::str(MC_LOG_FIELD_CACHE_KEY, std::string(cacheKey)));
    }
}

void FilesystemIndexAdapter::removeEntry(std::string_view cacheKey) {
    const uint64_t gen = generation();
    std::error_code ec;
    std::filesystem::remove(tailRecordPath(cacheKey, gen), ec);
    // Generation 0 has no pack, so absence of a file already means absence of
    // the record and a tombstone would be litter. From generation 1 the pack
    // may hold the key, and only a tombstone can say it is gone.
    if (gen == 0) return;
    mkdirs_ia(tailDir(gen).string());
    if (!writeFileAtomically(tombstonePath(cacheKey, gen), std::string_view{})) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_FLUSH_FAILED, log::reason("record-write"),
                log::str(MC_LOG_FIELD_CACHE_KEY, std::string(cacheKey)));
    }
}

void FilesystemIndexAdapter::iterate(
    const std::function<void(std::string_view, std::string_view)>& fn) {
    const uint64_t gen = generation();

    // One listing up front, for filenames only. Both sets are needed before any
    // packed record is handed over: a tombstone must suppress the pack's copy,
    // and a tail record must supersede it. `iterate` can only push, so deciding
    // that after the fact is not an option.
    std::unordered_set<std::string> superseded;  // hashed filenames covered by the tail
    std::vector<std::filesystem::path> tailRecords;
    std::error_code ec;
    for (auto it = std::filesystem::directory_iterator(tailDir(gen), ec);
         !ec && it != std::filesystem::directory_iterator(); it.increment(ec)) {
        const auto& p = it->path();
        if (p.extension() == ".json") {
            superseded.insert(p.stem().string());
            tailRecords.push_back(p);
        } else if (p.extension() == ".del") {
            superseded.insert(p.stem().string());
        }
    }

    forEachPackedRecord(packPath(gen), [&](std::string_view cacheKey, std::string_view record) {
        if (superseded.count(entryFileStem(cacheKey))) return;
        // The pack frames each record with the key it was handed, so unlike a
        // tail file - whose name is a hash - this can report the real key.
        //
        // Note that suppressing here is what carries the tail's precedence, not
        // the order these two loops run in: a key the tail covers is never
        // yielded from the pack at all, so the core's last-writer-wins overlay
        // has nothing to arbitrate.
        fn(cacheKey, record);
    });

    for (const auto& p : tailRecords) {
        if (auto content = readFileIfPresent(p)) {
            // The key is carried inside the record JSON (CacheIndex owns
            // parsing); the adapter passes an empty key and the record, and the
            // core derives the key from the parsed record. The filename is a
            // hash, so it is not a usable key anyway.
            fn(std::string_view{}, *content);
        }
    }
}

std::optional<std::string> FilesystemIndexAdapter::getMeta() {
    std::ifstream in(indexFilePath_);
    if (!in.good()) return std::nullopt;
    std::string content((std::istreambuf_iterator<char>(in)),
                        std::istreambuf_iterator<char>());
    return content;
}

void FilesystemIndexAdapter::putMeta(std::string_view json) {
    auto parent = std::filesystem::path(indexFilePath_).parent_path();
    if (!parent.empty()) mkdirs_ia(parent.string());

    // Atomic for the reason in writeFileAtomically: a torn meta doc reads as no
    // meta doc, which silently resets `lastActiveAt` and so changes what the
    // idle decay sweep evicts on the next run.
    if (!writeFileAtomically(indexFilePath_, json)) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_FLUSH_FAILED, log::reason("meta-write"));
    }
}

void FilesystemIndexAdapter::replaceAll(
    const std::vector<std::pair<std::string, std::string>>& records) {
    const uint64_t from = generation();
    const uint64_t to = from + 1;

    mkdirs_ia(indexDir().string());

    std::string pack;
    size_t bytes = 0;
    for (const auto& [cacheKey, record] : records) bytes += cacheKey.size() + record.size() + 24;
    pack.reserve(bytes);
    for (const auto& [cacheKey, record] : records) pack += framePackedRecord(cacheKey, record);

    // Nothing is committed until the pointer moves, so a failure here leaves
    // generation `from` serving reads intact and complete.
    if (!writeFileAtomically(packPath(to), pack)) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_FLUSH_FAILED, log::reason("pack-write"));
        return;
    }
    if (!writeFileAtomically(generationPointerPath(), std::to_string(to))) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_FLUSH_FAILED, log::reason("generation-commit"));
        std::error_code ec;
        std::filesystem::remove(packPath(to), ec);
        return;
    }
    {
        std::lock_guard<std::mutex> lk(genMutex_);
        gen_ = to;
    }

    // Past the commit point everything below is housekeeping: the new pack is
    // authoritative and its tail is empty, so the old generation is unreachable
    // whether or not these succeed. Interrupted, it costs disk and nothing else,
    // and the next `replaceAll` will find it again.
    std::error_code ec;
    std::filesystem::remove_all(tailDir(from), ec);
    if (ec) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_FLUSH_FAILED, log::reason("record-prune"),
                log::str(MC_LOG_FIELD_ERROR, ec.message()));
    }
    ec.clear();
    std::filesystem::remove(packPath(from), ec);
}

// ─── Custom index-adapter factory registry ──────────────────────────────────

/**
 * The filesystem backend is registered here like any other, rather than being
 * reached by a special case in the core. That is what gives it a name callers
 * can ask for (`indexAdapterType = "filesystem"`), see reported by
 * `hasIndexAdapterFactory`, and - the reason it matters - override, since a
 * host that registers its own `"filesystem"` factory now replaces the default
 * instead of having no way to reach it.
 *
 * Seeded inside the accessor rather than by a static constructor so it cannot
 * lose a race with a user's registration during static initialisation.
 */
static std::unordered_map<std::string, IndexAdapterFactory>& indexFactoryRegistry() {
    static std::unordered_map<std::string, IndexAdapterFactory> registry = {
        {FilesystemIndexAdapter::kTypeName,
         [](const ScalarConfig& config) -> std::shared_ptr<IIndexAdapter> {
             // `indexFilePath` names the meta doc outright; `basePath` is the
             // cache root, which is what crosses the bridges. Either is enough.
             std::string path = configString(config, "indexFilePath", "");
             if (path.empty()) {
                 const std::string basePath = configString(config, "basePath", "");
                 path = basePath.empty() ? "index.json" : basePath + "/index.json";
             }
             return std::make_shared<FilesystemIndexAdapter>(std::move(path));
         }},
    };
    return registry;
}

void registerIndexAdapterFactory(const std::string& typeName, IndexAdapterFactory factory) {
    if (!typeName.empty() && factory) {
        indexFactoryRegistry()[typeName] = factory;
    }
}

std::shared_ptr<IIndexAdapter> createIndexAdapterFromFactory(const std::string& typeName,
                                                             const ScalarConfig& config) {
    auto& reg = indexFactoryRegistry();
    auto it = reg.find(typeName);
    if (it == reg.end()) return nullptr;
    return it->second(config);
}

bool hasIndexAdapterFactory(const std::string& typeName) {
    return indexFactoryRegistry().count(typeName) != 0;
}

}  // namespace mediacache
