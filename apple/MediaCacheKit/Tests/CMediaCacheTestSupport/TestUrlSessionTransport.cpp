#include <mediacache/mediacache.h>

#include "include/CMediaCacheTestSupport.h"

extern "C" int mc_test_create_with_urlsession_transport(const char* basePath, int cookies) {
    mc_http_transport_t transport = mc_http_transport_urlsession(cookies);
    if (transport == nullptr) return 0;
    mc_config_t config;
    mc_config_init(&config);
    config.base_path = basePath;
    config.http = transport;
    mc_cache_t cache = mc_create(&config);
    mc_http_transport_release(transport);
    if (cache == nullptr) return 0;
    mc_destroy(cache);
    return 1;
}

extern "C" const char* mc_test_last_error(void) {
    return mc_last_error();
}
