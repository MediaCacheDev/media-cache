#pragma once

// Strategy identifiers and the streaming contract - the dependency-free half of
// the pluggable-strategy API (`cache_strategy.h` has the interfaces). Split out
// so `GetOptions`, `CacheEntry` and the streaming configs can name a strategy
// without pulling in the engine.

#include "scalar_config.h"

#include <string>
#include <string_view>

namespace mediacache {

/**
 * The built-in strategy types. A strategy is selected, persisted and resolved
 * by its type string; an empty string means "unset - fall through to the
 * entry, then the cache". Custom types are any other string registered with
 * `registerCacheStrategyFactory` or listed in `MediaCacheConfig::strategies`.
 */
struct CacheStrategy {
    static constexpr const char* CacheFirst = "cache-first";
    static constexpr const char* NetworkFirst = "network-first";
    static constexpr const char* StaleWhileRevalidate = "stale-while-revalidate";
    static constexpr const char* CacheOnly = "cache-only";
    static constexpr const char* NetworkOnly = "network-only";
};

bool isBuiltInStrategyType(std::string_view type);

/**
 * A strategy named by type plus scalar options - the `{ "type": …, …scalars }`
 * form every binding sends. Options are never persisted; an entry stores only
 * the type.
 */
struct StrategyDescriptor {
    std::string type;
    ScalarConfig config;
};

/**
 * How byte-range, streaming and member paths treat a strategy. Those paths run
 * per range or per segment and never call `ICacheStrategy::handle()`; each
 * strategy declares one of these instead.
 */
enum class StreamingBehaviour { CacheFirst, NetworkFirst, CacheOnly, NetworkOnly };

struct StreamingFlags {
    bool readCache;
    bool writeCache;
    bool network;
    bool fallbackToCacheOnError;
};

constexpr StreamingFlags streamingFlags(StreamingBehaviour b) {
    return StreamingFlags{
        b != StreamingBehaviour::NetworkFirst && b != StreamingBehaviour::NetworkOnly,
        b != StreamingBehaviour::CacheOnly && b != StreamingBehaviour::NetworkOnly,
        b != StreamingBehaviour::CacheOnly,
        b == StreamingBehaviour::NetworkFirst,
    };
}

/**
 * The behaviour a built-in type declares; cache-first for an empty or custom
 * type. Only for paths with no strategy registry to ask - anything holding a
 * cache resolves through it, so a custom strategy's own declaration wins.
 */
StreamingBehaviour builtInStreamingBehaviour(std::string_view type);

/** Where an entry sits on the HTTP freshness curve. */
enum class Freshness { Fresh, Stale, Expired, Missing };

/**
 * The integer encoding the C ABI and the host bridges still use
 * (0 cache-first, 1 network-first, 2 stale-while-revalidate, 3 cache-only,
 * 4 network-only). Anything else maps to the empty type / -1.
 */
const char* strategyTypeFromLegacyInt(int value);
int legacyIntFromStrategyType(std::string_view type);

}  // namespace mediacache
