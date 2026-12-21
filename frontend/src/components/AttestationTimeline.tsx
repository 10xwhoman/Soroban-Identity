import { useEffect, useMemo, useState } from 'react';
import { fetchAttestationEvents, type AttestationEvent } from '../utils/identityApi';
import { formatTimestamp } from '../utils/formatDate';

/** Events shown per page. */
export const ATTESTATION_TIMELINE_PAGE_SIZE = 20;

export type TimelineOrder = 'asc' | 'desc';

const STATUS_STYLE: Record<AttestationEvent['status'], { label: string; color: string; bg: string }> = {
  issued: { label: 'Issued', color: 'var(--success, #16a34a)', bg: 'rgba(22,163,74,0.12)' },
  updated: { label: 'Updated', color: 'var(--accent, #6366f1)', bg: 'rgba(99,102,241,0.12)' },
  revoked: { label: 'Revoked', color: 'var(--error, #dc2626)', bg: 'rgba(220,38,38,0.12)' },
};

/** Sorts events by ledger sequence (ties broken by timestamp, then id). */
export function sortAttestationEvents(events: AttestationEvent[], order: TimelineOrder = 'asc'): AttestationEvent[] {
  const dir = order === 'asc' ? 1 : -1;
  return [...events].sort(
    (a, b) => dir * (a.ledger - b.ledger || a.timestamp - b.timestamp || a.id.localeCompare(b.id)),
  );
}

function shorten(addr: string): string {
  return addr.length > 14 ? `${addr.slice(0, 6)}…${addr.slice(-6)}` : addr;
}

export interface AttestationTimelineProps {
  /** DID (or address) whose attestation events are fetched from the indexer. */
  did?: string;
  /** Pre-loaded events; when provided no fetch is made. */
  events?: AttestationEvent[];
  pageSize?: number;
}

/**
 * Vertical timeline of attestation lifecycle events (issued, updated, revoked)
 * for an identity profile (#1544). Sorted by ledger sequence, ascending by
 * default with a toggle for descending, paginated at 20 events per page and
 * collapsing to a single column on narrow screens.
 */
export default function AttestationTimeline({
  did,
  events: providedEvents,
  pageSize = ATTESTATION_TIMELINE_PAGE_SIZE,
}: AttestationTimelineProps) {
  const [fetched, setFetched] = useState<AttestationEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [order, setOrder] = useState<TimelineOrder>('asc');
  const [page, setPage] = useState(0);

  useEffect(() => {
    if (providedEvents || !did) return;
    const ctrl = new AbortController();
    setFetched(null);
    setError(null);
    fetchAttestationEvents(did, ctrl.signal)
      .then(setFetched)
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : 'Failed to load attestation activity');
      });
    return () => ctrl.abort();
  }, [did, providedEvents]);

  const all = providedEvents ?? fetched;
  const sorted = useMemo(() => (all ? sortAttestationEvents(all, order) : null), [all, order]);
  const pageCount = sorted ? Math.max(1, Math.ceil(sorted.length / pageSize)) : 1;
  const currentPage = Math.min(page, pageCount - 1);
  const visible = sorted ? sorted.slice(currentPage * pageSize, (currentPage + 1) * pageSize) : [];

  return (
    <section className="card attestation-timeline" aria-labelledby="attestation-timeline-title" style={{ marginTop: '1rem' }}>
      <style>{`
        .attestation-timeline__header { display: flex; flex-wrap: wrap; gap: 0.5rem; justify-content: space-between; align-items: center; }
        .attestation-timeline__node { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); gap: 0.25rem 1rem; }
        @media (max-width: 640px) {
          .attestation-timeline__node { grid-template-columns: minmax(0, 1fr); }
        }
      `}</style>
      <div className="attestation-timeline__header">
        <h3 id="attestation-timeline-title" style={{ margin: 0 }}>Attestation timeline</h3>
        {sorted && sorted.length > 0 && (
          <button
            type="button"
            className="btn-secondary"
            onClick={() => { setOrder((o) => (o === 'asc' ? 'desc' : 'asc')); setPage(0); }}
            aria-label={`Sort ${order === 'asc' ? 'newest' : 'oldest'} first`}
          >
            {order === 'asc' ? 'Oldest first ↑' : 'Newest first ↓'}
          </button>
        )}
      </div>

      {error && <p role="alert" style={{ color: 'var(--error, #dc2626)' }}>{error}</p>}
      {!error && sorted === null && <p aria-busy="true">Loading attestation activity…</p>}

      {sorted && sorted.length === 0 && (
        <div role="status" style={{ textAlign: 'center', padding: '1.5rem 0', color: 'var(--text-muted)' }}>
          <svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true" style={{ opacity: 0.6 }}>
            <line x1="32" y1="6" x2="32" y2="58" stroke="currentColor" strokeWidth="2" strokeDasharray="4 4" />
            <circle cx="32" cy="18" r="6" fill="none" stroke="currentColor" strokeWidth="2" />
            <circle cx="32" cy="46" r="6" fill="none" stroke="currentColor" strokeWidth="2" />
          </svg>
          <p style={{ margin: '0.5rem 0 0' }}>No attestation activity yet</p>
        </div>
      )}

      {visible.length > 0 && (
        <ol
          aria-label="Attestation events"
          style={{ listStyle: 'none', padding: 0, margin: '0.75rem 0 0', borderLeft: '2px solid var(--card-border, #e2e8f0)' }}
        >
          {visible.map((ev) => {
            const s = STATUS_STYLE[ev.status];
            const revoked = ev.status === 'revoked';
            return (
              <li
                key={ev.id}
                data-status={ev.status}
                style={{ position: 'relative', padding: '0 0 0.9rem 1rem' }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    position: 'absolute', left: '-6px', top: '0.35rem', width: 10, height: 10,
                    borderRadius: '50%', background: s.color,
                  }}
                />
                <div className="attestation-timeline__node">
                  <div style={{ minWidth: 0 }}>
                    <strong style={{ textDecoration: revoked ? 'line-through' : undefined, color: revoked ? s.color : undefined }}>
                      {ev.claimType}
                    </strong>{' '}
                    <span
                      className="status-badge"
                      style={{
                        display: 'inline-block', padding: '0 0.45rem', borderRadius: 999, fontSize: '0.75rem',
                        fontWeight: 600, color: s.color, background: s.bg, border: `1px solid ${s.color}`,
                      }}
                    >
                      {s.label}
                    </span>
                    <div
                      title={ev.issuer}
                      style={{ fontSize: '0.8rem', fontFamily: 'monospace', color: 'var(--text-muted)', wordBreak: 'break-all' }}
                    >
                      Issuer: {shorten(ev.issuer)}
                    </div>
                  </div>
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                    <time dateTime={new Date(ev.timestamp * 1000).toISOString()}>{formatTimestamp(ev.timestamp)}</time>
                    <div>Ledger #{ev.ledger.toLocaleString()}</div>
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {sorted && sorted.length > pageSize && (
        <nav aria-label="Attestation timeline pages" style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', justifyContent: 'center' }}>
          <button type="button" className="btn-secondary" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
            Previous
          </button>
          <span style={{ fontSize: '0.85rem' }}>Page {currentPage + 1} of {pageCount}</span>
          <button type="button" className="btn-secondary" disabled={currentPage >= pageCount - 1} onClick={() => setPage(currentPage + 1)}>
            Next
          </button>
        </nav>
      )}
    </section>
  );
}
