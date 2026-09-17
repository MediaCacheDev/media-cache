/**
 * Negative caching - remembering that a fetch failed, so a permanently broken
 * asset stops being re-requested on every render.
 *
 * The design lives in `docs/negative-caching-design.md`. The short version:
 * this is **not** retry, and the difference is mechanical. Retry (`retry.ts`)
 * re-attempts inside one request, with timers, in memory, and forgets
 * everything when the process ends. This records the *terminal* outcome on the
 * entry and compares a stored timestamp against the clock on the next request,
 * so there are no timers here at all - a suppression window is only ever
 * noticed by someone asking.
 *
 * They compose in series: retry exhausts itself, then this writes down what
 * happened. A suppressed request never reaches the retry machinery, because no
 * request is made.
 */

import { isTransportLike } from "./retry.js";
import { HttpError, SignedUrlExpiredError } from "./errors.js";
import type {
  FailureRecord,
  NegativeCacheConfig,
  StatusNegativeCacheConfig,
} from "./types.js";

/** Mirrors the retry lanes' curve names, tied to the public config so it cannot drift. */
type BackoffKind = NonNullable<NegativeCacheConfig["backoff"]>;

/** Fully-resolved policy - every field concrete. */
export interface NegativeCacheOptions {
  enabled: boolean;
  consult: boolean;
  remember: boolean;
  /** `undefined` = fall back to the per-status default. */
  after?: number;
  ttlSeconds?: number;
  maxTtlSeconds?: number;
  backoff: BackoffKind;
  honorServerHeaders: boolean;
  transport: boolean;
  perStatusCode?: Record<number, StatusNegativeCacheConfig>;
  maxEntries: number;
  retainAfterExpirySeconds: number;
}

/** What a status class is worth remembering, and for how long. */
interface StatusPolicy {
  remember: boolean;
  /** Consecutive terminal failures before suppression starts. */
  after: number;
  ttlSeconds: number;
  maxTtlSeconds: number;
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;

/**
 * A statement about the *asset*: the same request gets the same answer, so one
 * failure is enough to believe it.
 */
const DETERMINISTIC: StatusPolicy = {
  remember: true,
  after: 1,
  ttlSeconds: 5 * MINUTE,
  maxTtlSeconds: HOUR,
};

/**
 * The strongest "not coming back" the web has: 410 Gone, and 451 for a legal
 * block that will not lift this hour.
 */
const PERMANENT: StatusPolicy = {
  remember: true,
  after: 1,
  ttlSeconds: 6 * HOUR,
  maxTtlSeconds: 24 * HOUR,
};

/**
 * A statement about the *moment*: recoverable, often quickly. Three chances and
 * a short window, so a blip costs nothing and a sustained outage still stops
 * being hammered.
 */
const TRANSIENT: StatusPolicy = {
  remember: true,
  after: 3,
  ttlSeconds: 30,
  maxTtlSeconds: 10 * MINUTE,
};

/**
 * A statement about the *client*, not the asset. 401/403 succeed the moment
 * credentials or a signed URL change, and that change is invisible from here -
 * remembering them means an app that re-authenticates stays broken.
 */
const NEVER: StatusPolicy = {
  remember: false,
  after: 0,
  ttlSeconds: 0,
  maxTtlSeconds: 0,
};

/** The recommended policy, by status. See the design doc §5.2. */
function defaultPolicyForStatus(status: number): StatusPolicy {
  switch (status) {
    case 410:
    case 451:
      return PERMANENT;
    case 400:
    case 404:
    case 405:
    case 414:
    case 415:
    case 501:
      return DETERMINISTIC;
    case 401:
    case 403:
      return NEVER;
    case 408:
    case 429:
      return TRANSIENT;
    default:
      if (status >= 500) return TRANSIENT;
      // An unlisted 4xx is deterministic in the same way 404 is: the request is
      // wrong, and repeating it verbatim will stay wrong.
      if (status >= 400) return DETERMINISTIC;
      // Not a failure status at all. Reached only if something upstream
      // classified a 2xx/3xx as an error, which is a bug elsewhere - do not
      // compound it by remembering.
      return NEVER;
  }
}

export const DEFAULT_NEGATIVE_CACHE: NegativeCacheOptions = {
  // Off by design, and only ever switched on by an explicit `enabled: true`:
  // suppression swallows errors, and in development you want to see them. This
  // is damage control for production traffic. See the design doc §14.2.
  //
  // Every other field here is the recommended policy, so `{ enabled: true }` is
  // the whole opt-in - which is why there is no boolean shorthand for it.
  enabled: false,
  consult: true,
  remember: true,
  backoff: "exponential",
  honorServerHeaders: true,
  transport: false,
  maxEntries: 2048,
  retainAfterExpirySeconds: HOUR,
};

function applyOverlay(
  base: NegativeCacheOptions,
  overlay: NegativeCacheConfig | undefined
): NegativeCacheOptions {
  if (!overlay) return base;
  const out: NegativeCacheOptions = { ...base };
  if (overlay.enabled !== undefined) out.enabled = overlay.enabled;
  if (overlay.consult !== undefined) out.consult = overlay.consult;
  if (overlay.remember !== undefined) out.remember = overlay.remember;
  if (overlay.after !== undefined) out.after = overlay.after;
  if (overlay.ttlSeconds !== undefined) out.ttlSeconds = overlay.ttlSeconds;
  if (overlay.maxTtlSeconds !== undefined) out.maxTtlSeconds = overlay.maxTtlSeconds;
  if (overlay.backoff !== undefined) out.backoff = overlay.backoff;
  if (overlay.honorServerHeaders !== undefined) {
    out.honorServerHeaders = overlay.honorServerHeaders;
  }
  if (overlay.transport !== undefined) out.transport = overlay.transport;
  if (overlay.maxEntries !== undefined) out.maxEntries = overlay.maxEntries;
  if (overlay.retainAfterExpirySeconds !== undefined) {
    out.retainAfterExpirySeconds = overlay.retainAfterExpirySeconds;
  }
  // Per-status maps merge by code rather than replacing wholesale, so a
  // per-request `{ 503: { ttlSeconds: 5 } }` keeps the cache-level entries for
  // every other code.
  if (overlay.perStatusCode) {
    out.perStatusCode = { ...base.perStatusCode };
    for (const [code, cfg] of Object.entries(overlay.perStatusCode)) {
      const n = Number(code);
      out.perStatusCode[n] = { ...out.perStatusCode[n], ...cfg };
    }
  }
  return out;
}

/**
 * Resolve cache-level and per-request policy into one concrete set, or `null`
 * when the feature is off - which lets every call site skip the work with a
 * single null check, exactly as `resolveRetryOptions` does.
 */
export function resolveNegativeCacheOptions(
  perRequest: NegativeCacheConfig | undefined,
  cacheLevel: NegativeCacheConfig | undefined
): NegativeCacheOptions | null {
  const withCache = applyOverlay(DEFAULT_NEGATIVE_CACHE, cacheLevel);
  const resolved = applyOverlay(withCache, perRequest);
  if (!resolved.enabled) return null;
  return resolved;
}

/**
 * True when a row holds a failure and nothing else - no bytes, never completed.
 *
 * Two invariants hang off this, both worth a test of their own. Such a row must
 * never be *served*: a zero-byte incomplete entry returned as a cache hit is how
 * a broken asset becomes a permanent hit serving an empty URI. And it must never
 * be mistaken for the other kind of bytes-less row, an interrupted download's
 * provisional stub - the discriminator is `failure`, plus the `url` these rows
 * always carry and stubs never do.
 */
export function isFailureOnlyEntry(entry: {
  failure?: FailureRecord;
  complete: boolean;
  size: number;
}): boolean {
  return entry.failure !== undefined && !entry.complete && entry.size === 0;
}

/** The policy in force for one outcome: defaults, then any explicit overrides. */
function policyFor(status: number, opts: NegativeCacheOptions): StatusPolicy {
  const base = defaultPolicyForStatus(status);
  const override = opts.perStatusCode?.[status];
  return {
    remember: override?.remember ?? base.remember,
    after: override?.after ?? opts.after ?? base.after,
    ttlSeconds: override?.ttlSeconds ?? opts.ttlSeconds ?? base.ttlSeconds,
    maxTtlSeconds:
      override?.maxTtlSeconds ?? opts.maxTtlSeconds ?? base.maxTtlSeconds,
  };
}

/** The shape of a terminal failure, as the negative cache needs to see it. */
export interface FailureOutcome {
  /** HTTP status, or 0 for a transport failure. */
  status: number;
  errorCode: string;
  reason: string;
}

/**
 * Classify a terminal error into the outcome the policy keys off.
 *
 * Reuses the retry lane classifier (`isTransportLike`) rather than duplicating
 * it, so the two features can never disagree about what "transport" means.
 * Returns `null` for anything that is not a failure to remember - an abort, or
 * a signed-URL 403 that has its own one-shot recovery path.
 */
export function classifyFailure(error: unknown): FailureOutcome | null {
  // A withdrawn request is not a failure of the asset.
  if (
    typeof error === "object" &&
    error !== null &&
    ((error as { name?: unknown }).name === "AbortError" ||
      (error as { code?: unknown }).code === "ABORTED")
  ) {
    return null;
  }
  // Signed-URL expiry re-resolves in place; remembering it would suppress the
  // very request that would have fixed it.
  if (error instanceof SignedUrlExpiredError) return null;

  if (error instanceof HttpError && error.status != null) {
    return {
      status: error.status,
      errorCode: "HTTP_ERROR",
      reason: `HTTP ${error.status}`,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  const match = message.match(/HTTP (\d{3})/i);
  if (match) {
    const status = parseInt(match[1], 10);
    return { status, errorCode: "HTTP_ERROR", reason: `HTTP ${status}` };
  }
  if (isTransportLike(error)) {
    return { status: 0, errorCode: "NETWORK_TIMEOUT", reason: "transport" };
  }
  // Unclassifiable. Treated as transport, which is the conservative answer:
  // transport is not remembered unless explicitly asked for.
  return { status: 0, errorCode: "UNKNOWN", reason: message.slice(0, 120) };
}

/** True when this record is currently answering requests. */
export function isSuppressed(
  record: FailureRecord | undefined,
  now: number = Date.now()
): boolean {
  if (!record) return false;
  return record.suppressUntil > 0 && now < record.suppressUntil;
}

/**
 * True when the record has outlived its window *and* the retention grace, so it
 * can be swept.
 *
 * The grace is why this is not just `now >= suppressUntil`: dropping a record
 * also drops `consecutive`, which resets the escalation and hands a chronically
 * dead asset its full request budget back.
 */
export function isSweepable(
  record: FailureRecord,
  opts: NegativeCacheOptions,
  now: number = Date.now()
): boolean {
  const until = record.suppressUntil > 0 ? record.suppressUntil : record.lastFailedAt;
  return now >= until + opts.retainAfterExpirySeconds * 1000;
}

function curve(attempt: number, base: number, kind: BackoffKind): number {
  switch (kind) {
    case "fixed":
      return base;
    case "linear":
      return base * (attempt + 1);
    case "exponential":
    default:
      return base * Math.pow(2, attempt);
  }
}

/**
 * Server guidance from an error response, in seconds, or `undefined`.
 *
 * RFC 9111 already makes 404 and 410 cacheable, and `Retry-After` exists
 * precisely to say when - an origin with an opinion about its own errors should
 * beat any default of ours. `null` means "explicitly do not remember"
 * (`Cache-Control: no-store`), which is distinct from "nothing to say".
 */
export function parseServerHint(
  headers: Headers | undefined,
  now: number = Date.now()
): number | null | undefined {
  if (!headers) return undefined;

  const cacheControl = headers.get("cache-control");
  if (cacheControl) {
    const cc = cacheControl.toLowerCase();
    if (cc.includes("no-store")) return null;
    const maxAge = cc.match(/max-age\s*=\s*(\d+)/);
    if (maxAge) return parseInt(maxAge[1], 10);
  }

  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter.trim());
    if (Number.isFinite(seconds) && seconds >= 0) return seconds;
    // The HTTP-date form. Past dates clamp to 0 rather than going negative.
    const at = Date.parse(retryAfter);
    if (!Number.isNaN(at)) return Math.max(0, Math.round((at - now) / 1000));
  }

  return undefined;
}

/**
 * Fold a terminal failure into the record for that key.
 *
 * Returns the record to persist, or `null` when this outcome is not remembered
 * at all - in which case any existing record is left alone, since a 403 arriving
 * after two 404s says nothing about the 404s.
 *
 * `suppressUntil: 0` on the result means "counting, not yet suppressing": the
 * status has an `after` threshold this failure has not reached.
 */
export function recordFailure(
  existing: FailureRecord | undefined,
  outcome: FailureOutcome,
  opts: NegativeCacheOptions,
  options: { now?: number; serverHint?: number | null } = {}
): FailureRecord | null {
  const now = options.now ?? Date.now();

  if (outcome.status === 0) {
    // Transport. Off unless asked for: it describes the client's network, not
    // the asset, so remembering it lets a tunnel poison the whole cache.
    if (!opts.transport) return null;
  } else if (!policyFor(outcome.status, opts).remember) {
    return null;
  }

  // `no-store` on the error response is the origin telling us not to.
  if (opts.honorServerHeaders && options.serverHint === null) return null;

  const policy =
    outcome.status === 0 ? TRANSIENT : policyFor(outcome.status, opts);

  // Only failures of the same kind accumulate. A 500 following three 404s is a
  // different story about the asset and starts its own count.
  const continues = existing !== undefined && existing.status === outcome.status;
  const consecutive = continues ? existing.consecutive + 1 : 1;

  const reached = consecutive >= Math.max(1, policy.after);
  let suppressUntil = 0;
  if (reached) {
    // Escalation counts from the *threshold*, so the first suppression is
    // always the base window however high `after` was set.
    const step = consecutive - Math.max(1, policy.after);
    const hinted =
      opts.honorServerHeaders && typeof options.serverHint === "number"
        ? options.serverHint
        : undefined;
    const seconds = Math.min(
      hinted ?? curve(step, policy.ttlSeconds, opts.backoff),
      policy.maxTtlSeconds
    );
    suppressUntil = now + Math.max(0, seconds) * 1000;
  }

  return {
    status: outcome.status,
    errorCode: outcome.errorCode,
    reason: outcome.reason,
    firstFailedAt: continues ? existing.firstFailedAt : now,
    lastFailedAt: now,
    consecutive,
    suppressUntil,
    // Kept across an extension so the diagnostic counts the whole episode, not
    // the stretch since the last failure.
    suppressedHits: continues ? existing.suppressedHits : 0,
  };
}
