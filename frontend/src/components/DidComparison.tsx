import React, { useMemo } from 'react';

/**
 * Side-by-side comparison of two DIDs (#1455).
 *
 * Attestations are matched by credential type. Metadata is matched by key.
 * Each difference is labelled "only left", "only right" or "changed".
 */

export interface ComparableAttestation {
  id: string;
  credentialType: string;
}

export interface ComparableDid {
  did: string;
  attestations: ComparableAttestation[];
  metadata: Record<string, string>;
}

export type DiffStatus = 'same' | 'left' | 'right' | 'changed';

export interface AttestationDiff {
  credentialType: string;
  leftCount: number;
  rightCount: number;
  status: DiffStatus;
}

export interface MetadataDiff {
  key: string;
  left: string | null;
  right: string | null;
  status: DiffStatus;
}

export interface DidComparisonResult {
  attestations: AttestationDiff[];
  metadata: MetadataDiff[];
  differences: number;
}

function countByType(list: ComparableAttestation[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const a of list) counts.set(a.credentialType, (counts.get(a.credentialType) ?? 0) + 1);
  return counts;
}

export function compareDids(left: ComparableDid, right: ComparableDid): DidComparisonResult {
  const leftCounts = countByType(left.attestations);
  const rightCounts = countByType(right.attestations);
  const types = [...new Set([...leftCounts.keys(), ...rightCounts.keys()])].sort();

  const attestations: AttestationDiff[] = types.map((credentialType) => {
    const leftCount = leftCounts.get(credentialType) ?? 0;
    const rightCount = rightCounts.get(credentialType) ?? 0;
    let status: DiffStatus = 'same';
    if (leftCount && !rightCount) status = 'left';
    else if (!leftCount && rightCount) status = 'right';
    else if (leftCount !== rightCount) status = 'changed';
    return { credentialType, leftCount, rightCount, status };
  });

  const keys = [...new Set([...Object.keys(left.metadata), ...Object.keys(right.metadata)])].sort();
  const metadata: MetadataDiff[] = keys.map((key) => {
    const l = Object.prototype.hasOwnProperty.call(left.metadata, key) ? left.metadata[key] : null;
    const r = Object.prototype.hasOwnProperty.call(right.metadata, key) ? right.metadata[key] : null;
    let status: DiffStatus = 'same';
    if (l !== null && r === null) status = 'left';
    else if (l === null && r !== null) status = 'right';
    else if (l !== r) status = 'changed';
    return { key, left: l, right: r, status };
  });

  const differences =
    attestations.filter((a) => a.status !== 'same').length + metadata.filter((m) => m.status !== 'same').length;

  return { attestations, metadata, differences };
}

const STATUS_LABEL: Record<DiffStatus, string> = {
  same: 'Same',
  left: 'Only on left',
  right: 'Only on right',
  changed: 'Changed',
};

interface Props {
  left: ComparableDid;
  right: ComparableDid;
}

export const DidComparison: React.FC<Props> = ({ left, right }) => {
  const result = useMemo(() => compareDids(left, right), [left, right]);

  return (
    <section aria-labelledby="did-comparison-heading" className="card">
      <h3 id="did-comparison-heading">Compare identities</h3>
      <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>
        {result.differences === 0
          ? 'These identities match on attestation types and metadata.'
          : `${result.differences} difference${result.differences === 1 ? '' : 's'} found.`}
      </p>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem', fontFamily: 'monospace', fontSize: '0.8rem' }}>
        <div>{left.did}</div>
        <div>{right.did}</div>
      </div>

      <h4>Attestations</h4>
      <table>
        <caption className="sr-only">Attestation counts by type</caption>
        <thead>
          <tr><th scope="col">Type</th><th scope="col">Left</th><th scope="col">Right</th><th scope="col">Status</th></tr>
        </thead>
        <tbody>
          {result.attestations.map((a) => (
            <tr key={a.credentialType} data-status={a.status} className={a.status === 'same' ? undefined : 'diff-row'}>
              <th scope="row">{a.credentialType}</th>
              <td>{a.leftCount}</td>
              <td>{a.rightCount}</td>
              <td>{STATUS_LABEL[a.status]}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h4>Metadata</h4>
      <table>
        <caption className="sr-only">Metadata values by key</caption>
        <thead>
          <tr><th scope="col">Key</th><th scope="col">Left</th><th scope="col">Right</th><th scope="col">Status</th></tr>
        </thead>
        <tbody>
          {result.metadata.map((m) => (
            <tr key={m.key} data-status={m.status} className={m.status === 'same' ? undefined : 'diff-row'}>
              <th scope="row">{m.key}</th>
              <td>{m.left ?? '—'}</td>
              <td>{m.right ?? '—'}</td>
              <td>{STATUS_LABEL[m.status]}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
};

export default DidComparison;
