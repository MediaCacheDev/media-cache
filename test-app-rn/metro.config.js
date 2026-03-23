const path = require('path');
const {getDefaultConfig, mergeConfig} = require('@react-native/metro-config');

const rnModulePath = path.resolve(__dirname, '../media-cache-react-native');

const config = {
  watchFolders: [rnModulePath],
  resolver: {
    nodeModulesPaths: [
      path.resolve(__dirname, 'node_modules'),
    ],
  },
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
