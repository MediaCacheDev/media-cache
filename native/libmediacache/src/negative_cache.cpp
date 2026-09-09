#include "mediacache/negative_cache.h"

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <ctime>

namespace mediacache {
namespace {

constexpr int64_t kMinute = 60;
constexpr int64_t kHour = 60 * kMinute;

/** What a status class is worth remembering, and for how long. */
struct StatusDefault {
    bool remember;
    int after;
    int64_t ttlSeconds;
    int64_t maxTtlSeconds;
};

/**
 * A statement about the *asset*: the same request gets the same answer, so one
 * failure is enough to believe it.
 */
constexpr StatusDefault kDeterministic{true, 1, 5 * kMinute, kHour};

/**
 * The strongest "not coming back" the web has: 410 Gone, and 451 for a legal
 * block that will not lift this hour.
 */
constexpr StatusDefault kPermanent{true, 1, 6 * kHour, 24 * kHour};

/**
 * A statement about the *moment*: recoverable, often quickly. Three chances and
 * a short window, so a blip costs nothing and a sustained outage still stops
 * being hammered.
 */
constexpr StatusDefault kTransient{true, 3, 30, 10 * kMinute};

/**
 * A statement about the *client*, not the asset. 401/403 succeed the moment
 * credentials or a signed URL change, and that change is invisible from here —
 * remembering them means an app that re-authenticates stays broken.
 */
constexpr StatusDefault kNever{false, 0, 0, 0};

/** The recommended policy, by status. See the design doc §5.2. */
StatusDefault defaultForStatus(int status) {
    // 0 is not an HTTP status: the request never completed. Treated as
    // transient because that is what a connection reset usually is — though
    // whether it is remembered at all is `policy.transport`'s call, not this
    // table's.
    if (status == 0) return kTransient;
    switch (status) {
        case 410:
        case 451:
            return kPermanent;
        case 400:
        case 404:
        case 405:
        case 414:
        case 415:
        case 501:
            return kDeterministic;
        case 401:
        case 403:
            return kNever;
        case 408:
        case 429:
            return kTransient;
        default:
            break;
    }
    if (status >= 500) return kTransient;
    // An unlisted 4xx is deterministic in the same way 404 is: the request is
    // wrong, and repeating it verbatim will stay wrong.
    if (status >= 400) return kDeterministic;
    // Not a failure status at all. Reached only if something upstream
    // classified a 2xx/3xx as an error, which is a bug elsewhere — do not
    // compound it by remembering.
    return kNever;
}

/** Defaults, then the blanket overrides, then the per-status ones. */
StatusDefault resolveStatusPolicy(int status, const NegativeCachePolicy& policy) {
    StatusDefault out = defaultForStatus(status);
    if (policy.after > 0) out.after = policy.after;
    if (policy.ttlSeconds >= 0) out.ttlSeconds = policy.ttlSeconds;
    if (policy.maxTtlSeconds >= 0) out.maxTtlSeconds = policy.maxTtlSeconds;

    auto it = policy.perStatusCode.find(status);
    if (it != policy.perStatusCode.end()) {
        const StatusNegativeCachePolicy& over = it->second;
        if (over.remember >= 0) out.remember = over.remember != 0;
        if (over.after > 0) out.after = over.after;
        if (over.ttlSeconds >= 0) out.ttlSeconds = over.ttlSeconds;
        if (over.maxTtlSeconds >= 0) out.maxTtlSeconds = over.maxTtlSeconds;
    }
    return out;
}

std::string toLower(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return s;
}

/** Case-insensitive header lookup — response header casing is not ours to trust. */
const std::string* findHeader(const std::unordered_map<std::string, std::string>& headers,
                              const std::string& name) {
    auto direct = headers.find(name);
    if (direct != headers.end()) return &direct->second;
    for (const auto& [k, v] : headers) {
        if (toLower(k) == name) return &v;
    }
    return nullptr;
}

/** Parse an HTTP-date into epoch ms, or nullopt. */
std::optional<int64_t> parseHttpDateMs(const std::string& text) {
    static const char* kFormats[] = {
        "%a, %d %b %Y %H:%M:%S",  // RFC 1123
        "%A, %d-%b-%y %H:%M:%S",  // RFC 850
        "%a %b %d %H:%M:%S %Y",   // asctime
    };
    for (const char* fmt : kFormats) {
        std::tm tm{};
        if (strptime(text.c_str(), fmt, &tm) != nullptr) {
            // HTTP dates are GMT by definition, so this must not go through
            // mktime (which would apply the host's local offset).
            return static_cast<int64_t>(timegm(&tm)) * 1000;
        }
    }
    return std::nullopt;
}

}  // namespace

std::optional<FailureOutcome> classifyFailure(int httpStatus, const std::string& errorMessage) {
    // A withdrawn request is not a failure of the asset. DownloadManager
    // reports these with the literal message it uses when a queue entry is
    // cancelled.
    const std::string lowered = toLower(errorMessage);
    if (lowered.find("cancel") != std::string::npos || lowered.find("abort") != std::string::npos) {
        return std::nullopt;
    }

    if (httpStatus > 0) {
        FailureOutcome out;
        out.status = httpStatus;
        out.errorCode = "HTTP_ERROR";
        out.reason = "HTTP " + std::to_string(httpStatus);
        return out;
    }

    FailureOutcome out;
    out.status = 0;
    out.errorCode = "NETWORK_ERROR";
    out.reason = errorMessage.empty() ? "transport" : errorMessage.substr(0, 120);
    return out;
}

bool isSweepable(const FailureRecord& record, const NegativeCachePolicy& policy, int64_t nowMs) {
    const int64_t until = record.suppressUntil > 0 ? record.suppressUntil : record.lastFailedAt;
    return nowMs >= until + policy.retainAfterExpirySeconds * 1000;
}

ServerFailureHint parseServerFailureHint(
    const std::unordered_map<std::string, std::string>& headers, int64_t nowMs) {
    ServerFailureHint hint;

    if (const std::string* cc = findHeader(headers, "cache-control")) {
        const std::string lowered = toLower(*cc);
        if (lowered.find("no-store") != std::string::npos) {
            hint.noStore = true;
            return hint;
        }
        const auto pos = lowered.find("max-age");
        if (pos != std::string::npos) {
            const auto eq = lowered.find('=', pos);
            if (eq != std::string::npos) {
                hint.seconds = std::strtoll(lowered.c_str() + eq + 1, nullptr, 10);
                return hint;
            }
        }
    }

    if (const std::string* retryAfter = findHeader(headers, "retry-after")) {
        char* end = nullptr;
        const long long asSeconds = std::strtoll(retryAfter->c_str(), &end, 10);
        if (end != retryAfter->c_str() && asSeconds >= 0) {
            // Trailing junk means it was not a bare delta-seconds value.
            while (end != nullptr && *end != '\0' && std::isspace(static_cast<unsigned char>(*end))) ++end;
            if (end != nullptr && *end == '\0') {
                hint.seconds = asSeconds;
                return hint;
            }
        }
        if (auto at = parseHttpDateMs(*retryAfter)) {
            // A date already in the past clamps to zero rather than going negative.
            hint.seconds = std::max<int64_t>(0, (*at - nowMs) / 1000);
        }
    }

    return hint;
}

std::optional<FailureRecord> recordFailure(const FailureRecord* existing,
                                           const FailureOutcome& outcome,
                                           const NegativeCachePolicy& policy,
                                           int64_t nowMs,
                                           const ServerFailureHint& hint) {
    if (outcome.status == 0) {
        // Transport. Off unless asked for: it describes the client's network,
        // not the asset.
        if (!policy.transport) return std::nullopt;
    } else if (!resolveStatusPolicy(outcome.status, policy).remember) {
        return std::nullopt;
    }

    // `no-store` on the error response is the origin telling us not to.
    if (policy.honorServerHeaders && hint.noStore) return std::nullopt;

    // Uniform for transport and HTTP, so a blanket `after`/`ttlSeconds`
    // override applies to both. Only the *remember* decision above forks.
    const StatusDefault status = resolveStatusPolicy(outcome.status, policy);

    // Only failures of the same kind accumulate. A 500 following three 404s is
    // a different story about the asset and starts its own count.
    const bool continues = existing != nullptr && existing->status == outcome.status;
    const int consecutive = continues ? existing->consecutive + 1 : 1;
    const int threshold = std::max(1, status.after);

    int64_t suppressUntil = 0;
    if (consecutive >= threshold) {
        // Escalation counts from the *threshold*, so the first suppression is
        // always the base window however high `after` was set.
        const int step = consecutive - threshold;
        int64_t seconds;
        if (policy.honorServerHeaders && hint.seconds.has_value()) {
            seconds = *hint.seconds;
        } else {
            seconds = detail::rawBackoffCurve(step, policy.backoff, status.ttlSeconds);
        }
        seconds = std::min(seconds, status.maxTtlSeconds);
        suppressUntil = nowMs + std::max<int64_t>(0, seconds) * 1000;
    }

    FailureRecord out;
    out.status = outcome.status;
    out.errorCode = outcome.errorCode;
    out.reason = outcome.reason;
    out.firstFailedAt = continues ? existing->firstFailedAt : nowMs;
    out.lastFailedAt = nowMs;
    out.consecutive = consecutive;
    out.suppressUntil = suppressUntil;
    // Kept across an extension so the diagnostic counts the whole episode, not
    // the stretch since the last failure.
    out.suppressedHits = continues ? existing->suppressedHits : 0;
    return out;
}

}  // namespace mediacache
