import { describe, it, expect } from 'vitest';
import { compareDids } from './DidComparison';

const a = { did: 'did:a', attestations: [{ id: '1', credentialType: 'Kyc' }, { id: '2', credentialType: 'Kyc' }, { id: '3', credentialType: 'Reputation' }], metadata: { name: 'Ada', city: 'Lagos' } };
const b = { did: 'did:b', attestations: [{ id: '4', credentialType: 'Kyc' }, { id: '5', credentialType: 'Issuer' }], metadata: { name: 'Ada', country: 'NG' } };

describe('compareDids (#1455)', () => {
  it('counts attestations per type and marks one-sided and changed types', () => {
    const { attestations } = compareDids(a, b);
    const byType = Object.fromEntries(attestations.map((x) => [x.credentialType, x]));
    expect(byType.Kyc).toMatchObject({ leftCount: 2, rightCount: 1, status: 'changed' });
    expect(byType.Reputation.status).toBe('left');
    expect(byType.Issuer.status).toBe('right');
  });

  it('marks metadata as same, left-only, right-only or changed', () => {
    const { metadata } = compareDids(a, b);
    const byKey = Object.fromEntries(metadata.map((m) => [m.key, m]));
    expect(byKey.name.status).toBe('same');
    expect(byKey.city.status).toBe('left');
    expect(byKey.country.status).toBe('right');
    const changed = compareDids({ ...a, metadata: { name: 'Ada' } }, { ...b, metadata: { name: 'Eve' } });
    expect(changed.metadata[0]).toMatchObject({ key: 'name', status: 'changed' });
  });

  it('counts differences and reports none for identical identities', () => {
    expect(compareDids(a, a).differences).toBe(0);
    expect(compareDids(a, b).differences).toBeGreaterThan(0);
  });

  it('treats a metadata value of empty string as present, not missing', () => {
    const r = compareDids({ ...a, metadata: { note: '' } }, { ...a, metadata: {} });
    expect(r.metadata.find((m) => m.key === 'note')?.status).toBe('left');
  });
});
