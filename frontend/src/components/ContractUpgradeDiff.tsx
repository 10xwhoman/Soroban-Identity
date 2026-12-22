import { useEffect, useMemo, useState } from 'react';

/** Metadata returned by GET /admin/contracts/wasm/:hash/metadata. */
export interface ContractWasmMetadata {
  hash: string;
  wasmSize: number;
  functions: Array<{ name: string; signature: string }>;
  storageKeys: Array<{ name: string; schema: string }>;
}

export type DiffStatus = 'added' | 'removed' | 'changed' | 'unchanged';

export interface DiffRow {
  name: string;
  status: DiffStatus;
  before?: string;
  after?: string;
}

/** Compares two named-item lists keyed by name. */
export function diffByName(
  before: Array<{ name: string; value: string }>,
  after: Array<{ name: string; value: string }>,
): DiffRow[] {
  const a = new Map(before.map((i) => [i.name, i.value]));
  const b = new Map(after.map((i) => [i.name, i.value]));
  const names = Array.from(new Set([...a.keys(), ...b.keys()])).sort();
  return names.map((name) => {
    const prev = a.get(name);
    const next = b.get(name);
    let status: DiffStatus = 'unchanged';
    if (prev === undefined) status = 'added';
    else if (next === undefined) status = 'removed';
    else if (prev !== next) status = 'changed';
    return { name, status, before: prev, after: next };
  });
}

function serverBase(): string {
  const env = import.meta.env as Record<string, string | undefined>;
  return (env.VITE_SERVER_URL || '/api').replace(/\/$/, '');
}

class ForbiddenError extends Error {}

async function fetchMetadata(hash: string, headers: HeadersInit, signal: AbortSignal): Promise<ContractWasmMetadata> {
  const res = await fetch(`${serverBase()}/admin/contracts/wasm/${encodeURIComponent(hash)}/metadata`, { headers, signal });
  if (res.status === 401 || res.status === 403) throw new ForbiddenError('Forbidden');
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Metadata request failed (${res.status})`);
  }
  return (await res.json()) as ContractWasmMetadata;
}

const STATUS_STYLE: Record<DiffStatus, { color: string; bg: string; sign: string }> = {
  added: { color: 'var(--success, #16a34a)', bg: 'rgba(22,163,74,0.1)', sign: '+' },
  removed: { color: 'var(--error, #dc2626)', bg: 'rgba(220,38,38,0.1)', sign: '−' },
  changed: { color: 'var(--warning, #d97706)', bg: 'rgba(217,119,6,0.1)', sign: '~' },
  unchanged: { color: 'var(--text-muted, #64748b)', bg: 'transparent', sign: ' ' },
};

const mono = { fontFamily: 'monospace', fontSize: '0.8rem', wordBreak: 'break-all' as const };

function DiffSection({ title, rows }: { title: string; rows: DiffRow[] }) {
  const changed = rows.filter((r) => r.status !== 'unchanged');
  const unchanged = rows.filter((r) => r.status === 'unchanged');
  const renderRow = (r: DiffRow) => {
    const s = STATUS_STYLE[r.status];
    return (
      <tr key={r.name} data-status={r.status} style={{ background: s.bg }}>
        <td style={{ ...mono, color: s.color, width: '1.25rem' }} aria-label={r.status}>{s.sign}</td>
        <td style={{ ...mono, textDecoration: r.status === 'removed' ? 'line-through' : undefined }}>{r.before ?? ''}</td>
        <td style={mono}>{r.after ?? ''}</td>
      </tr>
    );
  };
  return (
    <section style={{ marginTop: '1rem' }}>
      <h4 style={{ margin: '0 0 0.25rem' }}>
        {title} <small style={{ color: 'var(--text-muted)' }}>({changed.length} changed)</small>
      </h4>
      <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
        <thead>
          <tr>
            <th style={{ width: '1.25rem' }} aria-label="Change" />
            <th style={{ textAlign: 'left' }}>Current</th>
            <th style={{ textAlign: 'left' }}>Proposed</th>
          </tr>
        </thead>
        <tbody>
          {changed.length === 0 && (
            <tr><td colSpan={3} style={{ color: 'var(--text-muted)' }}>No changes</td></tr>
          )}
          {changed.map(renderRow)}
        </tbody>
      </table>
      {unchanged.length > 0 && (
        <details>
          <summary>{unchanged.length} unchanged</summary>
          <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
            <tbody>{unchanged.map(renderRow)}</tbody>
          </table>
        </details>
      )}
    </section>
  );
}

export interface ContractUpgradeDiffProps {
  currentHash: string;
  proposedHash: string;
  /** Whether the viewer holds the admin role. Non-admins see a 403 message. */
  isAdmin: boolean;
  /** Extra request headers (e.g. Authorization / x-api-key) for admin endpoints. */
  authHeaders?: Record<string, string>;
  /** Called after the decision is recorded server-side. */
  onDecision?: (decision: 'approved' | 'rejected') => void;
}

/**
 * Admin panel comparing the currently deployed contract WASM with a proposed
 * upgrade (#1551): exported functions and storage key schema are diffed
 * side by side, unchanged entries are collapsed, and the admin can approve
 * or reject the upgrade from the panel.
 */
export default function ContractUpgradeDiff({
  currentHash,
  proposedHash,
  isAdmin,
  authHeaders = {},
  onDecision,
}: ContractUpgradeDiffProps) {
  const [meta, setMeta] = useState<[ContractWasmMetadata, ContractWasmMetadata] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(!isAdmin);
  const [decision, setDecision] = useState<'approved' | 'rejected' | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const headersKey = JSON.stringify(authHeaders);

  useEffect(() => {
    setForbidden(!isAdmin);
    if (!isAdmin) return;
    const ctrl = new AbortController();
    const headers = JSON.parse(headersKey) as Record<string, string>;
    setMeta(null);
    setError(null);
    setDecision(null);
    Promise.all([
      fetchMetadata(currentHash, headers, ctrl.signal),
      fetchMetadata(proposedHash, headers, ctrl.signal),
    ])
      .then(setMeta)
      .catch((e: unknown) => {
        if (ctrl.signal.aborted) return;
        if (e instanceof ForbiddenError) setForbidden(true);
        else setError(e instanceof Error ? e.message : 'Failed to load contract metadata');
      });
    return () => ctrl.abort();
  }, [currentHash, proposedHash, isAdmin, headersKey]);

  const diff = useMemo(() => {
    if (!meta) return null;
    const [cur, next] = meta;
    return {
      functions: diffByName(
        cur.functions.map((f) => ({ name: f.name, value: f.signature })),
        next.functions.map((f) => ({ name: f.name, value: f.signature })),
      ),
      storageKeys: diffByName(
        cur.storageKeys.map((k) => ({ name: k.name, value: k.schema })),
        next.storageKeys.map((k) => ({ name: k.name, value: k.schema })),
      ),
    };
  }, [meta]);

  const decide = async (d: 'approved' | 'rejected') => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`${serverBase()}/admin/contracts/upgrades`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders },
        body: JSON.stringify({ currentHash, proposedHash, decision: d }),
      });
      if (res.status === 401 || res.status === 403) {
        setForbidden(true);
        return;
      }
      if (!res.ok) throw new Error(`Recording decision failed (${res.status})`);
      setDecision(d);
      onDecision?.(d);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Recording decision failed');
    } finally {
      setSubmitting(false);
    }
  };

  if (forbidden) {
    return (
      <section className="card" aria-labelledby="upgrade-diff-title">
        <h3 id="upgrade-diff-title">Contract upgrade review</h3>
        <p role="alert" style={{ color: 'var(--error, #dc2626)' }}>
          403 — Forbidden. Only administrators can review contract upgrades.
        </p>
      </section>
    );
  }

  return (
    <section className="card" aria-labelledby="upgrade-diff-title">
      <h3 id="upgrade-diff-title">Contract upgrade review</h3>
      <dl style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '0.25rem 0.75rem', margin: 0 }}>
        <dt>Current WASM</dt>
        <dd style={{ margin: 0, ...mono }}>{currentHash}</dd>
        <dt>Proposed WASM</dt>
        <dd style={{ margin: 0, ...mono }}>{proposedHash}</dd>
      </dl>
      {error && <p role="alert" style={{ color: 'var(--error, #dc2626)' }}>{error}</p>}
      {!error && !diff && <p aria-busy="true">Loading contract metadata…</p>}
      {diff && meta && (
        <>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            WASM size: {meta[0].wasmSize.toLocaleString()} → {meta[1].wasmSize.toLocaleString()} bytes
          </p>
          <DiffSection title="Exported functions" rows={diff.functions} />
          <DiffSection title="Storage key schema" rows={diff.storageKeys} />
          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', marginTop: '1rem' }}>
            {decision ? (
              <p role="status" style={{ margin: 0 }}>
                Upgrade {decision}.
              </p>
            ) : (
              <>
                <button className="btn-danger" disabled={submitting} onClick={() => void decide('rejected')}>
                  Reject upgrade
                </button>
                <button className="btn-primary" disabled={submitting} onClick={() => void decide('approved')}>
                  Approve upgrade
                </button>
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}
