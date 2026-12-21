import React, { useEffect, useState } from 'react';
import { balanceBreakdown, fetchXlmBalance, type AccountBalance } from '../utils/xlmBalance';
import type { NetworkName } from '../network';

/** Refresh interval. The issue asks for updates within 30 seconds of a transaction. */
export const BALANCE_REFRESH_MS = 30_000;

interface Props {
  account: string | null | undefined;
  network: NetworkName;
  label: string;
}

/** XLM balance for the header. Shows nothing when disconnected, a spinner while loading, '--' on error. */
export const WalletBalance: React.FC<Props> = ({ account, network, label }) => {
  const [state, setState] = useState<{ status: 'loading' } | { status: 'ok'; data: AccountBalance } | { status: 'error' }>({ status: 'loading' });
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!account) return;
    let cancelled = false;
    const load = () => {
      fetchXlmBalance(account, network)
        .then((data) => !cancelled && setState({ status: 'ok', data }))
        .catch(() => !cancelled && setState({ status: 'error' }));
    };
    setState({ status: 'loading' });
    load();
    const timer = setInterval(load, BALANCE_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [account, network]);

  if (!account) return null;

  const text =
    state.status === 'ok' ? `${state.data.balance.toFixed(2)} XLM` : state.status === 'error' ? '--' : '';
  const breakdown = state.status === 'ok' ? balanceBreakdown(state.data.balance, state.data.subentryCount) : null;

  return (
    <span className="wallet-balance" data-network={network} style={{ position: 'relative', display: 'inline-flex', gap: '0.4rem', alignItems: 'center' }}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="btn-ghost" style={{ fontSize: '0.8rem' }}>
        {state.status === 'loading' ? <span className="skeleton" style={{ display: 'inline-block', width: '4rem', height: '0.8rem' }} aria-label="Loading balance" /> : text}
      </button>
      <span className="badge">{label}</span>
      {open && breakdown && (
        <span role="tooltip" style={{ position: 'absolute', top: '100%', right: 0, background: 'var(--card-bg)', padding: '0.5rem', borderRadius: '0.4rem', fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
          Total: {breakdown.total.toFixed(2)} XLM<br />
          Reserve: {breakdown.reserve.toFixed(2)} XLM<br />
          Available: {breakdown.available.toFixed(2)} XLM
        </span>
      )}
    </span>
  );
};

export default WalletBalance;
