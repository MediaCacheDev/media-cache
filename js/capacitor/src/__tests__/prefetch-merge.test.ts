import { describe, it, expect } from 'vitest';
import { mergePrefetchOptions } from '../prefetch';

describe('mergePrefetchOptions', () => {
  it('merges item timeouts over shared ones field by field', () => {
    const merged = mergePrefetchOptions(
      { timeouts: { connectMs: 1_000, stallMs: 2_000 } },
      { timeouts: { stallMs: 3_000 } },
    );
    expect(merged.timeouts).toEqual({ connectMs: 1_000, stallMs: 3_000 });
  });

  it('leaves timeouts unset when neither layer has them', () => {
    expect(mergePrefetchOptions({}, {}).timeouts).toBeUndefined();
  });
});
