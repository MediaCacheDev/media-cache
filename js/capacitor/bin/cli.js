#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { addMediaCachePodSources, SPECS_REPO_URL } = require('./podfile-sources');

const PACKAGE = require('../package.json').name;

// React Native keeps the Podfile in ios/, Capacitor in ios/App/.
const DEFAULT_PODFILES = ['ios/Podfile', 'ios/App/Podfile'];
// The package Capacitor's Swift Package Manager template links plugins through.
const SPM_APP_PACKAGE = 'ios/App/CapApp-SPM/Package.swift';

const USAGE = `Usage: npx ${PACKAGE} setup-ios [path/to/Podfile]

Adds the CocoaPods source line for ${SPECS_REPO_URL}, where MediaCacheKit
is published, to the app's Podfile. Safe to run again. Looks for
${DEFAULT_PODFILES.join(' or ')} when no path is given.`;

function main(argv) {
  const [command, podfileArg] = argv;
  if (command === '--help' || command === '-h' || command === undefined) {
    console.log(USAGE);
    return command === undefined ? 1 : 0;
  }
  if (command !== 'setup-ios') {
    console.error(`Unknown command: ${command}\n\n${USAGE}`);
    return 1;
  }

  const candidates = podfileArg ? [podfileArg] : DEFAULT_PODFILES;
  const podfile = candidates.map((p) => path.resolve(p)).find((p) => fs.existsSync(p));
  if (!podfile && !podfileArg && fs.existsSync(path.resolve(SPM_APP_PACKAGE))) {
    console.log(
      `${SPM_APP_PACKAGE} found and no Podfile: this app uses Swift Package Manager, ` +
        'which fetches MediaCacheKit by itself. Nothing to set up.',
    );
    return 0;
  }
  if (!podfile) {
    console.error(`No Podfile found at ${candidates.join(' or ')}. Pass its path.`);
    return 1;
  }

  const { contents, changed } = addMediaCachePodSources(fs.readFileSync(podfile, 'utf8'));
  if (!changed) {
    console.log(`${path.relative(process.cwd(), podfile)} already has the media-cache spec repo.`);
    return 0;
  }
  fs.writeFileSync(podfile, contents);
  console.log(`Added the media-cache spec repo to ${path.relative(process.cwd(), podfile)}. Run pod install.`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
