import { useEffect, useState } from "react";
import type { WalletType } from "./useWallet";

export const WALLET_SESSION_KEY = "soroban_identity_wallet_session";

export interface PersistedWalletSession {
  publicKey: string;
  walletType: WalletType | null;
}

export function loadWalletSession(): PersistedWalletSession | null {
  try {
    const raw = sessionStorage.getItem(WALLET_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedWalletSession>;
    if (typeof parsed.publicKey !== "string" || parsed.publicKey.length === 0) {
      return null;
    }
    const walletType =
      parsed.walletType === "freighter" ||
      parsed.walletType === "walletconnect" ||
      parsed.walletType === "albedo" ||
      parsed.walletType === "xbull"
        ? parsed.walletType
        : null;
    return { publicKey: parsed.publicKey, walletType };
  } catch {
    return null;
  }
}

export function persistWalletSession(
  publicKey: string | null,
  walletType: WalletType | null,
): void {
  try {
    if (!publicKey) {
      sessionStorage.removeItem(WALLET_SESSION_KEY);
      return;
    }
    const session: PersistedWalletSession = { publicKey, walletType };
    sessionStorage.setItem(WALLET_SESSION_KEY, JSON.stringify(session));
  } catch {
    return;
  }
}

export interface WalletConnectionError {
  code: string;
  message: string;
}

export interface WalletState {
  publicKey: string | null;
  networkPassphrase: string | null;
  connected: boolean;
  connecting: boolean;
  /** True while the automatic reconnect flow (on page load) is in progress. */
  reconnecting: boolean;
  txLoading: boolean;
  walletType: WalletType | null;
  error: string | WalletConnectionError | null;
  retryCount?: number;
}

/** Minimum available balance (in XLM) below which a low-balance warning is shown. */
export const LOW_BALANCE_THRESHOLD_XLM = 2;

/**
 * Raw balance components as reported by the network.
 * `reserve` can exceed `total` in edge cases (e.g. subentries pushing the
 * reserve above the total balance); the raw values are preserved so tooltips
 * can still show the correct individual components.
 */
export interface WalletBalanceComponents {
  total: number;
  reserve: number;
}

export interface DerivedWalletBalance {
  /** Raw total balance in XLM. */
  total: number;
  /** Raw reserve requirement in XLM. */
  reserve: number;
  /** Available balance clamped to a minimum of 0 XLM. */
  available: number;
  /** True when the clamped available balance is below the low-balance threshold. */
  isLowBalance: boolean;
}

/**
 * Derives display-safe balance values from raw total/reserve components.
 * The available balance is never negative, while the raw components are kept
 * intact for tooltips.
 */
export function deriveWalletBalance(
  components: WalletBalanceComponents,
): DerivedWalletBalance {
  const total = Number.isFinite(components.total) ? components.total : 0;
  const reserve = Number.isFinite(components.reserve) ? components.reserve : 0;
  const available = Math.max(0, total - reserve);
  return {
    total,
    reserve,
    available,
    isLowBalance: available < LOW_BALANCE_THRESHOLD_XLM,
  };
}

export const DISCONNECTED_STATE: WalletState = {
  publicKey: null,
  networkPassphrase: null,
  connected: false,
  connecting: false,
  reconnecting: false,
  txLoading: false,
  walletType: null,
  error: null,
  retryCount: 0,
};

/**
 * Manages the raw wallet state atom.
 * Separated so connection and signing hooks can share a single state setter
 * without duplicating the shape definition.
 */
export function useWalletState() {
  const [state, setState] = useState<WalletState>(() => {
    const persisted = loadWalletSession();
    if (!persisted) return DISCONNECTED_STATE;
    return {
      ...DISCONNECTED_STATE,
      publicKey: persisted.publicKey,
      walletType: persisted.walletType,
      connected: true,
    };
  });

  useEffect(() => {
    persistWalletSession(state.publicKey, state.walletType);
  }, [state.publicKey, state.walletType]);

  return { state, setState };
}

/**
 * Convenience hook exposing a clamped available balance and low-balance flag
 * derived from raw total/reserve components. Raw components remain available
 * for tooltips even when reserve exceeds total.
 */
export function useAvailableBalance(components: WalletBalanceComponents) {
  return deriveWalletBalance(components);
}
