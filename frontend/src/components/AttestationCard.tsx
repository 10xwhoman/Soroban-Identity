import type { Credential } from "../../../sdk/src/types";
import { formatAddress } from "../utils/formatAddress";
import { formatTimestamp } from "../utils/formatDate";
import LedgerCountdown from "./LedgerCountdown";

export type AttestationStatus = "verified" | "expired" | "revoked";

/**
 * Resolve the expiry timestamp (Unix seconds) for a credential.
 *
 * The server derives `expiresAt` from Horizon's current ledger close time and
 * sequence (average close time over the last 100 ledgers), so we trust that
 * value directly instead of re-estimating from a hardcoded ledger duration.
 * A value of 0 means the credential never expires.
 */
export function getExpiryTimestamp(cred: Credential): number {
  return cred.expiresAt;
}

export function getAttestationStatus(cred: Credential, nowSec = Date.now() / 1000): AttestationStatus {
  if (cred.revoked) return "revoked";
  const expiry = getExpiryTimestamp(cred);
  if (expiry !== 0 && expiry < nowSec) return "expired";
  return "verified";
}

const STATUS_BADGE: Record<AttestationStatus, string> = {
  verified: "badge-green",
  expired: "badge-gray",
  revoked: "badge-red",
};

interface Props {
  credential: Credential;
  onRevoke?: (credential: Credential) => void;
}

export default function AttestationCard({ credential, onRevoke }: Props) {
  const status = getAttestationStatus(credential);
  const expiry = getExpiryTimestamp(credential);
  return (
    <div className="card attestation-card" data-testid="attestation-card">
      <div className="attestation-header">
        <span className="badge badge-purple">{credential.credentialType}</span>
        <span className={`badge ${STATUS_BADGE[status]}`}>{status}</span>
      </div>
      <dl className="attestation-details">
        <dt>Issuer</dt>
        <dd title={credential.issuer}>{formatAddress(credential.issuer)}</dd>
        <dt>Claim type</dt>
        <dd>{credential.credentialType}</dd>
        <dt>Expiry</dt>
        <dd>{expiry === 0 ? "Never" : formatTimestamp(expiry)}</dd>
        {expiry !== 0 && status === "verified" && (
          <>
            <dt>Ledgers left</dt>
            <dd>
              <LedgerCountdown credential={credential} />
            </dd>
          </>
        )}
      </dl>
      {onRevoke && status === "verified" && (
        <button className="btn-danger" onClick={() => onRevoke(credential)}>
          Request revocation
        </button>
      )}
    </div>
  );
}
