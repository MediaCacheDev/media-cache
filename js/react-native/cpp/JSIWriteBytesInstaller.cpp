#include "JSIWriteBytesInstaller.h"
#include "MediaCacheInstanceRegistry.h"

// Cross-platform header lookup for libmediacache (see
// `MediaCacheInstanceRegistry.cpp` for full rationale): iOS exposes
// the C++ core as a CocoaPods framework, Android via the prefab.
#if __has_include(<CMediaCache/mediacache/media_cache.h>)
#include <CMediaCache/mediacache/media_cache.h>
#include <CMediaCache/mediacache/strategy_engine.h>
#include <CMediaCache/mediacache/retry_policy_json.h>
#else
#include <mediacache/media_cache.h>
#include <mediacache/strategy_engine.h>
#include <mediacache/retry_policy_json.h>
#endif

#include <cstdint>
#include <string>
#include <string_view>

namespace mediacache::rn {

namespace jsi = facebook::jsi;

namespace {

// Tiny JSI helpers. Kept private (no header surface) so we don't drag
// jsi types into our public C++ API.
//
// Each helper checks `Object::hasProperty` first to preserve the
// tristate-vs-default semantics that `optsFromDict` (iOS Obj-C) and
// `putOptionsFromMap` (Android Kotlin) rely on - e.g.
// `ignoreServerHeadersTri = -1` MUST stay unchanged when the caller
// omits the field, otherwise the 3-tier resolver collapses
// `undefined` to `false`.

bool hasProp(jsi::Runtime& rt, const jsi::Object& obj, const char* name) {
  return obj.hasProperty(rt, name);
}

std::string optString(jsi::Runtime& rt, const jsi::Object& obj, const char* name) {
  if (!obj.hasProperty(rt, name)) return {};
  jsi::Value v = obj.getProperty(rt, name);
  if (!v.isString()) return {};
  return v.getString(rt).utf8(rt);
}

bool optBool(jsi::Runtime& rt, const jsi::Object& obj, const char* name, bool fallback) {
  if (!obj.hasProperty(rt, name)) return fallback;
  jsi::Value v = obj.getProperty(rt, name);
  if (v.isBool()) return v.getBool();
  if (v.isNumber()) return v.getNumber() != 0.0;
  return fallback;
}

int optInt(jsi::Runtime& rt, const jsi::Object& obj, const char* name, int fallback) {
  if (!obj.hasProperty(rt, name)) return fallback;
  jsi::Value v = obj.getProperty(rt, name);
  if (v.isNumber()) return static_cast<int>(v.getNumber());
  if (v.isBool()) return v.getBool() ? 1 : 0;
  return fallback;
}

int64_t optInt64(jsi::Runtime& rt, const jsi::Object& obj, const char* name, int64_t fallback) {
  if (!obj.hasProperty(rt, name)) return fallback;
  jsi::Value v = obj.getProperty(rt, name);
  if (v.isNumber()) return static_cast<int64_t>(v.getNumber());
  return fallback;
}

GetOptions parseOptionsObject(jsi::Runtime& rt,
                              const jsi::Value& maybeOpts,
                              mediacache::MediaCache* cache) {
  GetOptions opts;
  if (!maybeOpts.isObject()) return opts;
  jsi::Object o = maybeOpts.getObject(rt);

  // A type string, or `{type, ...options}`. A put persists the type only, so
  // the options have nowhere to go.
  if (hasProp(rt, o, "strategy")) {
    jsi::Value strategy = o.getProperty(rt, "strategy");
    if (strategy.isString()) {
      opts.strategy = strategy.getString(rt).utf8(rt);
    } else if (strategy.isObject()) {
      opts.strategy = optString(rt, strategy.getObject(rt), "type");
    }
  }
  opts.ttl = optInt64(rt, o, "ttl", -1);

  if (hasProp(rt, o, "ignoreServerHeaders")) {
    bool b = optBool(rt, o, "ignoreServerHeaders", false);
    opts.ignoreServerHeaders = b;
    opts.ignoreServerHeadersTri = b ? 1 : 0;
  }

  std::string cacheKey = optString(rt, o, "cacheKey");
  if (!cacheKey.empty()) opts.cacheKey = std::move(cacheKey);

  if (hasProp(rt, o, "tags")) {
    jsi::Value tagsVal = o.getProperty(rt, "tags");
    if (tagsVal.isObject() && tagsVal.getObject(rt).isArray(rt)) {
      jsi::Array arr = tagsVal.getObject(rt).getArray(rt);
      size_t len = arr.size(rt);
      opts.tags.reserve(len);
      for (size_t i = 0; i < len; i++) {
        jsi::Value el = arr.getValueAtIndex(rt, i);
        if (el.isString()) opts.tags.push_back(el.getString(rt).utf8(rt));
      }
    }
  }

  if (hasProp(rt, o, "headers")) {
    jsi::Value h = o.getProperty(rt, "headers");
    if (h.isObject() && !h.getObject(rt).isArray(rt)) {
      jsi::Object headersObj = h.getObject(rt);
      jsi::Array names = headersObj.getPropertyNames(rt);
      size_t len = names.size(rt);
      for (size_t i = 0; i < len; i++) {
        jsi::Value k = names.getValueAtIndex(rt, i);
        if (!k.isString()) continue;
        std::string keyStr = k.getString(rt).utf8(rt);
        jsi::Value v = headersObj.getProperty(rt, keyStr.c_str());
        if (v.isString()) {
          opts.headers[keyStr] = v.getString(rt).utf8(rt);
        }
      }
    }
  }

  opts.pinned = optBool(rt, o, "pinned", false);

  if (hasProp(rt, o, "priority")) {
    int p = optInt(rt, o, "priority", -1);
    if (p >= 0 && p <= 3) {
      opts.priority = static_cast<DownloadPriority>(p);
      opts.prioritySet = true;
    }
  }

  if (hasProp(rt, o, "includeQueryString")) {
    opts.includeQueryString = optBool(rt, o, "includeQueryString", false) ? 1 : 0;
  }

  std::string retryJson = optString(rt, o, "retryConfigJson");
  if (!retryJson.empty()) {
    RetryPolicy merged = cache ? cache->retryPolicy() : RetryPolicy{};
    if (parseRetryPolicyJson(retryJson, merged)) {
      opts.retry = merged;
    }
  }

  std::string credentials = optString(rt, o, "credentials");
  if (!credentials.empty()) opts.credentials = std::move(credentials);
  std::string naming = optString(rt, o, "naming");
  if (!naming.empty()) opts.naming = std::move(naming);
  std::string filename = optString(rt, o, "filename");
  if (!filename.empty()) opts.filename = std::move(filename);
  std::string version = optString(rt, o, "version");
  if (!version.empty()) opts.version = std::move(version);

  return opts;
}

}  // namespace

void installWriteBytesBinding(jsi::Runtime& runtime) {
  auto hostFn = jsi::Function::createFromHostFunction(
      runtime,
      jsi::PropNameID::forAscii(runtime, "__mc_writeBytes"),
      /*paramCount=*/4,
      [](jsi::Runtime& rt,
         const jsi::Value& /*thisVal*/,
         const jsi::Value* args,
         size_t count) -> jsi::Value {
        if (count < 4) {
          throw jsi::JSError(
              rt,
              "__mc_writeBytes(instanceId, urlOrNull, ArrayBuffer, "
              "options): expected 4 arguments");
        }
        if (!args[0].isNumber()) {
          throw jsi::JSError(
              rt, "__mc_writeBytes: instanceId must be a number");
        }
        if (!args[1].isString() && !args[1].isNull() && !args[1].isUndefined()) {
          throw jsi::JSError(
              rt, "__mc_writeBytes: url must be a string or null");
        }
        if (!args[2].isObject()) {
          throw jsi::JSError(
              rt, "__mc_writeBytes: data must be an ArrayBuffer");
        }
        if (!args[3].isObject()) {
          throw jsi::JSError(
              rt, "__mc_writeBytes: options must be an object");
        }

        int instanceId = static_cast<int>(args[0].asNumber());

        std::string url;
        if (args[1].isString()) url = args[1].getString(rt).utf8(rt);

        // Zero-copy view into the JS heap. Valid for the duration of
        // this host fn - `cache->put` synchronously memcpy's into the
        // store, so we never retain the pointer past return.
        jsi::Object dataObj = args[2].getObject(rt);
        if (!dataObj.isArrayBuffer(rt)) {
          throw jsi::JSError(
              rt, "__mc_writeBytes: data must be an ArrayBuffer");
        }
        jsi::ArrayBuffer ab = dataObj.getArrayBuffer(rt);
        const uint8_t* bytes = ab.data(rt);
        size_t size = ab.size(rt);

        mediacache::MediaCache* cache = InstanceRegistry::lookup(instanceId);
        if (cache == nullptr) {
          throw jsi::JSError(
              rt, std::string("__mc_writeBytes: no cache instance for id ") +
                      std::to_string(instanceId));
        }

        // Mirror the cross-SDK URL-less guard. The C++ `put` returns an
        // empty key when this is violated, but throwing an explicit
        // JSError gives the JS caller the same error shape as the
        // bridge fallback (`PUT_INVALID`).
        GetOptions opts = parseOptionsObject(rt, args[3], cache);
        if (url.empty() && opts.cacheKey.empty()) {
          throw jsi::JSError(
              rt,
              "MediaCache.put: cacheKey is required when url is null");
        }

        std::string cacheKey;
        try {
          cacheKey = cache->put(url, bytes, size, opts);
        } catch (const std::exception& e) {
          throw jsi::JSError(rt, std::string("__mc_writeBytes: ") + e.what());
        }
        if (cacheKey.empty()) {
          throw jsi::JSError(rt, "__mc_writeBytes: put returned empty key");
        }
        return jsi::String::createFromUtf8(rt, cacheKey);
      });

  runtime.global().setProperty(runtime, "__mc_writeBytes", std::move(hostFn));
}

}  // namespace mediacache::rn
