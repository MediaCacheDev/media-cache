/**
 * Parse an HTTP Range header into a concrete byte range.
 *
 * Supports three forms:
 *   bytes=X-Y   (both bounds)
 *   bytes=X-    (from X to end)
 *   bytes=-Y    (last Y bytes)
 *
 * Returns `null` for malformed or non-byte ranges.
 */
export function parseRangeHeader(
  header: string,
  fileSize: number,
): { fromBytes: number; toBytes: number } | null {
  const match = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;

  const [, fromBytesStr, toBytesStr] = match;

  if (fromBytesStr === "" && toBytesStr === "") return null;

  let fromBytes: number;
  let toBytes: number;

  if (fromBytesStr === "") {
    // bytes=-Y  → last Y bytes
    const suffix = parseInt(toBytesStr, 10);
    if (suffix <= 0) return null;
    fromBytes = Math.max(0, fileSize - suffix);
    toBytes = fileSize - 1;
  } else if (toBytesStr === "") {
    // bytes=X-  → from X to end
    fromBytes = parseInt(fromBytesStr, 10);
    toBytes = fileSize - 1;
  } else {
    fromBytes = parseInt(fromBytesStr, 10);
    toBytes = parseInt(toBytesStr, 10);
  }

  if (fromBytes > toBytes || fromBytes >= fileSize) return null;

  toBytes = Math.min(toBytes, fileSize - 1);
  return { fromBytes, toBytes };
}

/**
 * Build an HTTP 206 Partial Content response from a `Blob` slice.
 *
 * @param body        The sliced blob (already trimmed to the requested range).
 * @param fromBytes   Inclusive start byte.
 * @param toBytes     Inclusive end byte.
 * @param totalSize   Full resource size (used in `Content-Range`).
 * @param contentType MIME type for the `Content-Type` header.
 */
export function buildRangeResponse(
  body: Blob,
  fromBytes: number,
  toBytes: number,
  totalSize: number,
  contentType: string,
): Response {
  return new Response(body, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Range": `bytes ${fromBytes}-${toBytes}/${totalSize}`,
      "Content-Length": String(toBytes - fromBytes + 1),
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
    },
  });
}
