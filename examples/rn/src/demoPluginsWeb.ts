/**
 * The web half of the demo plugins - JS twins of the four C++ plugins in
 * `native/tester-plugins/demo_plugins.cpp` and of the strategy in
 * `demo_strategies.cpp`, which every example app reaches through a symlink
 * (`android/app/src/main/cpp/`, `ios/DemoPlugins/`), plus the counters the
 * ops read back.
 *
 * Why twins rather than one implementation: a plugin's hooks run inside the
 * engine, and RN has two. The C++ engine is compiled into the app and named by
 * `plugins: ['size-guard']` on the native backend; the JS engine takes the
 * objects themselves on `JsMediaCache.create`. The six hook names are the same on
 * both sides, so these are two implementations of one plugin and the
 * `plugin-*` ops can assert the same things on every platform.
 *
 * `examples/ionic/src/demoPluginsWeb.ts` is the same file for the Capacitor
 * app. A real copy rather than a symlink to one canonical version, which is
 * what the `.cpp` gets: Metro resolves symlinks to their real path and then
 * finds it outside the project root, and this app's `metro.config.js` already
 * carries a scar from the last time a symlink crossed that boundary. Two
 * copies of 90 lines beats a bundler that will not start.
 *
 * Not mirrored: `policy-*`, `sqlite-*` and `xor-fs-*`, which drive a C++
 * eviction-policy registry and C++ storage/index adapters. None has a web
 * counterpart.
 */
import { Strategy, type CachedMedia, type StrategyHandler } from 'media-cache';

/** One counter per hook, mirroring the `Counters` struct in demo_plugins.cpp. */
const counters: Record<string, number> = {};

function bump(hook: string): void {
  counters[hook] = (counters[hook] ?? 0) + 1;
}

/** Hook signatures are structural - the engine calls whatever is present. */
export interface JsPlugin {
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

const nativeOnly = (what: string) => () => {
  // Answering zero would let a native-only op run green on web while
  // asserting nothing, so these say what is missing instead.
  throw new Error(
    `DemoPluginCounters.${what} is native-only: the C++ eviction-policy ` +
      'registry and storage/index adapters have no web counterpart',
  );
};

/**
 * Web stand-in for the `DemoPluginCounters` native module, matching its method
 * shape exactly (positional args, bare return values) so an op does not
 * branch. The native one reads atomics out of the C++ demo library; this one
 * reads the counters the `hookCounter` twin writes.
 */
export const demoPluginCountersWeb = {
  async pluginsLoaded(): Promise<boolean> {
    // The native answer means "the library's constructor ran and registered
    // the four factories". Same claim about this module: all four twins are
    // exported and constructible.
    const built = Object.values(demoWebPlugins).map((make) => make());
    return built.length === 4 && built.every((p) => !!p.type);
  },
  async getCounter(hookName: string): Promise<number> {
    return counters[hookName] ?? 0;
  },
  async reset(): Promise<boolean> {
    for (const k of Object.keys(counters)) delete counters[k];
    return true;
  },
  async strategiesLoaded(): Promise<boolean> {
    // Nothing to load: the twin is this module's export, and an op hands it
    // to the JS engine itself.
    return true;
  },
  async strategyCreatedCount(typeName: string): Promise<number> {
    return strategyCounters[typeName]?.created ?? 0;
  },
  async strategyHandledCount(typeName: string): Promise<number> {
    return strategyCounters[typeName]?.handled ?? 0;
  },
  async resetStrategyCounters(): Promise<boolean> {
    for (const k of Object.keys(strategyCounters)) delete strategyCounters[k];
    return true;
  },
  policiesLoaded: nativeOnly('policiesLoaded'),
  policyCreatedCount: nativeOnly('policyCreatedCount'),
  policyCandidatesCount: nativeOnly('policyCandidatesCount'),
  resetPolicyCounters: nativeOnly('resetPolicyCounters'),
  sqliteLoaded: nativeOnly('sqliteLoaded'),
  sqliteIndexCreatedCount: nativeOnly('sqliteIndexCreatedCount'),
  sqliteStorageCreatedCount: nativeOnly('sqliteStorageCreatedCount'),
  resetSqliteCounters: nativeOnly('resetSqliteCounters'),
  xorFsLoaded: nativeOnly('xorFsLoaded'),
  xorFsCreatedCount: nativeOnly('xorFsCreatedCount'),
  resetXorFsCounters: nativeOnly('resetXorFsCounters'),
};
