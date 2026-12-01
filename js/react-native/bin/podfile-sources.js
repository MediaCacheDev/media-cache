'use strict';

/**
 * Adds the CocoaPods `source` lines an app needs to resolve MediaCacheKit and
 * CMediaCache, which are published to the MediaCacheDev/podspecs spec repo
 * rather than to CocoaPods Trunk.
 *
 * Used by the Expo config plugin and by the `setup-ios` command, in both
 * media-cache-react-native and media-cache-capacitor.
 */

const SPECS_REPO_URL = 'https://github.com/MediaCacheDev/podspecs.git';
const CDN_URL = 'https://cdn.cocoapods.org/';

const MARKER = '# media-cache: MediaCacheKit and CMediaCache come from this spec repo.';

const SOURCE_LINE = /^\s*source\s+['"]([^'"]+)['"]/;
const SPECS_REPO = /github\.com\/MediaCacheDev\/podspecs(\.git)?\/?$/i;

/**
 * Returns `contents` with the spec repo's `source` line added, or unchanged
 * if it is already there.
 *
 * A Podfile with no `source` lines resolves pods from the CocoaPods CDN by
 * default, and adding any `source` line turns that default off, so the CDN
 * is added too. A Podfile that already lists its own sources keeps them, and
 * gets the spec repo after the last one.
 *
 * @param {string} contents The Podfile.
 * @returns {{ contents: string, changed: boolean }}
 */
function addMediaCachePodSources(contents) {
  const lines = contents.split('\n');
  let lastSource = -1;
  for (let i = 0; i < lines.length; i++) {
    const match = SOURCE_LINE.exec(lines[i]);
    if (!match) continue;
    if (SPECS_REPO.test(match[1])) return { contents, changed: false };
    lastSource = i;
  }

  const added = [MARKER, `source '${SPECS_REPO_URL}'`];
  if (lastSource === -1) {
    lines.splice(0, 0, `source '${CDN_URL}'`, ...added, '');
  } else {
    lines.splice(lastSource + 1, 0, ...added);
  }
  return { contents: lines.join('\n'), changed: true };
}

module.exports = { addMediaCachePodSources, SPECS_REPO_URL, CDN_URL };
