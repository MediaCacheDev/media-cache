import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs app.plugin.js through Expo's own mod compiler, the step `expo prebuild`
// runs after generating ios/, so the Podfile is read and written by Expo.
/* eslint-disable @typescript-eslint/no-require-imports */
const { compileModsAsync } = require('expo/config-plugins');
const withMediaCache = require('../../app.plugin');
const { SPECS_REPO_URL, CDN_URL } = require('../../bin/podfile-sources');
/* eslint-enable @typescript-eslint/no-require-imports */

const PODFILE = "platform :ios, '15.1'\n\ntarget 'App' do\n  use_expo_modules!\nend\n";

let projectRoot: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'mc-expo-plugin-'));
  mkdirSync(join(projectRoot, 'ios'));
  writeFileSync(join(projectRoot, 'ios/Podfile'), PODFILE);
  writeFileSync(join(projectRoot, 'package.json'), '{"name":"app"}');
});

afterEach(() => rmSync(projectRoot, { recursive: true, force: true }));

async function prebuild() {
  const config = withMediaCache({ name: 'app', slug: 'app' });
  await compileModsAsync(config, { projectRoot, platforms: ['ios'], introspect: false });
  return readFileSync(join(projectRoot, 'ios/Podfile'), 'utf8');
}

describe('Expo config plugin', () => {
  it('writes the CDN and the spec repo into the Podfile', async () => {
    const podfile = await prebuild();
    expect(podfile).toContain(`source '${CDN_URL}'`);
    expect(podfile).toContain(`source '${SPECS_REPO_URL}'`);
    expect(podfile.indexOf(SPECS_REPO_URL)).toBeLessThan(podfile.indexOf("target 'App'"));
  });

  it('leaves the Podfile unchanged on a second prebuild', async () => {
    const once = await prebuild();
    expect(await prebuild()).toBe(once);
  });
});
