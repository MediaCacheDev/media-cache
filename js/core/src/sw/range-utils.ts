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
): { start: number; end: number } | null {
  const match = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;

  const [, startStr, endStr] = match;

  if (startStr === "" && endStr === "") return null;

  let start: number;
  let end: number;

  if (startStr === "") {
    // bytes=-Y  → last Y bytes
    const suffix = parseInt(endStr, 10);
    if (suffix <= 0) return null;
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else if (endStr === "") {
    // bytes=X-  → from X to end
    start = parseInt(startStr, 10);
    end = fileSize - 1;
  } else {
    start = parseInt(startStr, 10);
    end = parseInt(endStr, 10);
  }

  if (start > end || start >= fileSize) return null;

  end = Math.min(end, fileSize - 1);
  return { start, end };
}

/**
 * Build an HTTP 206 Partial Content response from a `Blob` slice.
 *
 * @param body        The sliced blob (already trimmed to the requested range).
 * @param start       Inclusive start byte.
 * @param end         Inclusive end byte.
 * @param totalSize   Full resource size (used in `Content-Range`).
 * @param contentType MIME type for the `Content-Type` header.
 */
export function buildRangeResponse(
  body: Blob,
  start: number,
  end: number,
  totalSize: number,
  contentType: string,
): Response {
  return new Response(body, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Range": `bytes ${start}-${end}/${totalSize}`,
      "Content-Length": String(end - start + 1),
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
    },
  });
}
