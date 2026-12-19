import { useEffect, useState } from "react";
import { CredentialClient, IdentityClient, ReputationClient } from "../../../sdk/src/index";
import type { Credential, DidDocument, SorobanIdentityConfig } from "../../../sdk/src/types";
import AttestationCard from "./AttestationCard";
import RevocationModal from "./RevocationModal";
import SkeletonCard from "./SkeletonCard";
import { useToast } from "../context/ToastContext";

interface Props {
  address: string | null;
  config: SorobanIdentityConfig;
}

interface OnChainState {
  did: DidDocument | null;
  credentials: Credential[];
  reputation: number | null;
}

export interface WalletBalance {
  total: number;
  reserve: number;
  available: number;
}

const LOW_BALANCE_THRESHOLD_XLM = 2;

/**
 * Computes the available XLM balance from the total balance and the reserve
 * required by the account's subentries. The available balance is clamped to a
 * minimum of 0 so it never displays as negative when the reserve exceeds the
 * total balance (e.g. during low-balance edge cases).
 */
export function computeAvailableBalance(total: number, reserve: number): WalletBalance {
  const safeTotal = Number.isFinite(total) ? total : 0;
  const safeReserve = Number.isFinite(reserve) ? reserve : 0;
  return {
    total: safeTotal,
    reserve: safeReserve,
    available: Math.max(0, safeTotal - safeReserve),
  };
}

export function isLowBalance(available: number): boolean {
  return available < LOW_BALANCE_THRESHOLD_XLM;
}

export default function DashboardOverview({ address, config }: Props) {
  const [state, setState] = useState<OnChainState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<Credential | null>(null);
  const [balance, setBalance] = useState<WalletBalance | null>(null);
  const { showToast } = useToast();

  useEffect(() => {
    if (!address) {
      setState(null);
      return;
    }
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setError(null);
      const identity = new IdentityClient(config);
      const credentials = new CredentialClient(config);
      const reputation = new ReputationClient(config);
      const [did, creds, rep] = await Promise.allSettled([
        identity.resolveDid(address),
        credentials.getCredentialsBySubject(address, address),
        reputation.getReputation(address, address),
      ]);
      if (cancelled) return;
      setState({
        did: did.status === "fulfilled" ? did.value : null,
        credentials: creds.status === "fulfilled" ? creds.value : [],
        reputation:
          rep.status === "fulfilled" ? Number((rep.value as { score?: number }).score ?? 0) : null,
      });
      if ([did, creds, rep].every((r) => r.status === "rejected")) {
        setError("Failed to load on-chain identity state");
        showToast("Failed to load on-chain identity state", "error");
      }
      setLoading(false);
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [address, config, showToast]);

  useEffect(() => {
    if (!address) {
      setBalance(null);
      return;
    }
    let cancelled = false;
    const loadBalance = async () => {
      try {
        const identity = new IdentityClient(config);
        const raw = await identity.getAccountBalance(address);
        if (cancelled) return;
        setBalance(computeAvailableBalance(raw.total, raw.reserve));
      } catch {
        if (!cancelled) setBalance(null);
      }
    };
    loadBalance();
    return () => {
      cancelled = true;
    };
  }, [address, config]);

  const handleRevocation = async (cred: Credential, reason: string) => {
    try {
      // Revocation is executed by the issuer; here we record the subject's request.
      const key = "revocation-requests";
      const existing = JSON.parse(localStorage.getItem(key) ?? "[]");
      existing.push({ credentialId: cred.id, issuer: cred.issuer, reason, requestedAt: Date.now() });
      localStorage.setItem(key, JSON.stringify(existing));
      showToast("Revocation request submitted", "success");
      setRevoking(null);
    } catch {
      showToast("Failed to submit revocation request", "error");
    }
  };

  if (!address) return <div className="card">Connect your wallet to view your on-chain identity.</div>;
  if (loading || !state) return <SkeletonCard />;

  return (
    <div className="dashboard-overview">
      {error && <div role="alert" className="card">{error}</div>}
      {balance && isLowBalance(balance.available) && (
        <div role="alert" className="card wallet-balance-warning">
          Low available balance: {balance.available.toFixed(2)} XLM. Keep at least{" "}
          {LOW_BALANCE_THRESHOLD_XLM} XLM available to cover transaction fees and reserves.
        </div>
      )}
      {balance && (
        <div className="card">
          <h2>Wallet balance</h2>
          <dl
            className="attestation-details"
            title={`Total: ${balance.total.toFixed(2)} XLM · Reserve: ${balance.reserve.toFixed(2)} XLM · Available: ${balance.available.toFixed(2)} XLM`}
          >
            <dt>Total</dt>
            <dd>{balance.total.toFixed(2)} XLM</dd>
            <dt>Reserve</dt>
            <dd>{balance.reserve.toFixed(2)} XLM</dd>
            <dt>Available</dt>
            <dd>{balance.available.toFixed(2)} XLM</dd>
          </dl>
        </div>
      )}
      <div className="card">
        <h2>Identity overview</h2>
        <dl className="attestation-details">
          <dt>DID</dt>
          <dd>{state.did ? state.did.id : "No DID registered"}</dd>
          <dt>Status</dt>
          <dd>{state.did ? (state.did.active ? "Active" : "Deactivated") : "—"}</dd>
          <dt>Credentials</dt>
          <dd>{state.credentials.length}</dd>
          <dt>Reputation</dt>
          <dd>{state.reputation ?? "—"}</dd>
        </dl>
      </div>
      <div className="attestation-grid">
        {state.credentials.map((c) => (
          <AttestationCard key={c.id} credential={c} onRevoke={setRevoking} />
        ))}
      </div>
      {revoking && (
        <RevocationModal
          credential={revoking}
          onConfirm={handleRevocation}
          onCancel={() => setRevoking(null)}
        />
      )}
    </div>
  );
}
