/**
 * Encode a cache key into an OPFS-safe filename.
 * OPFS filenames cannot contain '/' or '\0', and some platforms
 * restrict other characters. Base64url is safe everywhere.
 *
 * Shared between OPFSStorageAdapter (main thread) and the SW
 * Range handler so both reference the same files.
 */
export function keyToFilename(cacheKey: string): string {
  const bytes = new TextEncoder().encode(cacheKey);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Reverse a base64url filename back to the original cache key.
 */
export function filenameToKey(filename: string): string {
  let base64 = filename.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4 !== 0) base64 += "=";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}
