import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { metadataHistoryResponse, parseHistoryLimit } from '../src/metadata-history.js';

const OWNER = Keypair.random().publicKey();
const DID = `did:stellar:${OWNER}`;
const CONTRACT = 'CIDENTITY';

/**
 * A `contract_events` row for the event the contract publishes. The value goes
 * through the same steps as indexer-replay: ScVal -> native -> JSON, with
 * bigints as strings.
 */
function indexedRow(id, ledger, oldCid, newCid, version) {
  const value = xdr.ScVal.scvVec([
    nativeToScVal(1, { type: 'u32' }),
    nativeToScVal(OWNER, { type: 'address' }),
    nativeToScVal(DID),
    oldCid === null ? xdr.ScVal.scvVoid() : nativeToScVal(oldCid),
    nativeToScVal(newCid),
    nativeToScVal(version, { type: 'u32' }),
    nativeToScVal(1700000000n + BigInt(version), { type: 'u64' }),
  ]);
  const json = JSON.stringify(scValToNative(value), (_key, v) => (typeof v === 'bigint' ? v.toString() : v));
  return { event_id: id, ledger: String(ledger), tx_hash: `tx-${id}`, value: JSON.parse(json) };
}

function get(db, did, query = '', method = 'GET') {
  const url = new URL(`http://localhost/identity/${did}/metadata-history${query}`);
  return metadataHistoryResponse({
    method, url, pathname: url.pathname, config: { contracts: { identity: CONTRACT } }, db,
  });
}

test('replaced CIDs of a DID are returned from the indexed contract events', async () => {
  const calls = [];
  const db = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [indexedRow('e2', 11, 'cid-a', 'cid-b', 3), indexedRow('e1', 10, null, 'cid-a', 2)] };
    },
  };

  for (const id of [encodeURIComponent(DID), OWNER]) {
    const res = await get(db, id, '?limit=5');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      did: DID,
      count: 2,
      events: [
        { eventId: 'e2', ledger: 11, txHash: 'tx-e2', owner: OWNER, previousCid: 'cid-a', cid: 'cid-b', version: 3, timestamp: 1700000003 },
        { eventId: 'e1', ledger: 10, txHash: 'tx-e1', owner: OWNER, previousCid: null, cid: 'cid-a', version: 2, timestamp: 1700000002 },
      ],
    });
  }
  assert.match(calls[0].sql, /ORDER BY ledger DESC/);
  assert.deepEqual(calls.map((c) => c.params), [[DID, CONTRACT, 5], [DID, CONTRACT, 5]]);
});

test('invalid DIDs are rejected and a missing index is reported', async () => {
  assert.equal((await get(null, 'not-a-did')).status, 400);
  assert.equal((await get(null, OWNER)).status, 503);
  assert.equal((await get(null, '%E0%A4%A')).status, 400);
  assert.equal(await get(null, OWNER, '', 'POST'), null);
});

test('limit is clamped', () => {
  assert.deepEqual([null, 'x', '0', '-3', '7', '9999'].map(parseHistoryLimit), [50, 50, 1, 1, 7, 200]);
});
