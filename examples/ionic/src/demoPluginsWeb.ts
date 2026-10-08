/**
 * The web half of the demo plugins - JS twins of the four C++ plugins in
 * `native/tester-plugins/demo_plugins.cpp` and of the strategy in
 * `demo_strategies.cpp`, which this app reaches through a symlink under
 * `ios/DemoPlugins/` and `android/app/src/main/cpp/`, plus the counters the
 * ops read back.
 *
 * `examples/rn/src/demoPluginsWeb.ts` is the same file for the RN app - a real
 * copy rather than a symlink to one canonical version, unlike the `.cpp`,
 * because Metro resolves a symlink to its real path and then rejects it for
 * being outside the project root.
 *
 * Why twins rather than a shared implementation: a plugin's hooks run inside
 * the engine, and there are two engines. The C++ one is compiled into the app
 * binary and named by `config.plugins: ['size-guard']`; the JS one is handed
 * to the web engine as an object through `config.web.plugins`. The six hook
 * names are the same on both sides (`cache_plugin.h` and the core's
 * `MediaCachePlugin` agree), so these are two implementations of one plugin
 * and the `plugins-*` ops can assert the same things on every platform.
 *
 * What is deliberately not mirrored: `policy-*`, `sqlite-*` and `xor-fs-*`.
 * Those drive a C++ eviction-policy registry and C++ storage/index adapters,
 * none of which has a web counterpart, so they stay native-only.
 */
import { Strategy, type CachedMedia, type StrategyHandler } from 'media-cache';

/** One counter per hook, mirroring the `Counters` struct in demo_plugins.cpp. */
const counters: Record<string, number> = {};

function bump(hook: string): void {
  counters[hook] = (counters[hook] ?? 0) + 1;
}

/** Hook signatures are structural - the engine calls whatever is present. */
interface JsPlugin {
  type: string;
  requestWillStart?(ctx: unknown): void;
  cacheKeyWillResolve?(ctx: unknown, cacheKey: string): string;
  cacheWillRead?(ctx: unknown, data: ArrayBuffer): ArrayBuffer;
  cacheWillWrite?(ctx: unknown, data: ArrayBuffer): ArrayBuffer;
  cacheWillEvict?(ctx: unknown, cacheKey: string): boolean;
  handlerDidError?(ctx: unknown, error: Error): null;
}

export const demoWebPlugins = {
  /** Refuses to cache a body over `maxBytes`: the get fails and nothing is stored. */
  sizeGuard: (maxBytes = 1024 * 1024): JsPlugin => ({
    type: 'size-guard',
    cacheWillWrite: (_ctx, data) => {
      if (data.byteLength > maxBytes) {
        throw new Error(`size-guard: ${data.byteLength} bytes exceeds maxBytes ${maxBytes}`);
      }
      return data;
    },
  }),

  /** Observational only: records every firing, changes nothing. */
  hookCounter: (): JsPlugin => ({
    type: 'hook-counter',
    requestWillStart: () => bump('requestWillStart'),
    cacheKeyWillResolve: (_ctx, cacheKey) => {
      bump('cacheKeyWillResolve');
      return cacheKey;
    },
    cacheWillRead: (_ctx, data) => {
      bump('cacheWillRead');
      return data;
    },
    cacheWillWrite: (_ctx, data) => {
      bump('cacheWillWrite');
      return data;
    },
    cacheWillEvict: () => {
      bump('cacheWillEvict');
      return true; // never vetoes
    },
    handlerDidError: () => {
      bump('handlerDidError');
      return null; // never recovers
    },
  }),

  /** Namespaces every key, so the entry is only findable by the new one. */
  keyPrefix: (prefix = 'p/'): JsPlugin => ({
    type: 'key-prefix',
    cacheKeyWillResolve: (_ctx, cacheKey) => prefix + cacheKey,
  }),

  /** The "pin this asset" case, expressed as a hook rather than a schema flag. */
  evictVeto: (protectedPrefix = 'pinned/'): JsPlugin => ({
    type: 'evict-veto',
    cacheWillEvict: (_ctx, cacheKey) =>
      protectedPrefix === '' ? true : !cacheKey.startsWith(protectedPrefix),
  }),
};

/** Per strategy type, mirroring the counters in demo_strategies.cpp. */
const strategyCounters: Record<string, { created: number; handled: number }> = {};

function strategyCounter(type: string): { created: number; handled: number } {
  return (strategyCounters[type] ??= { created: 0, handled: 0 });
}

/**
 * Twin of the C++ `counted-cache-first`. Construction counts as the factory
 * call: the JS engine takes instances, so building one is where the C++ side
 * would have run its factory.
 */
export class CountedCacheFirstWeb extends Strategy {
  readonly type = 'counted-cache-first';

  constructor(private readonly allowNetwork = true) {
    super();
    strategyCounter(this.type).created++;
  }

  async handle(h: StrategyHandler): Promise<CachedMedia> {
    strategyCounter(this.type).handled++;
    const hit = await h.cacheMatch();
    if (hit) return hit;
    if (!this.allowNetwork) throw new Error('counted-cache-first: network not allowed');
    return h.fetchAndCachePut();
  }
}

/**
 * Web implementation of the `DemoPluginCounters` plugin.
 *
 * The native one reads atomics out of the C++ demo library over the bridge;
 * this one reads the module-scope counters the `hookCounter` twin writes. Same
 * shape, so an op does not branch.
 *
 * The policy and adapter methods reject rather than answering zero: those ops
 * are native-only, and a zero here would let one run green on web while
 * asserting nothing.
 */
const webOnlyPlugins = () => {
  throw new Error(
    'DemoPluginCounters: policy/adapter counters are native-only - the C++ ' +
      'eviction-policy registry and storage/index adapters have no web counterpart',
  );
};

export const demoPluginCountersWeb = {
  async pluginsLoaded(): Promise<{ loaded: boolean }> {
    // The C++ answer means "the library's constructor ran and registered the
    // four factories". The web answer is the same claim about this module:
    // all four twins are exported and constructible.
    const built = Object.values(demoWebPlugins).map((make) => make());
    return { loaded: built.length === 4 && built.every((p) => !!p.type) };
  },
  async getCounter({ hook }: { hook: string }): Promise<{ value: number }> {
    return { value: counters[hook] ?? 0 };
  },
  async reset(): Promise<void> {
    for (const k of Object.keys(counters)) delete counters[k];
  },
  async strategiesLoaded(): Promise<{ loaded: boolean }> {
    // Nothing to load: the twin is this module's export, and an op hands it
    // to the JS engine itself.
    return { loaded: true };
  },
  async strategyCreatedCount({ type }: { type: string }): Promise<{ value: number }> {
    return { value: strategyCounters[type]?.created ?? 0 };
  },
  async strategyHandledCount({ type }: { type: string }): Promise<{ value: number }> {
    return { value: strategyCounters[type]?.handled ?? 0 };
  },
  async resetStrategyCounters(): Promise<void> {
    for (const k of Object.keys(strategyCounters)) delete strategyCounters[k];
  },
  policiesLoaded: webOnlyPlugins,
  policyCreatedCount: webOnlyPlugins,
  policyCandidatesCount: webOnlyPlugins,
  resetPolicyCounters: webOnlyPlugins,
  sqliteLoaded: webOnlyPlugins,
  sqliteIndexCreatedCount: webOnlyPlugins,
  sqliteStorageCreatedCount: webOnlyPlugins,
  resetSqliteCounters: webOnlyPlugins,
  xorFsLoaded: webOnlyPlugins,
  xorFsCreatedCount: webOnlyPlugins,
  resetXorFsCounters: webOnlyPlugins,
};
