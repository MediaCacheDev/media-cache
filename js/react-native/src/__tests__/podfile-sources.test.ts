import { describe, expect, it } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { addMediaCachePodSources, SPECS_REPO_URL, CDN_URL } = require('../../bin/podfile-sources');

const sources = (podfile: string) =>
  podfile
    .split('\n')
    .filter((l) => /^\s*source\s/.test(l))
    .map((l) => l.trim());

describe('addMediaCachePodSources', () => {
  it('adds the CDN and the spec repo to a Podfile with no sources', () => {
    const podfile = "require 'json'\n\ntarget 'App' do\n  use_react_native!\nend\n";
    const { contents, changed } = addMediaCachePodSources(podfile);
    expect(changed).toBe(true);
    expect(sources(contents)).toEqual([`source '${CDN_URL}'`, `source '${SPECS_REPO_URL}'`]);
    expect(contents.indexOf('source')).toBeLessThan(contents.indexOf("target 'App'"));
    expect(contents.endsWith("end\n")).toBe(true);
  });

  it('keeps existing sources and adds the spec repo after the last one', () => {
    const podfile =
      "source 'https://github.com/CocoaPods/Specs.git'\nsource 'https://example.com/private-specs.git'\n\ntarget 'App' do\nend\n";
    const { contents, changed } = addMediaCachePodSources(podfile);
    expect(changed).toBe(true);
    expect(sources(contents)).toEqual([
      "source 'https://github.com/CocoaPods/Specs.git'",
      "source 'https://example.com/private-specs.git'",
      `source '${SPECS_REPO_URL}'`,
    ]);
  });

  it('is idempotent', () => {
    const once = addMediaCachePodSources("target 'App' do\nend\n").contents;
    const twice = addMediaCachePodSources(once);
    expect(twice.changed).toBe(false);
    expect(twice.contents).toBe(once);
  });

  it('recognises the spec repo written without .git or with double quotes', () => {
    for (const line of [
      'source "https://github.com/MediaCacheDev/podspecs"',
      "  source 'https://github.com/mediacachedev/podspecs.git'",
    ]) {
      expect(addMediaCachePodSources(`${line}\ntarget 'App' do\nend\n`).changed).toBe(false);
    }
  });

  it('ignores commented-out source lines', () => {
    const { contents } = addMediaCachePodSources(
      `# source '${SPECS_REPO_URL}'\ntarget 'App' do\nend\n`,
    );
    expect(sources(contents)).toEqual([`source '${CDN_URL}'`, `source '${SPECS_REPO_URL}'`]);
  });
});
