import type { HeadersConfig } from "./types.js";

/**
 * Build response headers based on config and asset properties.
 */
export function buildHeaders(
  config: HeadersConfig | undefined,
  options: {
    contentType?: string;
    contentLength?: number;
    etag?: string;
    acceptRanges?: boolean;
  }
): Record<string, string> {
  const h: Record<string, string> = {};

  h["Content-Type"] = config?.contentType ?? options.contentType ?? "application/octet-stream";

  if (options.contentLength != null) {
    h["Content-Length"] = String(options.contentLength);
  }

  if (config?.cacheControl) {
    h["Cache-Control"] = config.cacheControl;
  }

  if (config?.etag === true && options.etag) {
    h["ETag"] = `"${options.etag}"`;
  } else if (typeof config?.etag === "string") {
    h["ETag"] = config.etag;
  }

  if (config?.acceptRanges !== false && (options.acceptRanges ?? true)) {
    h["Accept-Ranges"] = "bytes";
  }

  if (config?.customHeaders) {
    Object.assign(h, config.customHeaders);
  }

  return h;
}
