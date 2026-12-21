import type { Credential } from "../../../sdk/src/types";
import { useLatestLedger } from "../hooks/useLatestLedger";
import {
  DEFAULT_LEDGER_CLOSE_SECONDS,
  LEDGER_WARNING_THRESHOLD,
  formatLedgerDuration,
  ledgersRemaining,
} from "../utils/ledgerCountdown";

interface Props {
  credential: Credential;
  closeSeconds?: number;
}

/**
 * Live counter of ledgers left before an attestation expires (FE-51).
 * Renders nothing for credentials that never expire or are revoked.
 */
export default function LedgerCountdown({
  credential,
  closeSeconds = DEFAULT_LEDGER_CLOSE_SECONDS,
}: Props) {
  const { ledger, error } = useLatestLedger(closeSeconds);
  const hasExpiry =
    credential.expiresAt > 0 ||
    Number((credential as Credential & { expiryLedger?: number }).expiryLedger) > 0;

  if (credential.revoked || !hasExpiry) return null;

  if (ledger === null) {
    return (
      <span className="ledger-countdown ledger-countdown--pending" data-testid="ledger-countdown">
        {error ? "Ledger unavailable" : "Syncing ledger…"}
      </span>
    );
  }

  const remaining = ledgersRemaining(credential, ledger, Date.now() / 1000, closeSeconds) ?? 0;
  const expired = remaining === 0;
  const urgent = !expired && remaining <= LEDGER_WARNING_THRESHOLD;
  const modifier = expired ? "expired" : urgent ? "urgent" : "ok";
  const label = expired
    ? "Expired"
    : `${remaining.toLocaleString()} ledger${remaining === 1 ? "" : "s"} left`;

  return (
    <span
      className={`ledger-countdown ledger-countdown--${modifier}`}
      data-testid="ledger-countdown"
      role="timer"
      aria-label={
        expired
          ? "Attestation expired"
          : `${label}, ${formatLedgerDuration(remaining, closeSeconds)}`
      }
      title={`Current ledger #${ledger.toLocaleString()}`}
    >
      {label}
      {!expired && (
        <small className="ledger-countdown__eta">
          {" "}
          ({formatLedgerDuration(remaining, closeSeconds)})
        </small>
      )}
    </span>
  );
}
