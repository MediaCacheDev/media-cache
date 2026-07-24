#include "MediaCacheInstanceRegistry.h"

// Cross-platform header lookup for libmediacache:
//   - iOS pulls it as a CocoaPods framework: `<CMediaCache/mediacache/...>`
//   - Android prefab exposes it as a plain `<mediacache/...>` include
// `__has_include` lets one source file serve both bindings without a
// platform-conditional CMake/podspec setup.
#if __has_include(<CMediaCache/mediacache/media_cache.h>)
#include <CMediaCache/mediacache/media_cache.h>
#else
#include <mediacache/media_cache.h>
#endif

namespace mediacache::rn {

std::mutex& InstanceRegistry::mutex() {
  // Function-local static — guaranteed thread-safe initialisation under
  // C++11+, no destruction-order surprises across translation units.
  static std::mutex m;
  return m;
}

std::unordered_map<int, mediacache::MediaCache*>& InstanceRegistry::map() {
  static std::unordered_map<int, mediacache::MediaCache*> m;
  return m;
}

void InstanceRegistry::registerCache(int instanceId, mediacache::MediaCache* cache) {
  if (cache == nullptr) return;
  std::lock_guard<std::mutex> lock(mutex());
  map()[instanceId] = cache;
}

void InstanceRegistry::unregisterCache(int instanceId) {
  std::lock_guard<std::mutex> lock(mutex());
  map().erase(instanceId);
}

mediacache::MediaCache* InstanceRegistry::lookup(int instanceId) {
  std::lock_guard<std::mutex> lock(mutex());
  auto it = map().find(instanceId);
  return it == map().end() ? nullptr : it->second;
}

}  // namespace mediacache::rn
