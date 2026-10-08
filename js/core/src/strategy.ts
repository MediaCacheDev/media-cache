/**
 * Pluggable cache strategies (docs/pluggable-strategies-design.md §4-§7).
 *
 * A {@link Strategy} decides how one whole-asset `get()` is answered, using
 * only the building blocks on its {@link StrategyHandler}. The five built-ins
 * are written against the same handler, so a user strategy has exactly their
 * power. Byte-range, streaming and segment paths never call `handle()`; they
 * read the strategy's {@link StreamingBehaviour} through {@link streamingFlags}.
 */
import type { CachedMedia, CacheEntry, CacheRequestOptions, CacheStrategy } from "./types.js";
import type { Log } from "./logging/index.js";
import { CacheOnlyMissError, MediaCacheError } from "./errors.js";

/** The strategy types the library ships. Reserved: a custom strategy cannot claim one. */
export type BuiltInStrategyName =
  | "cache-first"
  | "network-first"
  | "stale-while-revalidate"
  | "cache-only"
  | "network-only";

/** The read/write/network contract the range, streaming and member paths understand. */
export type StreamingBehaviour =
  /** Read the cache, fetch what is missing, write it. */
  | "cache-first"
  /** Fetch, fall back to the cache on failure, write. */
  | "network-first"
  /** Read the cache, never fetch. */
  | "cache-only"
  /** Fetch, never read, never write. */
  | "network-only";

/** Where an entry sits on the HTTP freshness curve. */
export type Freshness =
  /** Within its TTL and not marked for revalidation. */
  | "fresh"
  /**
   * Usable but due for revalidation: marked `no-cache` / `must-revalidate` /
   * invalidated, or expired but inside its `stale-while-revalidate` window. A
   * missing window counts as unlimited.
   */
  | "stale"
  /** Past its TTL and its `stale-while-revalidate` window. */
  | "expired"
  /** Nothing cached under this key. */
  | "missing";

export interface CacheMatchOptions {
  /** Also serve a `"stale"` entry - the stale-while-revalidate read. */
  acceptStale?: boolean;
  /**
   * Also serve an entry still inside its TTL that is marked for revalidation
   * (`no-cache`, `must-revalidate`, `invalidate()`), but not one that has
   * expired. The cache-only read: nothing can revalidate it, and its TTL still
   * vouches for it. Implied by `acceptStale`.
   */
  acceptMustRevalidate?: boolean;
}

export interface FetchAndCachePutOptions {
  /**
   * Stop waiting after this many milliseconds: the promise rejects with
   * {@link DeadlineExceededError} while the download keeps running and still
   * fills the cache. A wait deadline, not a network timeout - transport
   * timeouts are request config (`timeouts`).
   */
  deadlineMs?: number;
}

/**
 * The building blocks a strategy resolves a request with. One per request,
 * created after key resolution; it is the only thing a strategy touches.
 *
 * Calling `cache.get()` for the same key from inside `handle()` deadlocks
 * against the request's own coalesced download - use the handler instead.
 */
export interface StrategyHandler {
  readonly url: string;
  readonly cacheKey: string;
  readonly options: Readonly<CacheRequestOptions>;
  /** The entry as it was before the strategy ran, or null. Metadata only. */
  readonly entry: Readonly<CacheEntry> | null;
  /** The entry's freshness right now. */
  readonly freshness: Freshness;
  readonly signal: AbortSignal;

  /**
   * Serve from the cache: fresh entries only unless widened by `opts`. Emits
   * `cacheHit`, runs `cacheWillRead`, and drops a dead row whose bytes have
   * gone. Null on a miss.
   */
  cacheMatch(opts?: CacheMatchOptions): Promise<CachedMedia | null>;

  /**
   * Fetch and store. Coalesced per key, queued by priority, negative-cache
   * guarded, signed-URL aware, retried, conditional (a 304 refreshes the entry
   * in place), `cacheWillWrite`, entry creation and events.
   */
  fetchAndCachePut(opts?: FetchAndCachePutOptions): Promise<CachedMedia>;

  /** Fetch without storing: the network-only read. Never conditional. */
  fetch(): Promise<CachedMedia>;

  /** The `staleIfError` fallback for a failed fetch, or null when the rules say no. */
  serveStale(error: unknown): Promise<CachedMedia | null>;

  /**
   * Refresh in the background: a `fetchAndCachePut()` tracked as this request's
   * revalidation, emitting `entryRevalidated` when the bytes change.
   */
  revalidate(): void;

  /** Track background work against this request; a rejection is logged, not thrown. */
  waitUntil(work: Promise<unknown>): void;
}

export interface Strategy {
  /**
   * How byte-range, streaming and segment paths treat this strategy - they run
   * per range/segment and never call `handle()`. Undefined means
   * `"cache-first"`. May be a getter when it depends on runtime state.
   */
  readonly streaming?: StreamingBehaviour;
}

/** Decides how one whole-asset request is answered. */
export abstract class Strategy {
  /**
   * Stable id, persisted on entries, so it must not change between releases.
   * A later `get()` on the entry resolves this type through the cache's
   * registry: the cache-level `strategy`, then `strategies`, then the built-ins.
   */
  abstract readonly type: string;

  /** Resolve one whole-asset request using the handler's building blocks. */
  abstract handle(handler: StrategyHandler): Promise<CachedMedia>;
}

/**
 * Rejection from `fetchAndCachePut({ deadlineMs })` when the deadline passes
 * first. The download is not cancelled: `download` is the still-running fetch,
 * for a strategy that has nothing better to answer with and wants to keep
 * waiting.
 */
export class DeadlineExceededError extends MediaCacheError {
  readonly cacheKey: string;
  readonly deadlineMs: number;
  readonly download: Promise<CachedMedia>;

  constructor(cacheKey: string, deadlineMs: number, download: Promise<CachedMedia>) {
    super("DEADLINE_EXCEEDED", `"${cacheKey}" was not downloaded within ${deadlineMs} ms; still downloading`);
    this.name = "DeadlineExceededError";
    this.cacheKey = cacheKey;
    this.deadlineMs = deadlineMs;
    this.download = download;
  }
}

// ─── Built-ins ──────────────────────────────────────────────────

/** Serve a fresh cached copy; otherwise fetch, falling back to a stale copy if that fails. */
export class CacheFirst extends Strategy {
  readonly type = "cache-first";

  async handle(h: StrategyHandler): Promise<CachedMedia> {
    const hit = await h.cacheMatch();
    if (hit) return hit;
    return fetchOrServeStale(h);
  }
}

export interface NetworkFirstOptions {
  /**
   * Answer from the cache if the network has not answered after this many
   * milliseconds. The download keeps going and refreshes the cache. With
   * nothing cached to fall back to, the request waits for the download.
   */
  fallbackAfterMs?: number;
}

/** Fetch; fall back to the cache when the network fails or is slower than `fallbackAfterMs`. */
export class NetworkFirst extends Strategy {
  readonly type = "network-first";
  readonly streaming = "network-first";
  readonly fallbackAfterMs: number | undefined;

  constructor(options: NetworkFirstOptions = {}) {
    super();
    this.fallbackAfterMs = options.fallbackAfterMs;
  }

  async handle(h: StrategyHandler): Promise<CachedMedia> {
    try {
      return await h.fetchAndCachePut({ deadlineMs: this.fallbackAfterMs });
    } catch (error) {
      const stale = await h.serveStale(error);
      if (stale) return stale;
      if (error instanceof DeadlineExceededError) return error.download;
      throw error;
    }
  }
}

/**
 * Serve a fresh or stale copy, revalidating a stale one in the background;
 * fetch when nothing usable is cached.
 */
export class StaleWhileRevalidate extends Strategy {
  readonly type = "stale-while-revalidate";

  async handle(h: StrategyHandler): Promise<CachedMedia> {
    const hit = await h.cacheMatch({ acceptStale: true });
    if (hit) {
      if (h.freshness === "stale") h.revalidate();
      return hit;
    }
    return fetchOrServeStale(h);
  }
}

/** Serve from the cache or reject with {@link CacheOnlyMissError}; never touch the network. */
export class CacheOnly extends Strategy {
  readonly type = "cache-only";
  readonly streaming = "cache-only";

  async handle(h: StrategyHandler): Promise<CachedMedia> {
    const hit = await h.cacheMatch({ acceptMustRevalidate: true });
    if (hit) return hit;
    throw new CacheOnlyMissError(h.cacheKey);
  }
}

/**
 * Default cap on a body held in memory: a network-only result read into memory
 * and a network-only video's buffered window. Matches the native default.
 */
export const DEFAULT_MAX_IN_MEMORY_BODY_BYTES = 100 * 1024 * 1024;

/** The request's `maxInMemoryBodyBytes` when it sets one, else the cache's, else the default. */
export function resolveMaxInMemoryBodyBytes(
  options: { maxInMemoryBodyBytes?: number } | undefined,
  config: { maxInMemoryBodyBytes?: number } | undefined,
): number {
  for (const cap of [options?.maxInMemoryBodyBytes, config?.maxInMemoryBodyBytes]) {
    if (cap != null && cap > 0) return cap;
  }
  return DEFAULT_MAX_IN_MEMORY_BODY_BYTES;
}

/** Fetch every time; never read or write the cache. */
export class NetworkOnly extends Strategy {
  readonly type = "network-only";
  readonly streaming = "network-only";

  handle(h: StrategyHandler): Promise<CachedMedia> {
    return h.fetch();
  }
}

async function fetchOrServeStale(h: StrategyHandler): Promise<CachedMedia> {
  try {
    return await h.fetchAndCachePut();
  } catch (error) {
    const stale = await h.serveStale(error);
    if (stale) return stale;
    throw error;
  }
}

const BUILT_INS: Record<BuiltInStrategyName, new () => Strategy> = {
  "cache-first": CacheFirst,
  "network-first": NetworkFirst,
  "stale-while-revalidate": StaleWhileRevalidate,
  "cache-only": CacheOnly,
  "network-only": NetworkOnly,
};

/**
 * Marks the built-in classes' prototypes with their type. A registry-global
 * symbol rather than `instanceof`, so a built-in from a second copy of the
 * package still counts as one.
 */
const BUILT_IN_BRAND = Symbol.for("media-cache.built-in-strategy");
for (const [type, ctor] of Object.entries(BUILT_INS)) {
  Object.defineProperty(ctor.prototype, BUILT_IN_BRAND, { value: type });
}

export function isBuiltInStrategyName(type: string): type is BuiltInStrategyName {
  return Object.prototype.hasOwnProperty.call(BUILT_INS, type);
}

// ─── Streaming ──────────────────────────────────────────────────

export interface StreamingFlags {
  readCache: boolean;
  writeCache: boolean;
  network: boolean;
  fallbackToCacheOnError: boolean;
}

/** The read / write / network flags every range, streaming and member path derives from. */
export function streamingFlags(behaviour: StreamingBehaviour): StreamingFlags {
  return {
    readCache: behaviour !== "network-first" && behaviour !== "network-only",
    writeCache: behaviour !== "cache-only" && behaviour !== "network-only",
    network: behaviour !== "cache-only",
    fallbackToCacheOnError: behaviour === "network-first",
  };
}

/** The streaming behaviour of a strategy, defaulting to `"cache-first"`. */
export function streamingBehaviourOf(strategy: Strategy): StreamingBehaviour {
  return strategy.streaming ?? "cache-first";
}

/**
 * The streaming behaviour of a strategy option, for paths with no registry to
 * resolve a custom type through. Callers that have a cache resolve the option
 * with it first and pass the instance; a bare custom type reaching here reads
 * as `"cache-first"`, the default every strategy starts from.
 */
export function streamingBehaviourOfOption(option: StrategyOption | undefined): StreamingBehaviour {
  if (option === undefined || option === null) return "cache-first";
  if (isStrategyInstance(option)) return streamingBehaviourOf(option);
  const type = strategyTypeOf(option);
  return isBuiltInStrategyName(type) ? streamingBehaviourOf(new BUILT_INS[type]()) : "cache-first";
}

/**
 * Resolve `requested` through a cache's registry where it has one, so a custom
 * type reaches the streaming paths as its instance. A cache without one (a
 * test double) passes the option through, cache-level type as the default.
 */
export function resolveStrategyThrough(
  cache: { strategy?: CacheStrategy; _resolveStrategy?: (requested?: StrategyOption) => Strategy },
  requested: StrategyOption | undefined,
): StrategyOption | undefined {
  if (typeof cache._resolveStrategy === "function") return cache._resolveStrategy(requested);
  return requested ?? cache.strategy;
}

// ─── Selection ──────────────────────────────────────────────────

/**
 * A strategy by type plus options, for code that would rather not construct a
 * class. Options configure the built-ins; a custom type resolves to the
 * instance registered for it.
 */
export interface StrategyDescriptor extends NetworkFirstOptions {
  type: CacheStrategy;
}

/** Any of the three forms `strategy` accepts: a type, a descriptor, or an instance. */
export type StrategyOption = CacheStrategy | StrategyDescriptor | Strategy;

/**
 * Matched by shape rather than `instanceof`, so a strategy built against a
 * second copy of the package (a linked app, a test double) is still one.
 */
export function isStrategyInstance(option: unknown): option is Strategy {
  return (
    typeof option === "object" &&
    option !== null &&
    typeof (option as Strategy).type === "string" &&
    typeof (option as Strategy).handle === "function"
  );
}

/** The type a strategy option names - what gets persisted on an entry. */
export function strategyTypeOf(option: StrategyOption): CacheStrategy;
export function strategyTypeOf(option: StrategyOption | undefined): CacheStrategy | undefined;
export function strategyTypeOf(option: StrategyOption | undefined): CacheStrategy | undefined {
  if (option === undefined || option === null) return undefined;
  return typeof option === "string" ? option : option.type;
}

/**
 * Resolves strategy types for one cache, in the order design §5.2 sets: the
 * cache-level `strategy`, then the `strategies` list, then the built-ins.
 */
export class StrategyRegistry {
  /** The strategy a request with no strategy of its own, on an entry with none, uses. */
  readonly cacheLevel: Strategy;

  private readonly registered = new Map<string, Strategy>();
  private readonly builtIns = new Map<string, Strategy>();
  private readonly warnedUnregistered = new Set<string>();

  constructor(
    cacheLevel: StrategyOption | undefined,
    strategies: readonly Strategy[] | undefined,
    private readonly log: Log,
  ) {
    for (const strategy of strategies ?? []) {
      if (!isStrategyInstance(strategy)) {
        throw new MediaCacheError(
          "CONFIG_ERROR",
          "`strategies` takes Strategy instances; pass a type or descriptor as `strategy` instead",
        );
      }
      assertMayClaimType(strategy);
      const existing = this.registered.get(strategy.type);
      if (existing && existing !== strategy) {
        throw new MediaCacheError(
          "STRATEGY_TYPE_CONFLICT",
          `two different strategies are registered as "${strategy.type}"`,
        );
      }
      this.registered.set(strategy.type, strategy);
    }
    this.cacheLevel = this.resolveOption(cacheLevel ?? "cache-first", "cache");
  }

  /** The strategy for an explicit per-request `strategy`. Throws `UNKNOWN_STRATEGY` for an unregistered type. */
  forRequest(option: StrategyOption): Strategy {
    return this.resolveOption(option, "request");
  }

  /**
   * The strategy for a type stored on an entry. A type this cache has no
   * strategy for - removed, renamed, or written by another engine - falls back
   * to the cache-level strategy, with a warning once per type.
   */
  forStoredType(type: string, cacheKey?: string): Strategy {
    const found = this.lookup(type);
    if (found) return found;
    if (!this.warnedUnregistered.has(type)) {
      this.warnedUnregistered.add(type);
      this.log.warn("strategy.unregistered", {
        strategy: type,
        ...(cacheKey === undefined ? {} : { cacheKey }),
        message: `no strategy is registered as "${type}"; using "${this.cacheLevel.type}"`,
      });
    }
    return this.cacheLevel;
  }

  /** Request > entry > cache, the order a whole-asset `get()` picks its strategy in. */
  select(requested: StrategyOption | undefined, entry: CacheEntry | null): Strategy {
    if (requested !== undefined && requested !== null) return this.forRequest(requested);
    if (entry?.strategy) return this.forStoredType(entry.strategy, entry.cacheKey);
    return this.cacheLevel;
  }

  private resolveOption(option: StrategyOption, where: "cache" | "request"): Strategy {
    if (isStrategyInstance(option)) {
      assertMayClaimType(option);
      return option;
    }
    if (typeof option === "string") {
      const found = where === "cache" ? this.lookupBelowCacheLevel(option) : this.lookup(option);
      if (found) return found;
      throw unknownStrategy(option);
    }
    if (typeof option === "object" && option !== null && typeof option.type === "string") {
      return this.fromDescriptor(option, where);
    }
    throw unknownStrategy(String(option));
  }

  private fromDescriptor(descriptor: StrategyDescriptor, where: "cache" | "request"): Strategy {
    const { type, ...options } = descriptor;
    if (type === "network-first") return new NetworkFirst(options);
    if (isBuiltInStrategyName(type)) return this.builtIn(type);
    const found = where === "cache" ? this.lookupBelowCacheLevel(type) : this.lookup(type);
    if (found) return found;
    throw unknownStrategy(type);
  }

  private lookup(type: string): Strategy | undefined {
    if (this.cacheLevel.type === type) return this.cacheLevel;
    return this.lookupBelowCacheLevel(type);
  }

  private lookupBelowCacheLevel(type: string): Strategy | undefined {
    const registered = this.registered.get(type);
    if (registered) return registered;
    return isBuiltInStrategyName(type) ? this.builtIn(type) : undefined;
  }

  private builtIn(type: BuiltInStrategyName): Strategy {
    let strategy = this.builtIns.get(type);
    if (!strategy) {
      strategy = new BUILT_INS[type]();
      this.builtIns.set(type, strategy);
    }
    return strategy;
  }
}

/**
 * Built-in types are reserved: the type is what gets persisted, so a class
 * that answers to "cache-first" with different behaviour would silently change
 * how every stored cache-first entry is served. A built-in with different
 * options (a subclass instance) keeps its type.
 */
function assertMayClaimType(strategy: Strategy): void {
  if (!isBuiltInStrategyName(strategy.type)) return;
  if ((strategy as unknown as Record<symbol, unknown>)[BUILT_IN_BRAND] === strategy.type) return;
  throw new MediaCacheError(
    "STRATEGY_TYPE_CONFLICT",
    `"${strategy.type}" is a built-in strategy type; give a custom strategy its own type`,
  );
}

function unknownStrategy(type: string): MediaCacheError {
  return new MediaCacheError("UNKNOWN_STRATEGY", `Unknown cache strategy: ${type}`);
}
