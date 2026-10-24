#include <mediacache/mediacache.h>

#include "include/CMediaCacheTestSupport.h"

extern "C" int mc_test_create_with_urlsession(const char* basePath,
                                              const char* indexAdapterType) {
    mc_config_t config;
    mc_config_init(&config);
    config.base_path = basePath;
    config.index_adapter_type = indexAdapterType;
    mc_cache_t cache = mc_create_with_urlsession(&config);
    if (cache == nullptr) return 0;
    mc_destroy(cache);
    return 1;
}

extern "C" const char* mc_test_last_error(void) {
    return mc_last_error();
}
