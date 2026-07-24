/**
 * Tests for the `plugin-ref` singleton used to share the registered
 * MediaCache plugin with other modules (notably `media-cache-player`).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { getPluginRef, setPluginRef } from '../plugin-ref';
import type { MediaCachePlugin } from '../definitions';

describe('plugin-ref', () => {
  beforeEach(() => {
    // Reset the module-level ref between tests. `setPluginRef` takes a
    // non-null value per its type; casting `null` is safe for test cleanup.
    setPluginRef(null as unknown as MediaCachePlugin);
  });

  it('returns null before any plugin is registered', () => {
    expect(getPluginRef()).toBeNull();
  });

  it('returns the exact reference passed to setPluginRef', () => {
    const fakePlugin = { create: () => {} } as unknown as MediaCachePlugin;
    setPluginRef(fakePlugin);
    expect(getPluginRef()).toBe(fakePlugin);
  });

  it('overwrites the stored reference on subsequent setPluginRef calls', () => {
    const first = { id: 1 } as unknown as MediaCachePlugin;
    const second = { id: 2 } as unknown as MediaCachePlugin;
    setPluginRef(first);
    setPluginRef(second);
    expect(getPluginRef()).toBe(second);
    expect(getPluginRef()).not.toBe(first);
  });
});
