export type Ref<T> = { value: T };
export type VuePlugin = { install: (app: any) => void };
export type VueWatchSource<T> = Ref<T> | (() => T);

export interface VueApi {
  ref<T>(value: T): Ref<T>;
  watch(
    source: VueWatchSource<any> | VueWatchSource<any>[],
    cb: () => void,
    options?: { immediate?: boolean }
  ): () => void;
  onUnmounted(fn: () => void): void;
  inject<T>(cacheKey: string | symbol): T | undefined;
  provide(cacheKey: string | symbol, value: any): void;
}
