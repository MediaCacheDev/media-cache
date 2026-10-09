import type {
  BackendCachedMedia,
  BackendHandle,
  BackendHandleControls,
} from "../backend.js";

/**
 * Dress a plain promise as a {@link BackendHandle} for tests that mock a
 * backend but only ever `await` the result.
 *
 * The controls are inert. A test that cares what `cancel()` or `on()` do should
 * pass its own overrides rather than relying on these - the point here is to
 * satisfy the contract without every mock in the suite growing eight members.
 */
export function fakeHandle(
  promise: Promise<BackendCachedMedia>,
  overrides: Partial<BackendHandleControls> = {},
): BackendHandle {
  const controls: BackendHandleControls = {
    cacheKey: "test-key",
    url: "https://example.test/asset",
    status: "loading",
    on: () => () => {},
    once: () => new Promise(() => {}),
    onChange: () => () => {},
    cancel: () => {},
    setPriority: () => {},
    revalidate: () => new Promise(() => {}),
    release: () => {},
    ...overrides,
  };
  return Object.assign(promise, controls) as BackendHandle;
}
