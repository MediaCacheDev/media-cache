#include "mediacache.h"
#include "MediaCacheNativeSpec.h"

namespace facebook::react {

std::shared_ptr<TurboModule> mediacache_ModuleProvider(
    const std::string &moduleName,
    const JavaTurboModule::InitParams &params) {
  return MediaCacheNativeSpec_ModuleProvider(moduleName, params);
}

} // namespace facebook::react
