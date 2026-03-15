import type { AssetConfig } from "./types.js";

/**
 * Generate deterministic binary filler data for an asset.
 * The pattern repeats so range requests return consistent data.
 */
export function generateAssetBody(config: AssetConfig): ArrayBuffer {
  if (config.body) return config.body();

  const buf = new Uint8Array(config.size);
  for (let i = 0; i < config.size; i++) {
    buf[i] = i % 256;
  }
  return buf.buffer as ArrayBuffer;
}

/** Build a simple etag from asset path and size. */
export function assetEtag(config: AssetConfig): string {
  return `${config.path}-${config.size}`;
}
