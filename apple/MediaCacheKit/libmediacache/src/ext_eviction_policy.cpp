#include <mediacache/boundary.h>
#include <mediacache/ext_instances.h>
#include <mediacache/extension.h>
#include <mediacache/factory_registry.h>

#include <nlohmann/json.hpp>

#include <cstddef>
#include <memory>
#include <stdexcept>
#include <string>
#include <utility>

struct mc_eviction_policy {
    std::shared_ptr<mediacache::IEvictionPolicy> policy;
};

namespace mediacache::ext {
namespace {

using Vtable = mc_eviction_policy_vtable_t;

constexpr const char* kKind = "eviction-policy";
constexpr size_t kRequiredSize =
    offsetof(Vtable, eviction_candidates) + sizeof(Vtable::eviction_candidates);

Rejection validate(const Vtable* source, Vtable& out) {
    if (source == nullptr) return {"null-vtable", {}};
    if (!copyVtable(source, kRequiredSize, out)) {
        return {"struct-too-small", "struct_size " + std::to_string(source->struct_size) +
                                        ", needs at least " + std::to_string(kRequiredSize)};
    }
    if ((out.flags & ~MC_EXT_DEFERS) != 0) return {"unknown-flags", {}};
    if (out.eviction_candidates == nullptr) return {"missing-method", "eviction_candidates"};
    if ((out.flags & MC_EXT_DEFERS) != 0 && out.on_access != nullptr) {
        return {"sync-only-method", "on_access"};
    }
    return {};
}

mc_str_t borrowed(std::string_view s) { return mc_str_t{s.data(), s.size()}; }

// The entry as a policy sees it. `str` decides whether its strings are
// borrowed or copied into a call.
template <typename Str>
mc_policy_entry_t viewOf(std::string_view key, const CacheEntry& entry, const mc_str_t* tags,
                         Str&& str) {
    mc_policy_entry_t view{};
    view.key = str(key);
    view.url = str(entry.url);
    view.parent_key = str(entry.parentCacheKey);
    view.tags = tags;
    view.tag_count = entry.tags.size();
    view.total_size = entry.totalSize;
    view.cached_bytes = entry.cachedBytes;
    view.created_at = entry.createdAt;
    view.last_accessed_at = entry.lastAccessedAt;
    view.expires_at = entry.expiresAt;
    view.access_count = entry.accessCount;
    view.score = entry.score;
    view.pinned = entry.pinned ? 1 : 0;
    view.complete = entry.complete ? 1 : 0;
    view.stale = entry.stale ? 1 : 0;
    return view;
}

std::vector<mc_str_t> tagsOf(const CacheEntry& entry) {
    std::vector<mc_str_t> tags;
    tags.reserve(entry.tags.size());
    for (const std::string& tag : entry.tags) tags.push_back(borrowed(tag));
    return tags;
}

/** A C vtable behind `IEvictionPolicy`. */
class CEvictionPolicy final : public IEvictionPolicy {
public:
    CEvictionPolicy(const Vtable& vtable, void* self, std::string typeName,
                    std::shared_ptr<const FactoryData> origin)
        : vt_(vtable), self_(self), typeName_(std::move(typeName)), origin_(std::move(origin)) {
        if (vt_.attach != nullptr) vt_.attach(self_, &host_);
    }

    ~CEvictionPolicy() override {
        if (vt_.destroy != nullptr) vt_.destroy(self_);
    }

    std::string type() const override { return typeName_.empty() ? "c-extension" : typeName_; }

    void attachLog(const log::Logger& log) override { host_.setLog(log); }

    void onAccess(CacheEntry& entry, int64_t nowMs) override {
        if (vt_.on_access == nullptr) {
            bookkeeping_.onAccess(entry, nowMs);
            return;
        }
        const std::vector<mc_str_t> tags = tagsOf(entry);
        const mc_policy_entry_t view =
            viewOf(entry.cacheKey, entry, tags.empty() ? nullptr : tags.data(), borrowed);
        mc_policy_access_t access{entry.score, entry.accessCount, entry.lastAccessedAt};
        vt_.on_access(self_, &view, &access, nowMs);
        entry.score = access.score;
        entry.accessCount = access.access_count;
        entry.lastAccessedAt = access.last_accessed_at;
    }

    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>& entries, int count) override {
        if (entries.empty() || count <= 0) return {};
        Call call = start("eviction_candidates");
        const auto str = [&call](std::string_view s) { return call.input(s); };

        std::vector<mc_policy_entry_t> views;
        views.reserve(entries.size());
        for (const auto& [key, entry] : entries) {
            const mc_str_t* tags = entry.tags.empty() ? nullptr : call.input(tagsOf(entry));
            views.push_back(viewOf(key, entry, tags, str));
        }
        const mc_policy_entry_t* first = call.keep(std::move(views));
        std::vector<const mc_policy_entry_t*> pointers(entries.size());
        for (size_t i = 0; i < pointers.size(); ++i) pointers[i] = first + i;
        const mc_policy_entry_t* const* list = call.keep(std::move(pointers));

        vt_.eviction_candidates(self_, list, entries.size(), count, call.get());
        const Result& result = call.wait();
        if (result.status != MC_CALL_OK) call.unexpected(result.status);
        if (result.rows.size() > static_cast<size_t>(count)) {
            call.fail(MC_ERROR_EXTENSION_FAILED, "pushed " + std::to_string(result.rows.size()) +
                                                     " keys, asked for at most " +
                                                     std::to_string(count));
        }
        std::vector<std::string> keys;
        keys.reserve(result.rows.size());
        for (const Row& row : result.rows) {
            if (row.arity != 1) call.fail(MC_ERROR_EXTENSION_FAILED, "pushed a row that is not a key");
            keys.push_back(row.first);
        }
        return keys;
    }

    std::optional<IndexQueryDescriptor> queryDescriptor() const override {
        if (vt_.query_descriptor == nullptr) return std::nullopt;
        Call call = start("query_descriptor");
        vt_.query_descriptor(self_, call.get());
        const Result& result = call.wait();
        if (result.status == MC_CALL_NOT_FOUND || result.status == MC_CALL_UNSUPPORTED) {
            return std::nullopt;
        }
        if (!result.hasBytes) call.fail(MC_ERROR_EXTENSION_FAILED, "completed without a descriptor");
        return descriptorFrom(call, result.bytes);
    }

private:
    Call start(const char* method) const {
        return Call(policyFor(vt_.flags, vt_.call_timeout_ms, host_.log()),
                    Site{kKind, typeName_, method});
    }

    static IndexQueryDescriptor descriptorFrom(const Call& call, const std::string& bytes) {
        const auto json = nlohmann::json::parse(bytes, nullptr, false);
        const auto orderBy = json.is_object() ? json.find("orderBy") : json.end();
        if (!json.is_object() || orderBy == json.end() || !orderBy->is_string() ||
            orderBy->get<std::string>().empty()) {
            call.fail(MC_ERROR_EXTENSION_FAILED, "descriptor is not an object with an orderBy");
        }
        IndexQueryDescriptor descriptor;
        descriptor.orderBy = orderBy->get<std::string>();
        if (const auto ascending = json.find("ascending"); ascending != json.end()) {
            if (!ascending->is_boolean()) call.fail(MC_ERROR_EXTENSION_FAILED, "ascending is not a boolean");
            descriptor.ascending = ascending->get<bool>();
        }
        if (const auto params = json.find("params"); params != json.end()) {
            if (!params->is_object()) call.fail(MC_ERROR_EXTENSION_FAILED, "params is not an object");
            descriptor.params = scalarConfigFromJson(params->dump());
        }
        return descriptor;
    }

    const Vtable vt_;
    void* const self_;
    const std::string typeName_;
    const std::shared_ptr<const FactoryData> origin_;
    mc_ext_host host_;
    // The bookkeeping a NULL on_access keeps: the built-ins all do the same.
    LRUEvictionPolicy bookkeeping_;
};

}  // namespace

std::shared_ptr<IEvictionPolicy> takeEvictionPolicy(mc_eviction_policy_t handle) {
    if (handle == nullptr) return nullptr;
    std::shared_ptr<IEvictionPolicy> policy = std::move(handle->policy);
    delete handle;
    return policy;
}

}  // namespace mediacache::ext

using namespace mediacache;

extern "C" {

int mc_register_eviction_policy(const char* type_name, const mc_eviction_policy_vtable_t* vtable,
                                mc_ext_create_fn create, void* factory_data,
                                mc_ext_release_fn release) {
    MC_CAPI_ENTER();
    constexpr const char* fn = "mc_register_eviction_policy";
    ext::Rejection rejection;
    mc_eviction_policy_vtable_t vt{};
    if (type_name == nullptr || *type_name == '\0') rejection = {"empty-type-name", {}};
    else if (create == nullptr) rejection = {"null-create", {}};
    else rejection = ext::validate(vtable, vt);
    if (rejection) {
        ext::reportRejection(fn, ext::kKind, type_name, rejection);
        return -1;
    }
    auto data = std::make_shared<const ext::FactoryData>(factory_data, release);
    const std::string name = type_name;
    evictionPolicyFactories().add(
        name, [vt, create, data, name](const ScalarConfig& config) -> std::shared_ptr<IEvictionPolicy> {
            void* self = ext::createInstance(create, *data, ext::kKind, name, scalarConfigToJson(config));
            return std::make_shared<ext::CEvictionPolicy>(vt, self, name, data);
        });
    return 0;
    MC_CAPI_EXIT("mc_register_eviction_policy", -1);
}

int mc_unregister_eviction_policy(const char* type_name) {
    MC_CAPI_ENTER();
    if (type_name == nullptr) return 0;
    return unregisterEvictionPolicyFactory(type_name) ? 1 : 0;
    MC_CAPI_EXIT("mc_unregister_eviction_policy", 0);
}

int mc_has_eviction_policy_factory(const char* type_name) {
    MC_CAPI_ENTER();
    if (type_name == nullptr) return 0;
    return hasEvictionPolicyFactory(type_name) ? 1 : 0;
    MC_CAPI_EXIT("mc_has_eviction_policy_factory", 0);
}

mc_eviction_policy_t mc_eviction_policy_wrap(const mc_eviction_policy_vtable_t* vtable, void* self) {
    MC_CAPI_ENTER();
    mc_eviction_policy_vtable_t vt{};
    if (const ext::Rejection rejection = ext::validate(vtable, vt)) {
        ext::reportRejection("mc_eviction_policy_wrap", ext::kKind, nullptr, rejection);
        return nullptr;
    }
    auto handle = std::make_unique<mc_eviction_policy>();
    handle->policy = std::make_shared<ext::CEvictionPolicy>(vt, self, std::string(), nullptr);
    return handle.release();
    MC_CAPI_EXIT("mc_eviction_policy_wrap", nullptr);
}

mc_eviction_policy_t mc_eviction_policy_create(const char* type_name, const char* config_json) {
    MC_CAPI_ENTER();
    if (type_name == nullptr || *type_name == '\0') {
        throw std::invalid_argument("mediacache: eviction policy type name is empty");
    }
    const ScalarConfig config = config_json != nullptr ? scalarConfigFromJson(config_json) : ScalarConfig{};
    auto policy = createEvictionPolicyFromFactory(type_name, config);
    if (!policy) {
        throw std::invalid_argument(std::string("mediacache: unknown eviction policy type '") +
                                    type_name + "'");
    }
    auto handle = std::make_unique<mc_eviction_policy>();
    handle->policy = std::move(policy);
    return handle.release();
    MC_CAPI_EXIT("mc_eviction_policy_create", nullptr);
}

void mc_eviction_policy_release(mc_eviction_policy_t policy) { delete policy; }

}  // extern "C"
