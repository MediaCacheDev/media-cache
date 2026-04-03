#pragma once
#include <mediacache/platform_http.h>
#include <memory>

namespace mediacache {
    std::shared_ptr<PlatformHttp> createURLSessionHttp();
}
