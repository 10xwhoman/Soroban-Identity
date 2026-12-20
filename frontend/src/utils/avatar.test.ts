import { describe, it, expect } from 'vitest';
import { avatarHue, didLocalPart, initialsFromDid, AVATAR_FALLBACK_TIMEOUT_MS, AVATAR_FADE_MS } from './avatar';

describe('avatar helpers (#1550)', () => {
  it('takes the last DID segment as the local part', () => {
    expect(didLocalPart('did:stellar:GABCXYZ')).toBe('GABCXYZ');
    expect(didLocalPart('plain')).toBe('plain');
  });

  it('builds two-letter initials and a placeholder for empty input', () => {
    expect(initialsFromDid('did:stellar:gabc')).toBe('GA');
    expect(initialsFromDid('did:x:!!')).toBe('?');
  });

  it('gives the same hue for the same DID and a value in range', () => {
    expect(avatarHue('did:stellar:G1')).toBe(avatarHue('did:stellar:G1'));
    const hue = avatarHue('did:stellar:G2');
    expect(hue).toBeGreaterThanOrEqual(0);
    expect(hue).toBeLessThan(360);
  });

  it('uses the timing from the issue: 5 s fallback and 300 ms fade', () => {
    expect(AVATAR_FALLBACK_TIMEOUT_MS).toBe(5000);
    expect(AVATAR_FADE_MS).toBe(300);
  });
});
