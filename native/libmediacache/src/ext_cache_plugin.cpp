#include <mediacache/boundary.h>
#include <mediacache/ext_instances.h>
#include <mediacache/extension.h>
#include <mediacache/factory_registry.h>

#include <algorithm>
#include <cstddef>
#include <cstring>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <utility>

struct mc_cache_plugin {
    std::shared_ptr<mediacache::CachePlugin> plugin;
};

/**
 * What a hook sees of its request. Owned by the call, so a deferring host can
 * read it until completion; `source` is cleared when the hook's call is over,
 * after which reading the body fails rather than touching a stored body the
 * core has moved on from.
 */
struct mc_plugin_ctx {
    std::string url;
    std::string cacheKey;
    int64_t sizeBytes = -1;
    std::mutex mutex;
    const mediacache::PluginContext* source = nullptr;
};

namespace mediacache::ext {
namespace {

using Vtable = mc_cache_plugin_vtable_t;

constexpr const char* kKind = "cache-plugin";
constexpr size_t kRequiredSize = offsetof(Vtable, request_will_start);

Rejection validate(const Vtable* source, Vtable& out) {
    if (source == nullptr) return {"null-vtable", {}};
    if (!copyVtable(source, kRequiredSize, out)) {
        return {"struct-too-small", "struct_size " + std::to_string(source->struct_size) +
                                        ", needs at least " + std::to_string(kRequiredSize)};
    }
    if ((out.flags & ~MC_EXT_DEFERS) != 0) return {"unknown-flags", {}};
    return {};
}

/** Hands a hook its context, and takes the body away from it once the call is over. */
class ContextScope {
public:
    ContextScope(Call& call, const PluginContext& source) {
        auto ctx = std::make_shared<mc_plugin_ctx>();
        ctx->url = source.url;
        ctx->cacheKey = source.cacheKey;
        ctx->sizeBytes = source.sizeBytes;
        ctx->source = &source;
        ctx_ = call.keep(std::move(ctx));
    }
    ~ContextScope() {
        std::lock_guard<std::mutex> lock(ctx_->mutex);
        ctx_->source = nullptr;
    }
    ContextScope(const ContextScope&) = delete;
    ContextScope& operator=(const ContextScope&) = delete;

    const mc_plugin_ctx_t* get() const noexcept { return ctx_; }

private:
    mc_plugin_ctx* ctx_;
};

/** A C vtable behind `CachePlugin`. */
class CCachePlugin final : public CachePlugin {
public:
    CCachePlugin(const Vtable& vtable, void* self, std::string typeName,
                 std::shared_ptr<const FactoryData> origin)
        : vt_(vtable), self_(self), typeName_(std::move(typeName)), origin_(std::move(origin)) {
        if (vt_.attach != nullptr) vt_.attach(self_, &host_);
    }

    ~CCachePlugin() override {
        if (vt_.destroy != nullptr) vt_.destroy(self_);
    }

    std::string name() const override { return typeName_.empty() ? "c-extension" : typeName_; }

    void attachLog(const log::Logger& log) override { host_.setLog(log); }

    void requestWillStart(const PluginContext& ctx) override {
        if (vt_.request_will_start == nullptr) return;
        Call call = start("request_will_start");
        ContextScope scope(call, ctx);
        vt_.request_will_start(self_, scope.get(), call.get());
        proceedOn(call, call.wait());
    }

    std::string cacheKeyWillResolve(const PluginContext& ctx, const std::string& cacheKey) override {
        if (vt_.cache_key_will_resolve == nullptr) return cacheKey;
        Call call = start("cache_key_will_resolve");
        ContextScope scope(call, ctx);
        vt_.cache_key_will_resolve(self_, scope.get(), call.input(cacheKey), call.get());
        const Result& result = call.wait();
        proceedOn(call, result);
        if (result.status == MC_CALL_UNSUPPORTED || !result.hasBytes) return cacheKey;
        if (result.bytes.empty()) call.fail(MC_ERROR_EXTENSION_FAILED, "resolved an empty cache key");
        return result.bytes;
    }

    void cacheWillRead(const PluginContext& ctx, const std::string& filePath) override {
        if (vt_.cache_will_read == nullptr) return;
        Call call = start("cache_will_read");
        ContextScope scope(call, ctx);
        vt_.cache_will_read(self_, scope.get(), call.input(filePath), call.get());
        proceedOn(call, call.wait());
    }

    void cacheWillWrite(const PluginContext& ctx, const std::string& filePath) override {
        if (vt_.cache_will_write == nullptr) return;
        Call call = start("cache_will_write");
        ContextScope scope(call, ctx);
        vt_.cache_will_write(self_, scope.get(), call.input(filePath), call.get());
        proceedOn(call, call.wait());
    }

    bool cacheWillEvict(const PluginContext& ctx, const std::string& cacheKey) override {
        if (vt_.cache_will_evict == nullptr) return true;
        Call call = start("cache_will_evict");
        ContextScope scope(call, ctx);
        vt_.cache_will_evict(self_, scope.get(), call.input(cacheKey), call.get());
        const Result& result = call.wait();
        proceedOn(call, result);
        return result.status == MC_CALL_UNSUPPORTED || !result.hasInt || result.intValue != 0;
    }

    std::optional<GetResult> handlerDidError(const PluginContext& ctx,
                                             const std::string& errorMessage) override {
        if (vt_.handler_did_error == nullptr) return std::nullopt;
        Call call = start("handler_did_error");
        ContextScope scope(call, ctx);
        vt_.handler_did_error(self_, scope.get(), call.input(errorMessage), call.get());
        const Result& result = call.wait();
        if (result.status == MC_CALL_NOT_FOUND) return std::nullopt;
        proceedOn(call, result);
        if (result.status == MC_CALL_UNSUPPORTED || !result.hasBytes) return std::nullopt;
        if (result.bytes.empty()) call.fail(MC_ERROR_EXTENSION_FAILED, "answered with an empty cache key");
        if (!ctx.cacheMatch) return std::nullopt;
        return ctx.cacheMatch(result.bytes);
    }

private:
    Call start(const char* method) const {
        return Call(policyFor(vt_.flags, vt_.call_timeout_ms, host_.log()),
                    Site{kKind, typeName_, method});
    }

    // OK carries on, and so does UNSUPPORTED: the core does what it would with
    // no hook. Anything else is a status the hook has no use for.
    static void proceedOn(const Call& call, const Result& result) {
        if (result.status != MC_CALL_OK && result.status != MC_CALL_UNSUPPORTED) {
            call.unexpected(result.status);
        }
    }

    const Vtable vt_;
    void* const self_;
    const std::string typeName_;
    const std::shared_ptr<const FactoryData> origin_;
    mc_ext_host host_;
};

}  // namespace

std::shared_ptr<CachePlugin> takeCachePlugin(mc_cache_plugin_t handle) {
    if (handle == nullptr) return nullptr;
    std::shared_ptr<CachePlugin> plugin = std::move(handle->plugin);
    delete handle;
    return plugin;
}

}  // namespace mediacache::ext

using namespace mediacache;

extern "C" {

mc_str_t mc_plugin_ctx_url(const mc_plugin_ctx_t* ctx) {
    if (ctx == nullptr) return mc_str_t{nullptr, 0};
    return mc_str_t{ctx->url.data(), ctx->url.size()};
}

mc_str_t mc_plugin_ctx_cache_key(const mc_plugin_ctx_t* ctx) {
    if (ctx == nullptr) return mc_str_t{nullptr, 0};
    return mc_str_t{ctx->cacheKey.data(), ctx->cacheKey.size()};
}

int64_t mc_plugin_ctx_size(const mc_plugin_ctx_t* ctx) { return ctx != nullptr ? ctx->sizeBytes : -1; }

int64_t mc_plugin_ctx_read_range(const mc_plugin_ctx_t* ctx, int64_t from, int64_t to, uint8_t* dst) {
    MC_CAPI_ENTER();
    if (ctx == nullptr || dst == nullptr || from < 0 || to <= from) return -1;
    auto* live = const_cast<mc_plugin_ctx*>(ctx);
    std::lock_guard<std::mutex> lock(live->mutex);
    if (live->source == nullptr || !live->source->readRange) return -1;
    if (live->sizeBytes >= 0) {
        if (from >= live->sizeBytes) return 0;
        to = std::min(to, live->sizeBytes);
    }
    const auto bytes = live->source->readRange(from, to);
    if (!bytes.has_value()) return -1;
    const size_t n = std::min(bytes->size(), static_cast<size_t>(to - from));
    if (n > 0) std::memcpy(dst, bytes->data(), n);
    return static_cast<int64_t>(n);
    MC_CAPI_EXIT("mc_plugin_ctx_read_range", -1);
}

int mc_register_cache_plugin(const char* type_name, const mc_cache_plugin_vtable_t* vtable,
                             mc_ext_create_fn create, void* factory_data, mc_ext_release_fn release) {
    MC_CAPI_ENTER();
    constexpr const char* fn = "mc_register_cache_plugin";
    ext::Rejection rejection;
    mc_cache_plugin_vtable_t vt{};
    if (type_name == nullptr || *type_name == '\0') rejection = {"empty-type-name", {}};
    else if (create == nullptr) rejection = {"null-create", {}};
    else rejection = ext::validate(vtable, vt);
    if (rejection) {
        ext::reportRejection(fn, ext::kKind, type_name, rejection);
        return -1;
    }
    auto data = std::make_shared<const ext::FactoryData>(factory_data, release);
    const std::string name = type_name;
    cachePluginFactories().add(
        name, [vt, create, data, name](const ScalarConfig& config) -> std::shared_ptr<CachePlugin> {
            void* self = ext::createInstance(create, *data, ext::kKind, name, scalarConfigToJson(config));
            return std::make_shared<ext::CCachePlugin>(vt, self, name, data);
        });
    return 0;
    MC_CAPI_EXIT("mc_register_cache_plugin", -1);
}

int mc_unregister_cache_plugin(const char* type_name) {
    MC_CAPI_ENTER();
    if (type_name == nullptr) return 0;
    return unregisterCachePluginFactory(type_name) ? 1 : 0;
    MC_CAPI_EXIT("mc_unregister_cache_plugin", 0);
}

int mc_has_cache_plugin_factory(const char* type_name) {
    MC_CAPI_ENTER();
    if (type_name == nullptr) return 0;
    return hasCachePluginFactory(type_name) ? 1 : 0;
    MC_CAPI_EXIT("mc_has_cache_plugin_factory", 0);
}

mc_cache_plugin_t mc_cache_plugin_wrap(const mc_cache_plugin_vtable_t* vtable, void* self) {
    MC_CAPI_ENTER();
    mc_cache_plugin_vtable_t vt{};
    if (const ext::Rejection rejection = ext::validate(vtable, vt)) {
        ext::reportRejection("mc_cache_plugin_wrap", ext::kKind, nullptr, rejection);
        return nullptr;
    }
    auto handle = std::make_unique<mc_cache_plugin>();
    handle->plugin = std::make_shared<ext::CCachePlugin>(vt, self, std::string(), nullptr);
    return handle.release();
    MC_CAPI_EXIT("mc_cache_plugin_wrap", nullptr);
}

mc_cache_plugin_t mc_cache_plugin_create(const char* type_name, const char* config_json) {
    MC_CAPI_ENTER();
    if (type_name == nullptr || *type_name == '\0') {
        throw std::invalid_argument("mediacache: cache plugin type name is empty");
    }
    const ScalarConfig config = config_json != nullptr ? scalarConfigFromJson(config_json) : ScalarConfig{};
    auto plugin = createCachePluginFromFactory(type_name, config);
    if (!plugin) {
        throw std::invalid_argument(std::string("mediacache: unknown cache plugin type '") + type_name +
                                    "'");
    }
    auto handle = std::make_unique<mc_cache_plugin>();
    handle->plugin = std::move(plugin);
    return handle.release();
    MC_CAPI_EXIT("mc_cache_plugin_create", nullptr);
}

void mc_cache_plugin_release(mc_cache_plugin_t plugin) { delete plugin; }

}  // extern "C"
