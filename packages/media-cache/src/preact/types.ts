export type PreactHooks = {
  useState: <T>(init: T | (() => T)) => [T, (v: T | ((prev: T) => T)) => void];
  useEffect: (fn: () => void | (() => void), deps?: unknown[]) => void;
  useRef: <T>(init: T) => { current: T };
  useCallback: <T extends (...args: any[]) => any>(fn: T, deps: unknown[]) => T;
  useSyncExternalStore?: <T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T) => T;
};
