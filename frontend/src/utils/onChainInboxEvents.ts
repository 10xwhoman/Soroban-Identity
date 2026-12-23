import type { StreamedContractEvent } from '../hooks/useContractEvents';
import type { OnChainEvent } from './notificationInbox';

/**
 * Maps a streamed contract event to an inbox item (#1458). Topics follow
 * docs/contract-events.md. Returns null for events the inbox does not show.
 *
 * - CRED,issued and ATTEST,ATISSUE   -> CredentialIssued
 * - CRED,revoked and ATTEST,ATREVOKE -> CredentialRevoked
 * - IDENTITY,updated                 -> DidUpdated
 */
export function toOnChainInboxEvent(event: StreamedContractEvent): OnChainEvent | null {
  const [namespace, action] = event.topic ?? [];
  const timestamp = Date.parse(event.timestamp);
  if (Number.isNaN(timestamp)) {
    return null;
  }

  let type: string;
  let summary: string;
  if ((namespace === 'CRED' && action === 'issued') || (namespace === 'ATTEST' && action === 'ATISSUE')) {
    type = 'CredentialIssued';
    summary = 'An attestation was issued.';
  } else if ((namespace === 'CRED' && action === 'revoked') || (namespace === 'ATTEST' && action === 'ATREVOKE')) {
    type = 'CredentialRevoked';
    summary = 'An attestation was revoked.';
  } else if (namespace === 'IDENTITY' && action === 'updated') {
    type = 'DidUpdated';
    summary = 'A DID document was updated.';
  } else {
    return null;
  }

  return { id: event.id, type, ledger: event.ledger, timestamp, summary };
}

/** Maps a list of streamed events, dropping the ones the inbox does not show. */
export function toOnChainInboxEvents(events: StreamedContractEvent[]): OnChainEvent[] {
  const out: OnChainEvent[] = [];
  for (const event of events) {
    const mapped = toOnChainInboxEvent(event);
    if (mapped) out.push(mapped);
  }
  return out;
}
