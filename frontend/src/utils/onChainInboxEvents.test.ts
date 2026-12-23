import { describe, it, expect } from 'vitest';
import type { StreamedContractEvent } from '../hooks/useContractEvents';
import { toOnChainInboxEvent, toOnChainInboxEvents } from './onChainInboxEvents';

function ev(id: string, topic: string[], timestamp = '2026-12-20T10:00:00Z'): StreamedContractEvent {
  return { id, type: 'contract', contractId: 'C1', topic, value: null, ledger: 42, txHash: 'tx', timestamp };
}

describe('toOnChainInboxEvent (#1458)', () => {
  it('maps issuance topics to CredentialIssued', () => {
    expect(toOnChainInboxEvent(ev('a', ['CRED', 'issued']))?.type).toBe('CredentialIssued');
    expect(toOnChainInboxEvent(ev('a', ['ATTEST', 'ATISSUE']))?.type).toBe('CredentialIssued');
  });

  it('maps revocation topics to CredentialRevoked', () => {
    expect(toOnChainInboxEvent(ev('a', ['CRED', 'revoked']))?.type).toBe('CredentialRevoked');
    expect(toOnChainInboxEvent(ev('a', ['ATTEST', 'ATREVOKE']))?.type).toBe('CredentialRevoked');
  });

  it('maps IDENTITY,updated to DidUpdated and ignores IDENTITY,created', () => {
    expect(toOnChainInboxEvent(ev('a', ['IDENTITY', 'updated']))?.type).toBe('DidUpdated');
    expect(toOnChainInboxEvent(ev('a', ['IDENTITY', 'created']))).toBeNull();
  });

  it('returns null for other topics and for an empty topic', () => {
    expect(toOnChainInboxEvent(ev('a', ['SCORE', 'updated']))).toBeNull();
    expect(toOnChainInboxEvent(ev('a', []))).toBeNull();
  });

  it('returns null when the timestamp cannot be parsed', () => {
    expect(toOnChainInboxEvent(ev('a', ['CRED', 'issued'], 'bad date'))).toBeNull();
  });

  it('keeps id, ledger and timestamp in ms', () => {
    expect(toOnChainInboxEvent(ev('abc', ['CRED', 'issued']))).toMatchObject({
      id: 'abc',
      ledger: 42,
      timestamp: Date.parse('2026-12-20T10:00:00Z'),
    });
  });
});

describe('toOnChainInboxEvents (#1458)', () => {
  it('drops events the inbox does not show', () => {
    const out = toOnChainInboxEvents([ev('a', ['CRED', 'issued']), ev('b', ['SCORE', 'updated'])]);
    expect(out.map((e) => e.id)).toEqual(['a']);
  });
});
