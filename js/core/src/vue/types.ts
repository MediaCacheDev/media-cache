export type Ref<T> = { value: T };
export type Plugin = { install: (app: any) => void };
export type WatchSource<T> = Ref<T> | (() => T);

export interface VueApi {
  ref<T>(value: T): Ref<T>;
  watch(
    source: WatchSource<any> | WatchSource<any>[],
    cb: () => void,
    options?: { immediate?: boolean }
  ): () => void;
  onUnmounted(fn: () => void): void;
  inject<T>(key: string | symbol): T | undefined;
  provide(key: string | symbol, value: any): void;
}
