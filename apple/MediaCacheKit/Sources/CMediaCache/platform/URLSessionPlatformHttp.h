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
    /// `cookies` decides whether these requests take part in the app's shared
    /// cookie storage - sending what `URLSession` has stored for the host and
    /// learning whatever `Set-Cookie` comes back. On by default, which is
    /// `URLSession`'s own default and what the Android SDK now matches. Pass
    /// false for a cache that must never present ambient credentials.
    ///
    /// Either way, a `Cookie` header supplied with a request wins: that request
    /// is opted out of cookie storage so nothing substitutes the caller's
    /// choice.
    std::shared_ptr<PlatformHttp> createURLSessionHttp(bool cookies = true);
}
