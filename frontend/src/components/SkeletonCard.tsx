import { useEffect, useState, type CSSProperties } from 'react';

export type SkeletonVariant = 'credential' | 'identity' | 'reputation';

/**
 * Fades the skeleton in on mount and out when it unmounts (i.e. when real
 * content replaces it). Only `opacity` is animated so no layout work is
 * triggered; the element stays in the tree until the fade-out completes.
 */
function useSkeletonFadeIn(): { className: string; style: CSSProperties } {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const frame = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  return {
    className: `skeleton-fade${visible ? ' skeleton-fade--in' : ''}`,
    style: { opacity: visible ? 1 : 0 },
  };
}

interface Props {
  rows?: number;
  /** Row count for the identity (DID card) skeleton. Defaults to 5. */
  lines?: number;
  variant?: SkeletonVariant;
  height?: number | string;
  width?: number | string;
  'aria-label'?: string;
  style?: CSSProperties;
}

interface SkeletonProps {
  style?: CSSProperties;
  ariaLabel?: string;
}

function CredentialSkeleton({ style, ariaLabel }: SkeletonProps) {
  const fade = useSkeletonFadeIn();
  return (
    <div className={`card skeleton-card ${fade.className}`} aria-busy="true" aria-label={ariaLabel ?? "Loading…"} style={{ ...style, ...fade.style }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.75rem' }}>
        <div className="skeleton" style={{ width: '2rem', height: '2rem', borderRadius: '0.25rem', flexShrink: 0 }} />
        <div className="skeleton skeleton-title" style={{ flex: 1 }} />
        <div className="skeleton" style={{ width: '4rem', height: '1.2rem', borderRadius: '999px' }} />
        <div className="skeleton" style={{ width: '3.5rem', height: '1.2rem', borderRadius: '999px' }} />
      </div>
      <div className="skeleton skeleton-row" style={{ width: '100%' }} />
      <div className="skeleton skeleton-row" style={{ width: '75%' }} />
    </div>
  );
}

/**
 * Row widths for the identity skeleton. Rows alternate between full and reduced
 * widths so the placeholder looks like text, and the last row is the shortest.
 */
export function identityLineWidths(lines: number): string[] {
  const count = Math.max(1, Math.floor(lines));
  const pattern = ['100%', '100%', '85%', '90%'];
  return Array.from({ length: count }, (_, i) => (i === count - 1 ? '60%' : pattern[i % pattern.length]));
}

function IdentitySkeleton({ style, ariaLabel, lines }: SkeletonProps & { lines: number }) {
  const fade = useSkeletonFadeIn();
  return (
    <div className={`card skeleton-card ${fade.className}`} aria-busy="true" aria-label={ariaLabel ?? "Loading…"} style={{ ...style, ...fade.style }}>
      <div className="skeleton skeleton-title" style={{ width: '60%', marginBottom: '0.75rem' }} />
      {identityLineWidths(lines).map((width, i) => (
        <div key={i} className="skeleton skeleton-row" style={{ width }} />
      ))}
    </div>
  );
}

function ReputationSkeleton({ style, ariaLabel }: SkeletonProps) {
  const fade = useSkeletonFadeIn();
  return (
    <div className={`card skeleton-card ${fade.className}`} aria-busy="true" aria-label={ariaLabel ?? "Loading…"} style={{ ...style, ...fade.style }}>
      <div className="skeleton skeleton-title" style={{ width: '40%', marginBottom: '0.75rem' }} />
      <div style={{ display: 'flex', gap: '1rem', marginBottom: '0.5rem' }}>
        <div className="skeleton" style={{ width: '3rem', height: '3rem', borderRadius: '50%' }} />
        <div style={{ flex: 1 }}>
          <div className="skeleton skeleton-row" style={{ width: '100%' }} />
          <div className="skeleton skeleton-row" style={{ width: '60%' }} />
        </div>
      </div>
      <div className="skeleton skeleton-row" style={{ width: '100%', height: '4rem' }} />
    </div>
  );
}

export default function SkeletonCard({
  rows = 3,
  lines = 5,
  variant,
  height,
  width,
  'aria-label': ariaLabel,
  style,
}: Props) {
  const containerStyle: CSSProperties = {
    ...style,
    ...(height !== undefined ? { height } : {}),
    ...(width !== undefined ? { width } : {}),
  };

  if (variant === 'credential') return <CredentialSkeleton style={containerStyle} ariaLabel={ariaLabel} />;
  if (variant === 'identity') return <IdentitySkeleton style={containerStyle} ariaLabel={ariaLabel} lines={lines} />;
  if (variant === 'reputation') return <ReputationSkeleton style={containerStyle} ariaLabel={ariaLabel} />;

  return <DefaultSkeleton rows={rows} style={containerStyle} ariaLabel={ariaLabel} />;
}

function DefaultSkeleton({ rows, style, ariaLabel }: SkeletonProps & { rows: number }) {
  const fade = useSkeletonFadeIn();
  return (
    <div className={`card skeleton-card ${fade.className}`} aria-busy="true" aria-label={ariaLabel ?? "Loading…"} style={{ ...style, ...fade.style }}>
      <div className="skeleton skeleton-title" />
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="skeleton skeleton-row" style={{ width: i === rows - 1 ? "60%" : "100%" }} />
      ))}
    </div>
  );
}
