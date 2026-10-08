// Subscription-driven native producer-cadence aggregator (design §10.6).
//
// A straight port of the React Native `NativeProgressCadence`
// (`js/react-native/src/native-media-cache.ts`) and the Swift / Kotlin
// `ProgressCadence` aggregators, so all bindings behave identically. It
// collapses many `handle.on(…, { everyMs })` / keyless `cache.on(…, { everyMs })`
// subscriptions into a single resolved interval per `(kind, cacheKey)` - the finest
// (min) across that key's subscribers combined with the global floor - and
// pushes only the *diffs* to native, so a burst of subscribe/unsubscribe churns
// at most one native call per key whose resolved value actually moved. The
// native side stays dumb: it stores the pushed value and feeds it to the
// coalescer. Each subscriber still filters its own view via the JS throttle on
// top; this only governs how often the *source* emits.

function minOf(arr: number[]): number {
  let m = Infinity;
  for (const v of arr) if (v < m) m = v;
  return m;
}

/**
 * JS-owned ref-count + min aggregator that retunes the native producer cadence.
 * `kind` mirrors the C ABI `ProgressKind`: `0` = downloadProgress,
 * `1` = cacheProgress.
 */
export class NativeProgressCadence {
  // kind → global everyMs multiset
  private global = new Map<number, number[]>();
  // kind → key → everyMs multiset
  private perCacheKey = new Map<number, Map<string, number[]>>();
  // kind → (key|"*") → last value pushed to native (diff suppression)
  private lastPushed = new Map<number, Map<string, number>>();

  constructor(
    private readonly push: (kind: number, cacheKey: string, intervalMs: number) => void,
    private readonly clear: (kind: number, cacheKey: string) => void,
  ) {}

  /**
   * Register a subscriber's requested `everyMs` for `(kind, cacheKey)`. `cacheKey === null`
   * registers a global (keyless) floor. No-op (inert disposer) for a non-positive
   * `everyMs`. The returned disposer removes exactly this request and relaxes the
   * producer if it was the finest.
   */
  register(kind: number, cacheKey: string | null, everyMs: number | undefined): () => void {
    if (!everyMs || everyMs <= 0) return () => {};
    const arr =
      cacheKey === null ? this._globalBucket(kind) : this._perCacheKeyBucket(kind, cacheKey);
    arr.push(everyMs);
    this._recompute(kind);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const i = arr.indexOf(everyMs);
      if (i >= 0) arr.splice(i, 1);
      if (cacheKey !== null && arr.length === 0) this.perCacheKey.get(kind)?.delete(cacheKey);
      this._recompute(kind);
    };
  }

  private _globalBucket(kind: number): number[] {
    let a = this.global.get(kind);
    if (!a) {
      a = [];
      this.global.set(kind, a);
    }
    return a;
  }

  private _perCacheKeyBucket(kind: number, cacheKey: string): number[] {
    let byCacheKey = this.perCacheKey.get(kind);
    if (!byCacheKey) {
      byCacheKey = new Map();
      this.perCacheKey.set(kind, byCacheKey);
    }
    let a = byCacheKey.get(cacheKey);
    if (!a) {
      a = [];
      byCacheKey.set(cacheKey, a);
    }
    return a;
  }

  /**
   * Recompute the desired per-key resolved intervals for `kind` and push only
   * the diffs. A per-key interval is the min of that key's own subscribers and
   * the global floor; the `"*"` entry carries the global floor alone (native
   * uses it for any key without a per-key override).
   */
  private _recompute(kind: number): void {
    const globalMin = minOf(this.global.get(kind) ?? []);
    const desired = new Map<string, number>();
    if (Number.isFinite(globalMin)) desired.set('*', globalMin);
    const byCacheKey = this.perCacheKey.get(kind);
    if (byCacheKey) {
      for (const [cacheKey, arr] of byCacheKey) {
        const m = Math.min(globalMin, minOf(arr));
        if (Number.isFinite(m)) desired.set(cacheKey, m);
      }
    }
    let last = this.lastPushed.get(kind);
    if (!last) {
      last = new Map();
      this.lastPushed.set(kind, last);
    }
    for (const [cacheKey, val] of desired) {
      if (last.get(cacheKey) !== val) {
        this.push(kind, cacheKey, val);
        last.set(cacheKey, val);
      }
    }
    for (const cacheKey of [...last.keys()]) {
      if (!desired.has(cacheKey)) {
        this.clear(kind, cacheKey);
        last.delete(cacheKey);
      }
    }
  }
}
