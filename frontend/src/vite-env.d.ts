/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_IPFS_GATEWAY?: string;
  readonly VITE_ADMIN_ADDRESSES?: string;
  readonly VITE_NETWORK?: string;
  /** Plausible site domain; analytics are disabled when unset. */
  readonly VITE_PLAUSIBLE_DOMAIN?: string;
  /** Override Plausible script URL (self-hosted / proxied). */
  readonly VITE_PLAUSIBLE_SRC?: string;
  readonly VITE_TESTNET_RPC_URL?: string;
  readonly VITE_TESTNET_IDENTITY_REGISTRY_ID?: string;
  readonly VITE_TESTNET_CREDENTIAL_MANAGER_ID?: string;
  readonly VITE_TESTNET_REPUTATION_ID?: string;
  readonly VITE_MAINNET_RPC_URL?: string;
  readonly VITE_MAINNET_IDENTITY_REGISTRY_ID?: string;
  readonly VITE_MAINNET_CREDENTIAL_MANAGER_ID?: string;
  readonly VITE_MAINNET_REPUTATION_ID?: string;
  readonly VITE_WALLETCONNECT_PROJECT_ID?: string;
  readonly VITE_EVENTS_URL?: string;
}
