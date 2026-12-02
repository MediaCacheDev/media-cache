import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { SPECS_REPO_URL } = require('../../bin/podfile-sources');

const CLI = resolve(__dirname, '../../bin/cli.js');
const PODFILE = "platform :ios, '15.1'\n\ntarget 'App' do\n  use_react_native!\nend\n";

let app: string;

function makeApp(files: Record<string, string>): string {
  app = mkdtempSync(join(tmpdir(), 'mc-setup-ios-'));
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(app, file)), { recursive: true });
    writeFileSync(join(app, file), contents);
  }
  return app;
}

function run(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], {
    cwd: app,
    encoding: 'utf8',
  });
  return { status, out: stdout + stderr };
}

const read = (file: string) => readFileSync(join(app, file), 'utf8');

afterEach(() => rmSync(app, { recursive: true, force: true }));

describe('setup-ios', () => {
  it('adds the spec repo to a React Native Podfile, and leaves it alone the second time', () => {
    makeApp({ 'ios/Podfile': PODFILE });

    const first = run('setup-ios');
    expect(first.status).toBe(0);
    expect(first.out).toContain('Added the media-cache spec repo to ios/Podfile');
    const once = read('ios/Podfile');
    expect(once).toContain(`source '${SPECS_REPO_URL}'`);
    expect(once).toContain("target 'App' do");

    const second = run('setup-ios');
    expect(second.status).toBe(0);
    expect(second.out).toContain('already has the media-cache spec repo');
    expect(read('ios/Podfile')).toBe(once);
  });

  it('finds a Capacitor Podfile in ios/App', () => {
    makeApp({ 'ios/App/Podfile': PODFILE });
    expect(run('setup-ios').status).toBe(0);
    expect(read('ios/App/Podfile')).toContain(`source '${SPECS_REPO_URL}'`);
  });

  it('takes the Podfile path as an argument', () => {
    makeApp({ 'native/ios/Podfile': PODFILE });
    expect(run('setup-ios', 'native/ios/Podfile').status).toBe(0);
    expect(read('native/ios/Podfile')).toContain(`source '${SPECS_REPO_URL}'`);
  });

  it('has nothing to do in a Capacitor app that uses Swift Package Manager', () => {
    makeApp({ 'ios/App/CapApp-SPM/Package.swift': '// swift-tools-version: 5.9\n' });
    const { status, out } = run('setup-ios');
    expect(status).toBe(0);
    expect(out).toContain('Nothing to set up');
  });

  it('fails when there is no Podfile', () => {
    makeApp({ 'package.json': '{}' });
    const { status, out } = run('setup-ios');
    expect(status).toBe(1);
    expect(out).toContain('No Podfile found');
  });

  it('fails when the given Podfile does not exist, even in an SPM app', () => {
    makeApp({ 'ios/App/CapApp-SPM/Package.swift': '// swift-tools-version: 5.9\n' });
    const { status, out } = run('setup-ios', 'ios/App/Podfile');
    expect(status).toBe(1);
    expect(out).toContain('No Podfile found at ios/App/Podfile');
  });

  it('prints usage for --help, and fails on no or an unknown command', () => {
    makeApp({});
    expect(run('--help')).toMatchObject({ status: 0, out: expect.stringContaining('setup-ios') });
    expect(run().status).toBe(1);
    expect(run('install').out).toContain('Unknown command: install');
  });
});
