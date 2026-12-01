'use strict';

// Expo config plugin: writes the media-cache spec repo into the generated
// Podfile on every `expo prebuild`. Enable it with
// `"plugins": ["media-cache-react-native"]` in app.json.

const { withPodfile } = require('expo/config-plugins');
const { addMediaCachePodSources } = require('./bin/podfile-sources');

module.exports = function withMediaCache(config) {
  return withPodfile(config, (cfg) => {
    cfg.modResults.contents = addMediaCachePodSources(cfg.modResults.contents).contents;
    return cfg;
  });
};
