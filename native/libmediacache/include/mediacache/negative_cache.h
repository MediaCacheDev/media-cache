#pragma once
//
// Negative caching - remembering that a fetch FAILED, so a permanently broken
// asset stops being re-requested on every render.
//
// Mirrors `js/core/src/negative-cache.ts`; the design lives in
// `docs/negative-caching-design.md`. The short version: this is **not** retry,
// and the difference is mechanical. Retry (`retry_policy.h`, executed by
// DownloadManager) re-attempts inside one request, with sleeps, in memory, and
// forgets everything when the process ends. This records the *terminal* outcome
// on the cache entry and compares a stored timestamp against the clock on the
// next request, so there are no sleeps or timers here at all - a suppression
// window is only ever noticed by someone asking.
//
// They compose in series: retry exhausts itself, then this writes down what
// happened. A suppressed request never reaches the retry machinery, because no
// request is made.

#include "retry_policy.h"  // BackoffStrategy, detail::rawBackoffCurve

#include <cstdint>
#include <optional>
#include <string>
#include <unordered_map>

namespace mediacache {

/**
 * Per-status-code negative-cache behaviour. Tristate/-1 throughout: an unset
 * field falls through to the recommended table for that status, so a host can
 * override one number without restating the policy.
 */
struct StatusNegativeCachePolicy {
    int remember = -1;           // -1 unset, 0 false, 1 true
    int after = -1;              // consecutive terminal failures before suppressing
    int64_t ttlSeconds = -1;     // base suppression window
    int64_t maxTtlSeconds = -1;  // ceiling as the window doubles
};

/**
 * Negative-cache policy, at the cache level (`MediaCacheConfig`) and
 * per-request (`GetOptions::negativeCache`).
 *
 * **Off by default**, and only ever switched on by an explicit `enabled`:
 * suppression swallows errors, and during development you want to see them.
 * This is damage control for production traffic. Every other field carries the
 * recommended policy, so `enabled = true` is the whole opt-in.
 *
 * As with `RetryPolicy`, host SDKs resolve cache↔item before populating the
 * per-request field, so the engine always sees a fully-populated policy.
 */
struct NegativeCachePolicy {
    /** Master switch. Off unless explicitly enabled. */
    bool enabled = false;
    /**
     * Read existing records, i.e. actually suppress. `enabled` with
     * `consult = false` is the rollout mode: records and logs every failure,
     * suppresses nothing, so an operator can see what *would* have been
     * suppressed before letting it.
     */
    bool consult = true;
    /** Write new records. */
    bool remember = true;
    /** Blanket overrides for the per-status table. -1 = use the table. */
    int after = -1;
    int64_t ttlSeconds = -1;
    int64_t maxTtlSeconds = -1;
    /** Growth curve between `ttlSeconds` and `maxTtlSeconds`. */
    BackoffStrategy backoff = BackoffStrategy::Exponential;
    /**
     * Honour `Retry-After` / `Cache-Control` on the *error* response. RFC 9111
     * already makes 404 and 410 cacheable, so an origin with an opinion about
     * its own errors should beat any default here. `no-store` on an error means
     * "do not remember this".
     */
    bool honorServerHeaders = true;
    /**
     * Remember transport failures (offline, DNS, connection reset) too.
     *
     * Off by default, and the most important default in this struct: a
     * transport failure describes the *client's network*, not the asset, so
     * remembering one would let a train tunnel poison every asset requested
     * during it. Even when this is on, the engine declines to record while the
     * device is known to be offline.
     */
    bool transport = false;
    /**
     * Per-status overrides. Same key space as
     * `HttpRetryPolicy::perStatusCode`, different question: that map asks "is
     * this worth re-attempting now", this one asks "how long is it remembered".
     */
    std::unordered_map<int, StatusNegativeCachePolicy> perStatusCode;
    /**
     * Ceiling on remembered failures per cache, evicted least-recent-first.
     * Bounds an app that walks thousands of dead URLs - and it has to live
     * here, because these rows free no bytes and are therefore invisible to
     * the byte-budget eviction that bounds everything else.
     */
    int maxEntries = 2048;
    /**
     * How long a record outlives its own window before being swept. Non-zero
     * because dropping the record also drops `consecutive`, which resets the
     * escalation and hands a chronically dead asset its full request budget
     * back.
     */
    int64_t retainAfterExpirySeconds = 3600;
};

/**
 * What is known about an asset's failures. Carried on `CacheEntry::failure`
 * once the policy is enabled and something has failed.
 *
 * An annotation on the entry rather than an entry of its own, so an asset can
 * have *both* bytes and a failure - a cached image whose revalidation now 500s
 * keeps serving under stale-if-error while the origin is still spared.
 */
struct FailureRecord {
    /** HTTP status, or 0 for a transport failure. */
    int status = 0;
    /** Stable code from the log vocabulary, e.g. "HTTP_ERROR". */
    std::string errorCode;
    /** Short human-facing discriminant, for logs and devtools. */
    std::string reason;
    int64_t firstFailedAt = 0;
    int64_t lastFailedAt = 0;
    /** Terminal failures in a row. Reset to 0 by any success. */
    int consecutive = 0;
    /**
     * Wall-clock ms until which requests are answered from this record.
     * 0 means the failure is being *counted* but not yet suppressed - the
     * status has an `after` threshold that has not been reached.
     */
    int64_t suppressUntil = 0;
    /** How many requests this record has answered. Diagnostics only. */
    int64_t suppressedHits = 0;
};

/** A terminal failure, as the policy needs to see it. */
struct FailureOutcome {
    int status = 0;
    std::string errorCode;
    std::string reason;
};

/**
 * Guidance from an error response.
 *
 * `noStore` is distinct from an absent `seconds`: the first is the origin
 * explicitly refusing to have its error remembered, the second is silence.
 */
struct ServerFailureHint {
    bool noStore = false;
    std::optional<int64_t> seconds;
};

/** True when this record is currently answering requests. */
inline bool isSuppressed(const FailureRecord& record, int64_t nowMs) {
    return record.suppressUntil > 0 && nowMs < record.suppressUntil;
}

/**
 * Classify a terminal failure. `std::nullopt` for something that is not a
 * statement about the asset - a cancellation, which is what the caller asked
 * for.
 *
 * `httpStatus == 0` means the request never completed: a transport failure.
 */
std::optional<FailureOutcome> classifyFailure(int httpStatus, const std::string& errorMessage);

/**
 * True when the record has outlived its window *and* the retention grace, so it
 * can be swept. Not simply `now >= suppressUntil`, for the reason on
 * `retainAfterExpirySeconds`.
 */
bool isSweepable(const FailureRecord& record, const NegativeCachePolicy& policy, int64_t nowMs);

/** Read `Retry-After` / `Cache-Control` off an error response's headers. */
ServerFailureHint parseServerFailureHint(
    const std::unordered_map<std::string, std::string>& headers, int64_t nowMs);

/**
 * Fold a terminal failure into the record for a key.
 *
 * `existing` may be null. Returns `std::nullopt` when this outcome is not
 * remembered at all - in which case any existing record must be left alone,
 * since a 403 arriving after two 404s says nothing about the 404s.
 *
 * `suppressUntil == 0` on the result means "counting, not yet suppressing".
 */
std::optional<FailureRecord> recordFailure(const FailureRecord* existing,
                                           const FailureOutcome& outcome,
                                           const NegativeCachePolicy& policy,
                                           int64_t nowMs,
                                           const ServerFailureHint& hint = {});

}  // namespace mediacache
