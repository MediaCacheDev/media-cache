const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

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
