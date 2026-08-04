const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');
const { FileStore } = require('metro-cache');

const config = getDefaultConfig(__dirname);

// Keep this app's Metro caches inside the app, not in the shared temp directory.
// Both Metro and Expo default the transform cache to `os.tmpdir()/metro-cache`
// and the file map to `os.tmpdir()/metro-file-map-<hash>`, which every React
// Native project on the machine shares. `make reset-rn-metro` and `make clean`
// need to be able to clear *this* app's cache when a republished tarball leaves a
// stale entry behind, and with the default locations the only way to do that is
// to delete everyone's. Pinned here, the reset is a directory inside the repo.
const metroCacheDir = path.join(__dirname, '.metro-cache');
const fileMapCacheDir = path.join(metroCacheDir, 'file-map');
// FileStore makes its own root; metro-file-map does not, and Metro dies on
// startup with ENOENT if the directory it was pointed at is missing.
require('fs').mkdirSync(fileMapCacheDir, { recursive: true });

config.cacheStores = [new FileStore({ root: path.join(metroCacheDir, 'transform') })];
config.fileMapCacheDirectory = fileMapCacheDir;

// Enable package.json "exports" field resolution (required for media-cache subpaths)
config.resolver.unstable_enablePackageExports = true;

// `media-cache` and `media-cache-react-native` are installed as real directories
// from tarballs (see `make install-test-app-rn`). Do NOT add the source packages
// to watchFolders — that caused Metro's TreeFS to see node_modules/media-cache as
// both a file (stale symlink entry from the pre-tarball era) and a directory,
// which crashes the bundler on startup:
//   "TreeFS: Could not add directory node_modules/media-cache ... already exists
//    in the file map as a file."
// To iterate on the source packages, re-run `make install-test-app-rn` and restart
// Metro with `--clear` (or `npm start -- --clear`).

// Confine module resolution to this app's own node_modules so Metro doesn't walk
// up into the monorepo root and resolve a second copy of React/etc.
config.resolver.nodeModulesPaths = [
  path.resolve(__dirname, 'node_modules'),
];

module.exports = config;
