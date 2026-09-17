/**
 * Read versions.env - the repo-root source of truth for every published
 * package version.
 *
 * Shared by `gen-web-versions.mjs` (which projects it into the docs site) and
 * `gen-api.mjs` (which stamps real versions into the install snippets on the
 * /api landing page). `bump_versions.sh` sources the same file directly from
 * shell.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

/** Raw `KEY -> value` map, comments and blank lines dropped. */
export function readVersionsEnv(file = path.join(REPO_ROOT, "versions.env")) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    // `KEY=VALUE   # trailing comment`
    const m = line.match(/^([A-Z0-9_]+)=([^\s#]+)/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/**
 * versions.env variable → the docs-site package ids it governs.
 *
 * One-to-many for the native lockstep: a single MEDIA_CACHE_NATIVE_VERSION
 * covers the Swift package, the binary C pod, the Android AAR and the C++
 * source, because they are one C++ tree behind one ABI (see versions.env).
 */
export const VERSION_KEY_TO_PACKAGES = {
  MEDIA_CACHE_JS_VERSION: ["media-cache"],
  MEDIA_CACHE_RN_VERSION: ["media-cache-react-native"],
  MEDIA_CACHE_CAPACITOR_VERSION: ["media-cache-capacitor"],
  MEDIA_CACHE_NATIVE_VERSION: [
    "MediaCacheKit",
    "CMediaCache",
    "media-cache-android",
    "libmediacache",
  ],
  MEDIA_CACHE_FLUTTER_VERSION: ["media_cache"],
  MEDIA_CACHE_VIDEO_PLAYER_VERSION: ["media_cache_video_player"],
  MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION: ["media_cache_video_player_android"],
  MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION: [
    "media_cache_video_player_avfoundation",
  ],
};

/**
 * `packageId -> current version`, flattened through the mapping above.
 * Throws if versions.env is missing a key, since silently defaulting a version
 * would put a wrong number on a published install snippet.
 */
export function currentPackageVersions(env = readVersionsEnv()) {
  const missing = Object.keys(VERSION_KEY_TO_PACKAGES).filter((k) => !env[k]);
  if (missing.length) {
    throw new Error(`versions.env is missing ${missing.join(", ")}`);
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, pkgIds] of Object.entries(VERSION_KEY_TO_PACKAGES)) {
    for (const pkgId of pkgIds) out[pkgId] = env[key];
  }
  return out;
}
