import type { FrontendNetworkConfig } from "../network";
import { useWalletState } from "./useWalletState";
import { useWalletConnection } from "./useWalletConnection";
import { useWalletSigning } from "./useWalletSigning";
import { useFreighterAccountSync } from "./useFreighterAccountSync";
import { useEffect, useRef } from "react";
import { trackEvent } from "../services/analytics";

// ── Freighter global types ────────────────────────────────────────────────────

declare global {
  interface Window {
    freighter?: {
      isConnected: () => Promise<boolean>;
      getPublicKey: () => Promise<string>;
      signTransaction: (
        xdr: string,
        opts?: { networkPassphrase?: string },
      ) => Promise<string>;
      getNetwork: () => Promise<{
        network: string;
        networkPassphrase: string;
      }>;
    };
  }
}

// ── Public types ──────────────────────────────────────────────────────────────

export type WalletType = "freighter" | "walletconnect" | "albedo" | "xbull";

export type { WalletState } from "./useWalletState";

// ── Composed hook ─────────────────────────────────────────────────────────────

/**
 * Composes the focused wallet hooks into a single public API.
 *
 * - {@link useWalletState}            — raw state atom
 * - {@link useWalletConnection}       — connect / disconnect / auto-reconnect / retry
 * - {@link useFreighterAccountSync}   — mid-session account-switch detection
 * - {@link useWalletSigning}          — XDR signing
 */
export function useWallet(networkConfig: FrontendNetworkConfig) {
  const { state, setState } = useWalletState();

  const {
    connect,
    disconnect: _disconnect,
    wcClientRef,
    wcTopicRef,
    retry,
    isConnecting,
    error,
    retryCount,
  } = useWalletConnection({ networkConfig, setState });

  useFreighterAccountSync({ state, setState });

  const { signTransaction } = useWalletSigning({
    networkConfig,
    state,
    setState,
    wcClientRef,
    wcTopicRef,
  });

  // Analytics: record a successful connect (wallet type only — never the address).
  const wasConnected = useRef(state.connected);
  useEffect(() => {
    if (state.connected && !wasConnected.current) {
      trackEvent("Wallet Connect", { wallet: state.walletType ?? "unknown" });
    }
    wasConnected.current = state.connected;
  }, [state.connected, state.walletType]);

  const disconnect = () => _disconnect(state.walletType);

  return {
    ...state,
    connect,
    disconnect,
    signTransaction,
    retry,
    isConnecting,
    connectionError: error,
    retryCount,
  };
}
