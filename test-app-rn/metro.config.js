const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

// Enable package.json "exports" field resolution (required for media-cache subpaths)
config.resolver.unstable_enablePackageExports = true;

// Watch the local media-cache-react-native package and core package
const rnModulePath = path.resolve(__dirname, '../media-cache-react-native');
const mediaCachePath = path.resolve(__dirname, '../packages/media-cache');
config.watchFolders = [rnModulePath, mediaCachePath];

// Ensure these local packages resolve node_modules from here
config.resolver.nodeModulesPaths = [
  path.resolve(__dirname, 'node_modules'),
];

module.exports = config;
