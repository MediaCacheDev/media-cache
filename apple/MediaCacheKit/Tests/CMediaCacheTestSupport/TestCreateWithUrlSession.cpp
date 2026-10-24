// Built against the core's own mc_config_t rather than CMediaCache.h's copy of
// it, so a test of the C constructor exercises the layout the core reads.
#include <mediacache/mediacache.h>

#include "include/CMediaCacheTestSupport.h"

extern "C" void* mc_test_create_with_urlsession(const char* basePath,
                                                const char* indexAdapterType) {
    mc_config_t config;
    mc_config_init(&config);
    config.base_path = basePath;
    config.index_adapter_type = indexAdapterType;
    return mc_create_with_urlsession(&config);
}

extern "C" const char* mc_test_last_error(void) {
    return mc_last_error();
}
