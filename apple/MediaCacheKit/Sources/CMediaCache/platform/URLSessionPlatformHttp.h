#pragma once
// Public header: lives inside CMediaCache.framework/Headers/ so consumers
// of the prebuilt xcframework (RN / Flutter .mm code that builds a raw
// C++ MediaCache via cfg.http) can create the URLSession-based
// PlatformHttp without re-vendoring the C++ sources.
//
// The platform_http.h dependency resolves via the framework's
// Headers/mediacache/ subdirectory (injected post-archive by
// scripts/build_xcframework.sh).
#if __has_include(<CMediaCache/mediacache/platform_http.h>)
#   include <CMediaCache/mediacache/platform_http.h>
#else
#   include <mediacache/platform_http.h>
#endif
#include <memory>

namespace mediacache {
    std::shared_ptr<PlatformHttp> createURLSessionHttp();
}
