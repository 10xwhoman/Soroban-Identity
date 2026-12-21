import { useEffect, useState } from "react";
import { SorobanRpc } from "@stellar/stellar-sdk";
import { getNetworkConfig } from "../network";
import {
  DEFAULT_LEDGER_CLOSE_SECONDS,
  estimateCurrentLedger,
  type LedgerSnapshot,
} from "../utils/ledgerCountdown";

/** How often the RPC server is asked for the latest ledger. */
export const LEDGER_POLL_INTERVAL_MS = 15_000;
/** How often the displayed estimate is advanced between polls. */
export const LEDGER_TICK_INTERVAL_MS = 1_000;

export type LatestLedgerFetcher = () => Promise<number>;

const defaultFetcher: LatestLedgerFetcher = async () => {
  const { rpcUrl } = getNetworkConfig();
  const url = Array.isArray(rpcUrl) ? rpcUrl[0] : rpcUrl;
  const { sequence } = await new SorobanRpc.Server(url).getLatestLedger();
  return sequence;
};

/**
 * One poller shared by every subscriber, so a page full of attestation cards
 * makes a single RPC request per interval instead of one per card.
 */
const store = {
  snapshot: null as LedgerSnapshot | null,
  error: null as Error | null,
  listeners: new Set<() => void>(),
  timer: null as ReturnType<typeof setInterval> | null,
  fetcher: defaultFetcher,
};

function emit() {
  store.listeners.forEach((l) => l());
}

async function poll() {
  try {
    const sequence = await store.fetcher();
    // Never move backwards if a slower, older response lands late.
    if (!store.snapshot || sequence >= store.snapshot.sequence) {
      store.snapshot = { sequence, observedAt: Date.now() };
    }
    store.error = null;
  } catch (err) {
    store.error = err instanceof Error ? err : new Error(String(err));
  }
  emit();
}

function subscribe(listener: () => void): () => void {
  store.listeners.add(listener);
  if (store.listeners.size === 1) {
    void poll();
    store.timer = setInterval(poll, LEDGER_POLL_INTERVAL_MS);
  }
  return () => {
    store.listeners.delete(listener);
    if (store.listeners.size === 0 && store.timer) {
      clearInterval(store.timer);
      store.timer = null;
    }
  };
}

/** Test hook: swap the RPC call and clear shared state. */
export function __setLatestLedgerFetcher(fetcher: LatestLedgerFetcher | null): void {
  store.fetcher = fetcher ?? defaultFetcher;
  store.snapshot = null;
  store.error = null;
}

export interface LatestLedgerState {
  /** Estimated current ledger, advanced locally between polls; null until first poll. */
  ledger: number | null;
  error: Error | null;
}

/**
 * Live estimate of the network's current ledger sequence. Polls the Soroban RPC
 * `getLatestLedger` endpoint and extrapolates once a second in between.
 */
export function useLatestLedger(
  closeSeconds: number = DEFAULT_LEDGER_CLOSE_SECONDS
): LatestLedgerState {
  const read = (): LatestLedgerState => ({
    ledger: store.snapshot ? estimateCurrentLedger(store.snapshot, Date.now(), closeSeconds) : null,
    error: store.error,
  });
  const [state, setState] = useState<LatestLedgerState>(read);

  useEffect(() => {
    const update = () =>
      setState((prev) => {
        const next = read();
        return prev.ledger === next.ledger && prev.error === next.error ? prev : next;
      });
    const unsubscribe = subscribe(update);
    const tick = setInterval(update, LEDGER_TICK_INTERVAL_MS);
    update();
    return () => {
      unsubscribe();
      clearInterval(tick);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closeSeconds]);

  return state;
}
