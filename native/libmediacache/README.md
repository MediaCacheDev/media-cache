<p align="center">
  <a href="https://mediacache.dev"><img src="https://raw.githubusercontent.com/MediaCacheDev/media-cache/main/website/static/img/mediacache-logo.png" alt="MediaCache" width="220" /></a>
</p>

# libmediacache

**The C++17 core of [MediaCache](https://mediacache.dev).**

The engine under the iOS, Android, React Native, Capacitor and Flutter bindings,
and usable on its own from any C++ application on macOS, Linux and Windows.
Caching, eviction, negative caching, streaming sessions with byte-range serving,
prefetching, events and metrics, behind a C++ API and a C ABI for bindings.

The core ships no HTTP client: you inject one. A reference cURL backend is
included as `MediaCache::curl_http`.

**Docs:** [mediacache.dev](https://mediacache.dev) · **Source:** [github.com/MediaCacheDev/media-cache](https://github.com/MediaCacheDev/media-cache) (the full docs are also in the repo's README)

## Install

There is no package registry for the core; it is consumed as source from the
tagged repo with CMake:

```cmake
include(FetchContent)
FetchContent_Declare(MediaCache
    GIT_REPOSITORY https://github.com/MediaCacheDev/media-cache.git
    GIT_TAG        v1.0.0
    GIT_SHALLOW    TRUE
    SOURCE_SUBDIR  native/libmediacache)
set(MC_BUILD_CURL_HTTP ON)   # the reference cURL backend
FetchContent_MakeAvailable(MediaCache)

target_link_libraries(myapp PRIVATE MediaCache::curl_http)   # or MediaCache::mediacache
```

`find_package(MediaCache)` against an installed tree and CPM work too.

## Usage

```cpp
#include <mediacache/media_cache.h>
#include "platform_http_curl.h"

mediacache::MediaCacheConfig config;
config.basePath = "/tmp/mediacache";
config.maxSizeBytes = 100 * 1024 * 1024;
config.http = std::make_shared<CurlPlatformHttp>();

mediacache::MediaCache cache(config);

// `uri` is the local path of the cached file
auto result = cache.get("https://cdn.example.com/image.jpg");
std::cout << result.uri << " fromCache=" << result.fromCache << std::endl;
```

## Documentation

- **[C++ / Desktop quick start](https://mediacache.dev/getting-started/quick-start/?platform=desktop)** -
  streaming sessions, events, and writing your own `PlatformHttp`.
- **[Configurator](https://mediacache.dev/)** - get the code for exactly the
  configuration you need.
- **[API reference](https://mediacache.dev/api/)**.
- **[Source on GitHub](https://github.com/MediaCacheDev/media-cache)** - the
  full docs are also in the repo's README.

## License

[MIT](https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE)
