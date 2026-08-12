/**
 * Types for synthetic.js, which is plain CJS so `test-server` can require it
 * and a bundler can pull it into a browser build. Hand-written rather than
 * generated: this is a two-function surface and the module has no build step.
 */

export interface SyntheticOrigin {
  /**
   * Resolves to a `Response` for any `/cdn/*` request, or `null` for anything
   * else so the caller can fall through to its own routes.
   */
  handle(request: Request): Promise<Response | null>;
  /** Make a token 403 from now on, on both `/cdn/signed/*` and `/cdn/media/*`. */
  revokeToken(token: string): void;
  clearRevokedTokens(): void;
  isTokenRevoked(token: string): boolean;
}

export declare function createSyntheticOrigin(): SyntheticOrigin;
