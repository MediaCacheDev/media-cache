import type { SimResponse } from "./types.js";

export interface RangeResult {
  status: 200 | 206 | 416;
  headers: Record<string, string>;
  body: ArrayBuffer;
}

/**
 * Parse a Range header and build the appropriate response.
 * Supports single byte ranges only (no multipart).
 */
export function handleRangeRequest(
  rangeHeader: string | undefined,
  fullBody: ArrayBuffer,
  contentType: string
): RangeResult {
  const totalSize = fullBody.byteLength;

  if (!rangeHeader) {
    return {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(totalSize),
        "Accept-Ranges": "bytes",
      },
      body: fullBody,
    };
  }

  const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) {
    return rangeNotSatisfiable(totalSize, contentType);
  }

  let start: number;
  let end: number;

  if (match[1] === "" && match[2] !== "") {
    // suffix range: bytes=-500 (last 500 bytes)
    const suffix = parseInt(match[2], 10);
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else if (match[1] !== "" && match[2] === "") {
    // open-ended: bytes=500-
    start = parseInt(match[1], 10);
    end = totalSize - 1;
  } else {
    start = parseInt(match[1], 10);
    end = parseInt(match[2], 10);
  }

  if (start > end || start >= totalSize) {
    return rangeNotSatisfiable(totalSize, contentType);
  }

  end = Math.min(end, totalSize - 1);
  const slicedBody = fullBody.slice(start, end + 1);

  return {
    status: 206,
    headers: {
      "Content-Type": contentType,
      "Content-Range": `bytes ${start}-${end}/${totalSize}`,
      "Content-Length": String(slicedBody.byteLength),
      "Accept-Ranges": "bytes",
    },
    body: slicedBody,
  };
}

function rangeNotSatisfiable(
  totalSize: number,
  contentType: string
): RangeResult {
  return {
    status: 416,
    headers: {
      "Content-Range": `bytes */${totalSize}`,
      "Content-Type": contentType,
    },
    body: new ArrayBuffer(0),
  };
}
