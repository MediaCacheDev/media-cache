#include <mediacache/boundary.h>
#include <mediacache/cache_plugin.h>
#include <mediacache/cache_strategy.h>
#include <mediacache/eviction_policy.h>
#include <mediacache/ext_instances.h>
#include <mediacache/scalar_config.h>

#include <memory>
#include <stdexcept>
#include <string>
#include <utility>

struct mc_eviction_policy {
    std::shared_ptr<mediacache::IEvictionPolicy> policy;
};

struct mc_cache_plugin {
    std::shared_ptr<mediacache::CachePlugin> plugin;
};

namespace mediacache::ext {

std::shared_ptr<IEvictionPolicy> takeEvictionPolicy(mc_eviction_policy_t handle) {
    if (handle == nullptr) return nullptr;
    std::shared_ptr<IEvictionPolicy> policy = std::move(handle->policy);
    delete handle;
    return policy;
}

std::shared_ptr<CachePlugin> takeCachePlugin(mc_cache_plugin_t handle) {
    if (handle == nullptr) return nullptr;
    std::shared_ptr<CachePlugin> plugin = std::move(handle->plugin);
    delete handle;
    return plugin;
}

}  // namespace mediacache::ext

using namespace mediacache;

namespace {

ScalarConfig configOf(const char* configJson) {
    return configJson != nullptr ? scalarConfigFromJson(configJson) : ScalarConfig{};
}

}  // namespace

extern "C" {

int mc_has_eviction_policy_factory(const char* type_name) {
    MC_CAPI_ENTER();
    if (type_name == nullptr) return 0;
    return hasEvictionPolicyFactory(type_name) ? 1 : 0;
    MC_CAPI_EXIT("mc_has_eviction_policy_factory", 0);
}

mc_eviction_policy_t mc_eviction_policy_create(const char* type_name, const char* config_json) {
    MC_CAPI_ENTER();
    if (type_name == nullptr || *type_name == '\0') {
        throw std::invalid_argument("mediacache: eviction policy type name is empty");
    }
    auto policy = createEvictionPolicyFromFactory(type_name, configOf(config_json));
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

int mc_has_cache_plugin_factory(const char* type_name) {
    MC_CAPI_ENTER();
    if (type_name == nullptr) return 0;
    return hasCachePluginFactory(type_name) ? 1 : 0;
    MC_CAPI_EXIT("mc_has_cache_plugin_factory", 0);
}

mc_cache_plugin_t mc_cache_plugin_create(const char* type_name, const char* config_json) {
    MC_CAPI_ENTER();
    if (type_name == nullptr || *type_name == '\0') {
        throw std::invalid_argument("mediacache: cache plugin type name is empty");
    }
    auto plugin = createCachePluginFromFactory(type_name, configOf(config_json));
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

int mc_has_cache_strategy_factory(const char* type_name) {
    MC_CAPI_ENTER();
    if (type_name == nullptr) return 0;
    return hasCacheStrategyFactory(type_name) ? 1 : 0;
    MC_CAPI_EXIT("mc_has_cache_strategy_factory", 0);
}

}  // extern "C"
