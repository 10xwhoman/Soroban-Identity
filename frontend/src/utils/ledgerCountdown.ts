import type { Credential } from "../../../sdk/src/types";

/** Stellar's target ledger close time, used when no measured average is known. */
export const DEFAULT_LEDGER_CLOSE_SECONDS = 5;

/** At or below this many ledgers (~1 hour) the countdown is shown as urgent. */
export const LEDGER_WARNING_THRESHOLD = 720;

/** Credential fields some API responses add on top of the SDK type. */
type LedgerAwareCredential = Credential & { expiryLedger?: number };

/** A snapshot of the network's latest ledger. */
export interface LedgerSnapshot {
  /** Latest closed ledger sequence reported by the RPC server. */
  sequence: number;
  /** Local wall-clock time (ms) at which `sequence` was observed. */
  observedAt: number;
}

/**
 * Estimate the current ledger sequence from the last observed one, assuming
 * ledgers keep closing at `closeSeconds`. Lets the counter keep moving between
 * RPC polls without ever running ahead of the next real observation by more
 * than one poll interval.
 */
export function estimateCurrentLedger(
  snapshot: LedgerSnapshot,
  now: number = Date.now(),
  closeSeconds: number = DEFAULT_LEDGER_CLOSE_SECONDS
): number {
  const elapsedMs = Math.max(0, now - snapshot.observedAt);
  return snapshot.sequence + Math.floor(elapsedMs / (closeSeconds * 1000));
}

/**
 * Resolve the ledger sequence at which a credential expires.
 *
 * Uses the explicit `expiryLedger` when the API supplies one. Otherwise the
 * contract's timestamp-based `expiresAt` is projected onto the ledger timeline
 * from the current ledger. Returns `null` for credentials that never expire.
 */
export function resolveExpiryLedger(
  credential: Credential,
  currentLedger: number,
  nowSec: number = Date.now() / 1000,
  closeSeconds: number = DEFAULT_LEDGER_CLOSE_SECONDS
): number | null {
  const { expiryLedger } = credential as LedgerAwareCredential;
  if (typeof expiryLedger === "number" && expiryLedger > 0) return expiryLedger;

  if (!credential.expiresAt) return null;
  const secondsLeft = credential.expiresAt - nowSec;
  return currentLedger + Math.ceil(secondsLeft / closeSeconds);
}

/**
 * Ledgers remaining until expiry, never negative. `null` means no expiry.
 */
export function ledgersRemaining(
  credential: Credential,
  currentLedger: number,
  nowSec: number = Date.now() / 1000,
  closeSeconds: number = DEFAULT_LEDGER_CLOSE_SECONDS
): number | null {
  const expiry = resolveExpiryLedger(credential, currentLedger, nowSec, closeSeconds);
  if (expiry === null) return null;
  return Math.max(0, expiry - currentLedger);
}

/** Human approximation of how long `ledgers` take to close, e.g. "≈ 2h 05m". */
export function formatLedgerDuration(
  ledgers: number,
  closeSeconds: number = DEFAULT_LEDGER_CLOSE_SECONDS
): string {
  const total = Math.max(0, Math.round(ledgers * closeSeconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");

  if (days > 0) return `≈ ${days}d ${pad(hours)}h`;
  if (hours > 0) return `≈ ${hours}h ${pad(minutes)}m`;
  if (minutes > 0) return `≈ ${minutes}m ${pad(seconds)}s`;
  return `≈ ${seconds}s`;
}
