import { describe, it, expect } from 'vitest';
import { identityLineWidths } from './SkeletonCard';

describe('identityLineWidths (#1543)', () => {
  it('defaults-shaped output has five rows ending in the shortest width', () => {
    const widths = identityLineWidths(5);
    expect(widths).toHaveLength(5);
    expect(widths[4]).toBe('60%');
    expect(widths.slice(0, 4)).toEqual(['100%', '100%', '85%', '90%']);
  });

  it('honours the lines prop for varying heights', () => {
    expect(identityLineWidths(2)).toEqual(['100%', '60%']);
    expect(identityLineWidths(8)).toHaveLength(8);
  });

  it('never returns an empty list', () => {
    expect(identityLineWidths(0)).toHaveLength(1);
    expect(identityLineWidths(-3)).toHaveLength(1);
  });
});
