#ifndef MEDIACACHE_FACTORY_REGISTRY_H
#define MEDIACACHE_FACTORY_REGISTRY_H

#include "log_events.h"
#include "logging.h"
#include "scalar_config.h"

#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <utility>

namespace mediacache {

struct IStorageAdapter;
struct IIndexAdapter;
class IEvictionPolicy;
class CachePlugin;
class ICacheStrategy;

/**
 * A name -> factory table, safe to register into, unregister from and create
 * from on any thread at any time.
 *
 * Built-ins are seeded at construction and can be overridden by registering
 * the same name; unregistering the override brings the built-in back, while a
 * built-in itself cannot be unregistered. Factories are `std::function` so the
 * C shims can capture a host's vtable and user data; the public register
 * functions still take plain function pointers, which convert.
 *
 * `create` copies the factory out and calls it unlocked, so a factory may
 * itself use the registry, and a slow one blocks nobody else.
 */
template <typename Product>
class FactoryRegistry {
public:
    using Factory = std::function<std::shared_ptr<Product>(const ScalarConfig&)>;

    explicit FactoryRegistry(const char* kind,
                             std::unordered_map<std::string, Factory> builtIns = {})
        : kind_(kind), builtIns_(std::move(builtIns)) {}

    /** Ignores an empty name or factory. */
    void add(const std::string& typeName, Factory factory) {
        if (typeName.empty() || !factory) return;
        // Dropped after unlocking: destroying a C registration's factory can
        // release the host's factory data, which must not run under our lock.
        Factory replaced;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            Factory& slot = registered_[typeName];
            replaced = std::move(slot);
            slot = std::move(factory);
        }
        if (builtIns_.count(typeName) != 0) {
            MC_INFO(log::Logger(), MC_LOG_EVENT_EXTENSION_BUILTIN_OVERRIDDEN,
                    log::str(MC_LOG_FIELD_EXTENSION_KIND, kind_),
                    log::str(MC_LOG_FIELD_TYPE_NAME, typeName));
        }
    }

    /** Whether a registration was removed. Caches already created keep theirs. */
    bool remove(const std::string& typeName) {
        Factory removed;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            auto it = registered_.find(typeName);
            if (it == registered_.end()) return false;
            removed = std::move(it->second);
            registered_.erase(it);
        }
        return true;
    }

    bool has(const std::string& typeName) const {
        std::lock_guard<std::mutex> lock(mutex_);
        return registered_.count(typeName) != 0 || builtIns_.count(typeName) != 0;
    }

    /** Null when nothing is registered under `typeName`. */
    std::shared_ptr<Product> create(const std::string& typeName, const ScalarConfig& config) const {
        Factory factory;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (auto it = registered_.find(typeName); it != registered_.end()) {
                factory = it->second;
            } else if (auto builtIn = builtIns_.find(typeName); builtIn != builtIns_.end()) {
                factory = builtIn->second;
            }
        }
        return factory ? factory(config) : nullptr;
    }

private:
    const char* kind_;
    // Written only by the constructor, so read without the lock.
    const std::unordered_map<std::string, Factory> builtIns_;
    mutable std::mutex mutex_;
    std::unordered_map<std::string, Factory> registered_;
};

// The registries behind the public register / create / has functions. Each is
// seeded inside its accessor rather than by a static constructor, so it cannot
// lose a race with a registration made during static initialisation, and never
// destroyed, so a C registration's release never runs at process exit, when
// the host runtime it calls into may already be gone.
FactoryRegistry<IStorageAdapter>& storageAdapterFactories();
FactoryRegistry<IIndexAdapter>& indexAdapterFactories();
FactoryRegistry<IEvictionPolicy>& evictionPolicyFactories();
FactoryRegistry<CachePlugin>& cachePluginFactories();
// Excludes the built-in strategy types, which are not factories.
FactoryRegistry<ICacheStrategy>& cacheStrategyFactories();

}  // namespace mediacache

#endif  // MEDIACACHE_FACTORY_REGISTRY_H
