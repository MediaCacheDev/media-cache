#include <mediacache/index_adapter.h>
#include <functional>
#include <cstdint>
#include <mediacache/cache_key.h>

#include <fstream>
#include <sstream>
#include <iomanip>
#include <unordered_map>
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

// FNV-1a hash → 16-hex filename, matching CacheIndex's legacy `entryFileName`
// so an index written by the pre-adapter build still loads.
std::string entryFileName(std::string_view key) {
    uint64_t h = fnv1a64(std::string(key));
    std::ostringstream oss;
    oss << std::hex << std::setfill('0') << std::setw(16) << h << ".json";
    return oss.str();
}

}  // namespace

// ─── FilesystemIndexAdapter ─────────────────────────────────────────────────

FilesystemIndexAdapter::FilesystemIndexAdapter(std::string indexFilePath)
    : indexFilePath_(std::move(indexFilePath)) {}

std::filesystem::path FilesystemIndexAdapter::entriesDir() const {
    return std::filesystem::path(indexFilePath_).parent_path() / "entries";
}

std::filesystem::path FilesystemIndexAdapter::entryPath(std::string_view key) const {
    return entriesDir() / entryFileName(key);
}

std::optional<std::string> FilesystemIndexAdapter::getEntry(std::string_view key) {
    std::ifstream in(entryPath(key));
    if (!in.good()) return std::nullopt;
    std::string content((std::istreambuf_iterator<char>(in)),
                        std::istreambuf_iterator<char>());
    return content;
}

void FilesystemIndexAdapter::putEntry(std::string_view key, std::string_view recordJson) {
    auto dir = entriesDir();
    mkdirs_ia(dir.string());
    std::ofstream out(entryPath(key));
    out << recordJson;
}

void FilesystemIndexAdapter::removeEntry(std::string_view key) {
    std::error_code ec;
    std::filesystem::remove(entryPath(key), ec);
}

void FilesystemIndexAdapter::iterate(
    const std::function<void(std::string_view, std::string_view)>& fn) {
    auto dir = entriesDir();
    std::error_code ec;
    for (auto it = std::filesystem::directory_iterator(dir, ec);
         !ec && it != std::filesystem::directory_iterator(); it.increment(ec)) {
        const auto& p = it->path();
        if (p.extension() != ".json") continue;
        std::ifstream f(p);
        if (!f.good()) continue;
        std::string content((std::istreambuf_iterator<char>(f)),
                            std::istreambuf_iterator<char>());
        // The key is carried inside the record JSON (CacheIndex owns parsing);
        // the adapter passes an empty key and the record, and the core derives
        // the key from the parsed record. The filesystem filename is a hash, so
        // it is not a usable key anyway.
        fn(std::string_view{}, content);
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

    // Written to a sibling temp and renamed over the target, because `rename(2)`
    // within a directory is atomic: a reader sees either the whole previous doc
    // or the whole new one, never a truncated prefix. A plain truncating write
    // could be interrupted, and `load()` treats an unparseable meta doc as
    // absent — which silently resets `lastActiveAt` and so changes what the idle
    // decay sweep evicts on the next run. That window was small while this file
    // held two scalars; it is not small now that it can carry the consolidated
    // entry snapshot.
    const std::string tmpPath = indexFilePath_ + ".tmp";
    {
        std::ofstream out(tmpPath, std::ios::binary | std::ios::trunc);
        if (!out.good()) return;
        out << json;
        out.flush();
        if (!out.good()) {  // no space, or the write failed — leave the old doc
            out.close();
            std::error_code ec;
            std::filesystem::remove(tmpPath, ec);
            return;
        }
    }
    std::error_code ec;
    std::filesystem::rename(tmpPath, indexFilePath_, ec);
    if (ec) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_FLUSH_FAILED, log::reason("meta-rename"),
                log::str(MC_LOG_FIELD_ERROR, ec.message()));
        std::filesystem::remove(tmpPath, ec);
    }
}

// ─── Custom index-adapter factory registry ──────────────────────────────────

static std::unordered_map<std::string, IndexAdapterFactory>& indexFactoryRegistry() {
    static std::unordered_map<std::string, IndexAdapterFactory> registry;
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
