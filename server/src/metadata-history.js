import { StrKey } from '@stellar/stellar-sdk';

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

/** Clamp a `limit` query value to 1..200; anything unparseable means 50. */
export function parseHistoryLimit(raw) {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) ? Math.min(MAX_LIMIT, Math.max(1, parsed)) : DEFAULT_LIMIT;
}

/**
 * Metadata CID changes of one DID, newest first, read from the indexed
 * `(IDENTITY, meta_upd)` contract events (#1566).
 *
 * The event value is
 * `[eventVersion, owner, did, oldCid, newCid, recordVersion, timestamp]`.
 *
 * @param {{query: Function}} db
 * @param {{did: string, contractId?: string, limit?: number}} options
 */
export async function readMetadataHistory(db, { did, contractId = null, limit = DEFAULT_LIMIT }) {
  const { rows } = await db.query(
    `SELECT event_id, ledger, tx_hash, value
       FROM contract_events
      WHERE topic = '["IDENTITY", "meta_upd"]'::jsonb
        AND value->>2 = $1
        AND ($2::text IS NULL OR contract_id = $2)
      ORDER BY ledger DESC, event_id DESC
      LIMIT $3`,
    [did, contractId, limit],
  );
  return rows.map(({ event_id: eventId, ledger, tx_hash: txHash, value }) => {
    const [, owner, , previousCid, cid, version, timestamp] = value;
    return {
      eventId,
      ledger: Number(ledger),
      txHash,
      owner,
      previousCid: previousCid ?? null,
      cid,
      version: Number(version),
      timestamp: Number(timestamp),
    };
  });
}

const invalidDid = (message) => ({ status: 400, body: { error: 'invalid_did', code: 'INVALID_DID', message } });

/**
 * GET /identity/:did/metadata-history
 *
 * @returns {Promise<{status: number, body: object} | null>} null for any other route
 */
export async function metadataHistoryResponse({ method, url, pathname, config, db }) {
  const match = pathname.match(/^\/identity\/([^/]+)\/metadata-history$/);
  if (method !== 'GET' || !match) return null;

  let address;
  try {
    address = decodeURIComponent(match[1]).replace(/^did:stellar:/, '');
  } catch {
    return invalidDid('Malformed URL-encoded DID parameter.');
  }
  if (!StrKey.isValidEd25519PublicKey(address)) {
    return invalidDid('Expected did:stellar:<STELLAR_ACCOUNT> or a Stellar account address.');
  }
  if (!db) {
    return {
      status: 503,
      body: {
        error: 'event_index_unavailable',
        code: 'EVENT_INDEX_UNAVAILABLE',
        message: 'Metadata history requires the event index database.',
      },
    };
  }

  const did = `did:stellar:${address}`;
  const events = await readMetadataHistory(db, {
    did,
    contractId: config.contracts?.identity || null,
    limit: parseHistoryLimit(url.searchParams.get('limit')),
  });
  return { status: 200, body: { did, count: events.length, events } };
}
