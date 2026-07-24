import type {
  SimulatorConfig,
  SimRequest,
  SimResponse,
  AssetConfig,
} from "./types.js";
import { delay } from "./latency.js";
import { throttledStream } from "./throttle.js";
import { buildHeaders } from "./headers.js";
import { maybeSimulateError, shouldDropConnection } from "./errors.js";
import { validateSignedUrl } from "./signed-urls.js";
import { handleRangeRequest } from "./range-responses.js";
import { generateAssetBody, assetEtag } from "./assets.js";

/**
 * Creates a request handler that simulates a CDN/media server.
 * Importable by both a Service Worker and a Node.js HTTP server.
 */
export function createSimulator(config: SimulatorConfig = {}) {
  const assetMap = new Map<string, AssetConfig>();
  for (const asset of config.assets ?? []) {
    assetMap.set(asset.path, asset);
  }

  /**
   * Handle a request. Returns a SimResponse.
   * For timeout simulation, the promise resolves after the timeout delay with no response body.
   */
  async function handleRequest(req: SimRequest): Promise<SimResponse> {
    // Error simulation (must come before latency so forced errors are fast)
    const errorResult = maybeSimulateError(config.errors);
    if (errorResult === "timeout") {
      const ms = config.errors?.timeoutMs ?? 30000;
      await new Promise<void>((r) => setTimeout(r, ms));
      return { status: 0, headers: {}, body: null };
    }
    if (errorResult) return errorResult;

    // Latency
    await delay(config.latency);

    // Resolve path (strip host, handle signed URLs)
    let path = extractPath(req.url);

    // Signed URL validation
    if (config.signedUrl) {
      const result = validateSignedUrl(req.url, config.signedUrl);
      path = result.path;
      if (!result.valid) {
        return {
          status: result.expired ? 403 : 401,
          headers: { "Content-Type": "text/plain" },
          body: encode(result.expired ? "Signed URL expired" : "Invalid signature"),
        };
      }
    }

    // Find asset
    const asset = assetMap.get(path);
    if (!asset) {
      return {
        status: 404,
        headers: { "Content-Type": "text/plain" },
        body: encode(`Not Found: ${path}`),
      };
    }

    // Conditional request (ETag)
    const ifNoneMatch = req.headers?.["if-none-match"] ?? req.headers?.["If-None-Match"];
    const etag = assetEtag(asset);
    if (ifNoneMatch && ifNoneMatch === `"${etag}"`) {
      return {
        status: 304,
        headers: buildHeaders(config.headers, {
          contentType: asset.contentType,
          etag,
        }),
        body: null,
      };
    }

    // Generate body
    const fullBody = generateAssetBody(asset);
    const contentType = asset.contentType ?? "application/octet-stream";

    // Range request
    const rangeHeader = req.headers?.["range"] ?? req.headers?.["Range"];
    const rangeResult = handleRangeRequest(rangeHeader, fullBody, contentType);

    const responseHeaders = {
      ...buildHeaders(config.headers, {
        contentType,
        contentLength: rangeResult.body.byteLength,
        etag,
        acceptRanges: true,
      }),
      ...rangeResult.headers,
    };

    // Mid-stream drop simulation
    if (shouldDropConnection(config.errors)) {
      const halfBody = rangeResult.body.slice(0, Math.floor(rangeResult.body.byteLength / 2));
      return {
        status: rangeResult.status,
        headers: responseHeaders,
        body: halfBody,
      };
    }

    // Throttle
    if (config.throttle) {
      return {
        status: rangeResult.status,
        headers: responseHeaders,
        body: throttledStream(rangeResult.body, config.throttle),
      };
    }

    return {
      status: rangeResult.status,
      headers: responseHeaders,
      body: rangeResult.body,
    };
  }

  /** Register an asset at runtime. */
  function addAsset(asset: AssetConfig): void {
    assetMap.set(asset.path, asset);
  }

  /** Remove an asset. */
  function removeAsset(path: string): boolean {
    return assetMap.delete(path);
  }

  /** List all registered asset paths. */
  function listAssets(): string[] {
    return Array.from(assetMap.keys());
  }

  return { handleRequest, addAsset, removeAsset, listAssets };
}

function extractPath(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname;
  } catch {
    const qIdx = url.indexOf("?");
    return qIdx === -1 ? url : url.slice(0, qIdx);
  }
}

function encode(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}
