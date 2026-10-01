/**
 * The next event a subscription delivers, as a promise - `once` on top of any
 * `on` that returns an unsubscribe. Rejects when `signal` aborts or
 * `timeoutMs` elapses first.
 */
export function nextEvent<E>(
  subscribe: (listener: (event: E) => void) => () => void,
  label: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<E> {
  return new Promise<E>((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(new Error('once() aborted'));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let off: (() => void) | undefined;
    let settled = false;
    const cleanup = () => {
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
      off?.();
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('once() aborted'));
    };
    off = subscribe((event) => {
      if (settled) return;
      cleanup();
      resolve(event);
    });
    if (settled) off();
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    if (options?.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        cleanup();
        reject(new Error(`once("${label}") timed out after ${options.timeoutMs}ms`));
      }, options.timeoutMs);
    }
  });
}
