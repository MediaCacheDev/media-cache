#include <mediacache/boundary.h>
#include <mediacache/ext_instances.h>
#include <mediacache/extension.h>
#include <mediacache/factory_registry.h>

#include <cstddef>
#include <memory>
#include <string>
#include <utility>
#include <vector>

struct mc_index_adapter {
    std::shared_ptr<mediacache::IIndexAdapter> adapter;
};

namespace mediacache::ext {
namespace {

using Vtable = mc_index_adapter_vtable_t;

constexpr const char* kKind = "index-adapter";
constexpr size_t kRequiredSize = offsetof(Vtable, put_meta) + sizeof(Vtable::put_meta);
constexpr uint32_t kKnownCaps =
    MC_INDEX_CAP_GRANULAR_CHUNKS | MC_INDEX_CAP_QUERY | MC_INDEX_CAP_ATOMIC;

Rejection validate(const Vtable* source, Vtable& out) {
    if (source == nullptr) return {"null-vtable", {}};
    if (!copyVtable(source, kRequiredSize, out)) {
        return {"struct-too-small", "struct_size " + std::to_string(source->struct_size) +
                                        ", needs at least " + std::to_string(kRequiredSize)};
    }
    if ((out.flags & ~MC_EXT_DEFERS) != 0) return {"unknown-flags", {}};
    if ((out.caps & ~kKnownCaps) != 0) return {"unknown-caps", {}};

    const std::pair<bool, const char*> required[] = {
        {out.get_entry != nullptr, "get_entry"},
        {out.put_entry != nullptr, "put_entry"},
        {out.remove_entry != nullptr, "remove_entry"},
        {out.iterate != nullptr, "iterate"},
        {out.get_meta != nullptr, "get_meta"},
        {out.put_meta != nullptr, "put_meta"},
    };
    for (const auto& [present, name] : required) {
        if (!present) return {"missing-method", name};
    }
    if ((out.caps & MC_INDEX_CAP_GRANULAR_CHUNKS) != 0) {
        const std::pair<bool, const char*> chunks[] = {
            {out.put_chunk != nullptr, "put_chunk"},
            {out.remove_chunk != nullptr, "remove_chunk"},
            {out.remove_chunks != nullptr, "remove_chunks"},
            {out.iterate_chunks != nullptr, "iterate_chunks"},
        };
        for (const auto& [present, name] : chunks) {
            if (!present) {
                return {"incomplete-cap", std::string("MC_INDEX_CAP_GRANULAR_CHUNKS needs ") + name};
            }
        }
    }
    if ((out.caps & MC_INDEX_CAP_QUERY) != 0 && out.eviction_candidates == nullptr) {
        return {"incomplete-cap", "MC_INDEX_CAP_QUERY needs eviction_candidates"};
    }
    return {};
}

/** A C vtable behind `IIndexAdapter`. */
class CIndexAdapter final : public IIndexAdapter {
public:
    CIndexAdapter(const Vtable& vtable, void* self, std::string typeName,
                  std::shared_ptr<const FactoryData> origin)
        : vt_(vtable), self_(self), typeName_(std::move(typeName)), origin_(std::move(origin)) {
        if (vt_.attach != nullptr) vt_.attach(self_, &host_);
    }

    ~CIndexAdapter() override {
        if (vt_.destroy != nullptr) vt_.destroy(self_);
    }

    void attachLog(const log::Logger& log) override { host_.setLog(log); }

    std::optional<std::string> getEntry(std::string_view cacheKey) override {
        Call call = start("get_entry");
        vt_.get_entry(self_, call.input(cacheKey), call.get());
        return recordOrAbsent(call, call.wait());
    }

    void putEntry(std::string_view cacheKey, std::string_view recordJson) override {
        Call call = start("put_entry");
        vt_.put_entry(self_, call.input(cacheKey), call.input(recordJson), call.get());
        requireOk(call, call.wait());
    }

    void removeEntry(std::string_view cacheKey) override {
        Call call = start("remove_entry");
        vt_.remove_entry(self_, call.input(cacheKey), call.get());
        requireOkOrAbsent(call, call.wait());
    }

    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override {
        Call call = start("iterate");
        vt_.iterate(self_, call.get());
        const Result& result = call.wait();
        requireOk(call, result);
        for (const Row& row : rowsOf(call, result, 2)) fn(row.first, row.second);
    }

    std::optional<std::string> getMeta() override {
        Call call = start("get_meta");
        vt_.get_meta(self_, call.get());
        return recordOrAbsent(call, call.wait());
    }

    void putMeta(std::string_view json) override {
        Call call = start("put_meta");
        vt_.put_meta(self_, call.input(json), call.get());
        requireOk(call, call.wait());
    }

    void replaceAll(const std::vector<std::pair<std::string, std::string>>& records) override {
        if (vt_.replace_all == nullptr) return IIndexAdapter::replaceAll(records);
        Call call = start("replace_all");
        std::vector<mc_str_t> keys;
        std::vector<mc_str_t> values;
        keys.reserve(records.size());
        values.reserve(records.size());
        for (const auto& [key, record] : records) {
            keys.push_back(mc_str_t{key.data(), key.size()});
            values.push_back(mc_str_t{record.data(), record.size()});
        }
        const mc_str_t* keyArray = call.input(std::move(keys));
        const mc_str_t* valueArray = call.input(std::move(values));
        vt_.replace_all(self_, keyArray, valueArray, records.size(), call.get());
        const Result& result = call.wait();
        if (result.status == MC_CALL_UNSUPPORTED) return IIndexAdapter::replaceAll(records);
        requireOk(call, result);
    }

    void setFollowsExternalWrites(bool follows) override {
        if (vt_.set_follows_external_writes != nullptr) {
            vt_.set_follows_external_writes(self_, follows ? 1 : 0);
        }
    }

    void putChunk(std::string_view parentCacheKey, std::string_view chunkId,
                  std::string_view chunkJson) override {
        if (!hasCap(MC_INDEX_CAP_GRANULAR_CHUNKS)) return;
        Call call = start("put_chunk");
        vt_.put_chunk(self_, call.input(parentCacheKey), call.input(chunkId), call.input(chunkJson),
                      call.get());
        requireOk(call, call.wait());
    }

    void removeChunk(std::string_view parentCacheKey, std::string_view chunkId) override {
        if (!hasCap(MC_INDEX_CAP_GRANULAR_CHUNKS)) return;
        Call call = start("remove_chunk");
        vt_.remove_chunk(self_, call.input(parentCacheKey), call.input(chunkId), call.get());
        requireOkOrAbsent(call, call.wait());
    }

    void removeChunks(std::string_view parentCacheKey) override {
        if (!hasCap(MC_INDEX_CAP_GRANULAR_CHUNKS)) return;
        Call call = start("remove_chunks");
        vt_.remove_chunks(self_, call.input(parentCacheKey), call.get());
        requireOkOrAbsent(call, call.wait());
    }

    void iterateChunks(const std::function<void(std::string_view, std::string_view,
                                                std::string_view)>& fn) override {
        if (!hasCap(MC_INDEX_CAP_GRANULAR_CHUNKS)) return;
        Call call = start("iterate_chunks");
        vt_.iterate_chunks(self_, call.get());
        const Result& result = call.wait();
        requireOk(call, result);
        for (const Row& row : rowsOf(call, result, 3)) fn(row.first, row.second, row.third);
    }

    std::vector<std::string> evictionCandidates(const IndexQueryDescriptor& descriptor, int count,
                                                const IndexEvictionFilters& filters) override {
        if (!hasCap(MC_INDEX_CAP_QUERY)) return {};
        Call call = start("eviction_candidates");
        const mc_index_query_t query{call.input(descriptor.orderBy), descriptor.ascending ? 1 : 0,
                                     call.input(scalarConfigToJson(descriptor.params))};
        const mc_index_filters_t cFilters{filters.excludePinned ? 1 : 0, filters.notExpired ? 1 : 0};
        vt_.eviction_candidates(self_, query, count, cFilters, call.get());
        const Result& result = call.wait();
        if (result.status == MC_CALL_UNSUPPORTED) return {};
        requireOk(call, result);
        std::vector<std::string> keys;
        for (const Row& row : rowsOf(call, result, 1)) keys.push_back(row.first);
        return keys;
    }

    Caps caps() const override {
        return Caps{hasCap(MC_INDEX_CAP_GRANULAR_CHUNKS), hasCap(MC_INDEX_CAP_QUERY),
                    hasCap(MC_INDEX_CAP_ATOMIC)};
    }

private:
    Call start(const char* method) const {
        return Call(policyFor(vt_.flags, vt_.call_timeout_ms, host_.log()),
                    Site{kKind, typeName_, method});
    }

    bool hasCap(uint32_t cap) const noexcept { return (vt_.caps & cap) != 0; }

    static void requireOk(const Call& call, const Result& result) {
        if (result.status != MC_CALL_OK) call.unexpected(result.status);
    }

    static void requireOkOrAbsent(const Call& call, const Result& result) {
        if (result.status != MC_CALL_OK && result.status != MC_CALL_NOT_FOUND) {
            call.unexpected(result.status);
        }
    }

    static std::optional<std::string> recordOrAbsent(const Call& call, const Result& result) {
        if (result.status == MC_CALL_NOT_FOUND) return std::nullopt;
        requireOk(call, result);
        if (!result.hasBytes) call.fail(MC_ERROR_EXTENSION_FAILED, "completed without a record");
        return result.bytes;
    }

    // Every row must have the arity the method documents; a short one would
    // otherwise surface as an empty key or record somewhere far from here.
    static const std::vector<Row>& rowsOf(const Call& call, const Result& result, int arity) {
        for (const Row& row : result.rows) {
            if (row.arity != arity) {
                call.fail(MC_ERROR_EXTENSION_FAILED, "pushed a row of " + std::to_string(row.arity) +
                                                         " strings where " + std::to_string(arity) +
                                                         " belong");
            }
        }
        return result.rows;
    }

    const Vtable vt_;
    void* const self_;
    const std::string typeName_;
    const std::shared_ptr<const FactoryData> origin_;
    mc_ext_host host_;
};

}  // namespace

std::shared_ptr<IIndexAdapter> takeIndexAdapter(mc_index_adapter_t handle) {
    if (handle == nullptr) return nullptr;
    std::shared_ptr<IIndexAdapter> adapter = std::move(handle->adapter);
    delete handle;
    return adapter;
}

}  // namespace mediacache::ext

using namespace mediacache;

extern "C" {

int mc_register_index_adapter(const char* type_name, const mc_index_adapter_vtable_t* vtable,
                              mc_ext_create_fn create, void* factory_data,
                              mc_ext_release_fn release) {
    MC_CAPI_ENTER();
    constexpr const char* fn = "mc_register_index_adapter";
    ext::Rejection rejection;
    mc_index_adapter_vtable_t vt{};
    if (type_name == nullptr || *type_name == '\0') rejection = {"empty-type-name", {}};
    else if (create == nullptr) rejection = {"null-create", {}};
    else rejection = ext::validate(vtable, vt);
    if (rejection) {
        ext::reportRejection(fn, ext::kKind, type_name, rejection);
        return -1;
    }
    auto data = std::make_shared<const ext::FactoryData>(factory_data, release);
    const std::string name = type_name;
    indexAdapterFactories().add(
        name, [vt, create, data, name](const ScalarConfig& config) -> std::shared_ptr<IIndexAdapter> {
            void* self = ext::createInstance(create, *data, ext::kKind, name, scalarConfigToJson(config));
            return std::make_shared<ext::CIndexAdapter>(vt, self, name, data);
        });
    return 0;
    MC_CAPI_EXIT("mc_register_index_adapter", -1);
}

int mc_unregister_index_adapter(const char* type_name) {
    MC_CAPI_ENTER();
    if (type_name == nullptr) return 0;
    return unregisterIndexAdapterFactory(type_name) ? 1 : 0;
    MC_CAPI_EXIT("mc_unregister_index_adapter", 0);
}

mc_index_adapter_t mc_index_adapter_wrap(const mc_index_adapter_vtable_t* vtable, void* self) {
    MC_CAPI_ENTER();
    mc_index_adapter_vtable_t vt{};
    if (const ext::Rejection rejection = ext::validate(vtable, vt)) {
        ext::reportRejection("mc_index_adapter_wrap", ext::kKind, nullptr, rejection);
        return nullptr;
    }
    auto handle = std::make_unique<mc_index_adapter>();
    handle->adapter = std::make_shared<ext::CIndexAdapter>(vt, self, std::string(), nullptr);
    return handle.release();
    MC_CAPI_EXIT("mc_index_adapter_wrap", nullptr);
}

void mc_index_adapter_release(mc_index_adapter_t adapter) { delete adapter; }

}  // extern "C"
