/**
 * Issue #1560: GDPR personal-data deletion.
 *
 * DELETE /identity/:did/personal-data removes the off-chain PII (email, name,
 * avatar URL) held for a DID. On-chain DID records and attestations are never
 * touched: this module only issues SQL against the off-chain tables below and
 * makes no Soroban call.
 */
import crypto from 'node:crypto';
import { requireAuth, sendJson } from './http-utils.js';
import { validateDid } from './validation.js';
import { handleGdprIpfsDeletion } from './storage.js';
import { logger as defaultLogger } from './logger.js';

export const PII_TABLES = ['profiles', 'linked_accounts', 'notification_prefs'];
const ROUTE = /^(?:\/v\d+)?\/identity\/([^/]+)\/personal-data$/;

/** SHA-256 of the DID; the audit trail never stores the plaintext DID. */
export function hashDid(did) {
  return crypto.createHash('sha256').update(String(did)).digest('hex');
}

function accountFromDid(did) {
  return String(did).replace(/^did:stellar:/, '');
}

/**
 * Delete every PII row for `did` and write the audit entry in one
 * transaction. Returns the avatar CID (if any) so the caller can unpin it
 * after commit.
 */
export async function deletePersonalDataRows(db, { did, actor, now = new Date() }) {
  const client = typeof db.connect === 'function' ? await db.connect() : db;
  const release = () => (client !== db && typeof client.release === 'function' ? client.release() : undefined);
  try {
    await client.query('BEGIN');
    const avatar = await client.query(
      'SELECT avatar_cid FROM profiles WHERE did = $1 FOR UPDATE',
      [did],
    );
    const avatarCid = avatar.rows?.[0]?.avatar_cid ?? null;
    const deleted = {};
    for (const table of PII_TABLES) {
      const result = await client.query(`DELETE FROM ${table} WHERE did = $1`, [did]);
      deleted[table] = result.rowCount ?? 0;
    }
    await client.query(
      'INSERT INTO gdpr_deletion_audit (did_hash, actor, deleted_at, tables) VALUES ($1, $2, $3, $4)',
      [hashDid(did), actor, now.toISOString(), JSON.stringify(deleted)],
    );
    await client.query('COMMIT');
    return { avatarCid, deleted };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    release();
  }
}

/** Default unpin: Pinata-compatible DELETE /pinning/unpin/:cid. */
export function createUnpin({ endpoint = process.env.IPFS_UNPIN_URL, token = process.env.IPFS_PIN_TOKEN, fetchImpl = globalThis.fetch } = {}) {
  return async (cid) => {
    if (!endpoint) throw new Error('IPFS_UNPIN_URL is not configured');
    const response = await fetchImpl(`${endpoint.replace(/\/$/, '')}/${encodeURIComponent(cid)}`, {
      method: 'DELETE',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error(`IPFS unpin failed with status ${response.status}`);
  };
}

/**
 * Route handler. Returns true when the request was handled.
 */
export async function handleGdprDeletion(req, res, { pathname, config, db, logger = defaultLogger, unpin = createUnpin() }) {
  if (req.method !== 'DELETE') return false;
  const match = ROUTE.exec(String(pathname ?? ''));
  if (!match) return false;

  let did;
  try { did = decodeURIComponent(match[1]); } catch {
    sendJson(res, 400, { code: 'INVALID_DID', message: 'DID path parameter is malformed.' });
    return true;
  }
  const valid = validateDid(did);
  if (!valid.ok) { sendJson(res, 400, valid.error); return true; }
  did = valid.did;

  if (!(await requireAuth(req, res, config))) return true;
  // Only the DID owner (JWT subject = DID account) may erase its data.
  const actor = req.userId ?? null;
  if (!actor || actor !== accountFromDid(did)) {
    sendJson(res, 403, { code: 'NOT_DID_OWNER', message: 'Only the DID owner can delete its personal data.' });
    return true;
  }
  if (!db) {
    sendJson(res, 503, { code: 'DATABASE_UNAVAILABLE', message: 'Personal data store is not configured.' });
    return true;
  }

  let avatarCid;
  try {
    ({ avatarCid } = await deletePersonalDataRows(db, { did, actor }));
  } catch (error) {
    logger.error?.({ error: error.message, didHash: hashDid(did) }, 'GDPR deletion failed');
    sendJson(res, 500, { code: 'GDPR_DELETION_FAILED', message: 'Personal data could not be deleted.' });
    return true;
  }
  logger.info?.({ didHash: hashDid(did), actor, event: 'gdpr.personal_data_deleted' }, 'GDPR personal data deleted');

  // Unpin is scheduled after commit; failure is logged and never blocks 204.
  if (avatarCid) {
    handleGdprIpfsDeletion(config, avatarCid, hashDid(did), unpin).catch((error) => {
      logger.warn?.({ error: error.message, cid: avatarCid, didHash: hashDid(did) }, 'GDPR avatar unpin failed');
    });
  }

  res.statusCode = 204;
  res.end();
  return true;
}
