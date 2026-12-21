import { describe, it, expect } from 'vitest';
import { avatarGatewayUrl, DEFAULT_IPFS_GATEWAY } from './avatarUrl';

describe('avatarGatewayUrl (#1550)', () => {
  it('builds a gateway URL from a bare CID', () => {
    expect(avatarGatewayUrl('bafyabc')).toBe(`${DEFAULT_IPFS_GATEWAY}bafyabc`);
  });

  it('accepts an ipfs:// reference', () => {
    expect(avatarGatewayUrl('ipfs://bafyabc', 'https://gw.example/ipfs/')).toBe('https://gw.example/ipfs/bafyabc');
  });

  it('returns null when there is no CID', () => {
    expect(avatarGatewayUrl(null)).toBeNull();
    expect(avatarGatewayUrl('  ')).toBeNull();
  });
});
