/**
 * Detects whether the current environment is server-side rendering.
 * MediaCache is a client-side library — it no-ops gracefully during SSR.
 */
export function isSSR(): boolean {
  return (
    typeof window === "undefined" &&
    typeof document === "undefined" &&
    !isNodeCLI()
  );
}

/**
 * Distinguishes Node.js CLI/scripts from SSR frameworks.
 * Node CLI processes should be able to use MediaCache (via media-cache-node).
 * SSR contexts (Next.js Server Components, Remix loaders) should not.
 */
function isNodeCLI(): boolean {
  if (typeof globalThis === "undefined") return false;
  const proc = (globalThis as Record<string, unknown>).process as
    | { env?: Record<string, string | undefined> }
    | undefined;
  if (!proc?.env) return false;
  if (proc.env.__NEXT_PROCESSED_ENV) return false;
  if (proc.env.REMIX_DEV_ORIGIN) return false;
  return true;
}
