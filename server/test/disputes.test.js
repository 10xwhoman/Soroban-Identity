import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test, before } from 'node:test';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { createIdentityRouter } from '../src/routes/identity.js';

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const ATTESTATION_ID = 'ab'.repeat(32);

before(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'disputes-'));
  process.env.DISPUTE_STORE_PATH = path.join(dir, 'disputes.json');
});

function request(pathname, body, method = 'POST') {
  const req = Readable.from([Buffer.from(body === undefined ? '' : JSON.stringify(body))]);
  req.method = method;
  req.url = pathname;
  req.headers = { 'content-type': 'application/json', 'x-api-key': 'route-test-key' };
  req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}

function response() {
  return {
    statusCode: undefined,
    body: undefined,
    writeHead(statusCode) { this.statusCode = statusCode; },
    end(body) { this.body = body; },
    json() { return JSON.parse(this.body); },
  };
}

function router(record = { id: ATTESTATION_ID, issuer: 'issuer', subject: 'subject', status: 'active' }) {
  return createIdentityRouter({
    config: {
      adminApiKey: 'route-test-key',
      maxBodyBytes: 1_000_000,
      sorobanNetworkPassphrase: Networks.TESTNET,
      contracts: { credential: CONTRACT },
      feeBumpSponsorSecret: Keypair.random().secret(),
    },
    soroban: { getAttestationById: async () => record },
    logger: { error() {} },
  });
}

async function call(r, path, body, method = 'POST') {
  const res = response();
  assert.equal(await r(request(path, body, method), res, { pathname: path.split('?')[0] }), true);
  return res;
}

test('dispute enters review queue, duplicates rejected, arbitrator resolves', async () => {
  const r = router();
  const created = await call(r, `/attestation/${ATTESTATION_ID}/dispute`, {
    reporter: 'reporter-1',
    reason: 'claim is inaccurate',
  });
  assert.equal(created.statusCode, 201);
  const { dispute } = created.json();
  assert.equal(dispute.status, 'pending_review');
  assert.equal(dispute.attestationId, ATTESTATION_ID);

  const duplicate = await call(r, `/attestation/${ATTESTATION_ID}/dispute`, {
    reporter: 'reporter-1',
    reason: 'again',
  });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().code, 'DISPUTE_ALREADY_OPEN');

  const queue = await call(r, '/disputes', undefined, 'GET');
  assert.equal(queue.statusCode, 200);
  assert.equal(queue.json().count, 1);
  assert.equal(queue.json().disputes[0].id, dispute.id);

  const resolved = await call(r, `/disputes/${dispute.id}/resolve`, {
    decision: 'upheld',
    arbitrator: 'arbitrator-1',
  });
  assert.equal(resolved.statusCode, 200);
  assert.equal(resolved.json().dispute.status, 'upheld');
  assert.equal(resolved.json().dispute.resolvedBy, 'arbitrator-1');

  const again = await call(r, `/disputes/${dispute.id}/resolve`, { decision: 'rejected' });
  assert.equal(again.statusCode, 409);

  const emptyQueue = await call(r, '/disputes', undefined, 'GET');
  assert.equal(emptyQueue.json().count, 0);
});

test('dispute requires a reason and an existing, non-revoked attestation', async () => {
  const noReason = await call(router(), `/attestation/${ATTESTATION_ID}/dispute`, { reporter: 'r2' });
  assert.equal(noReason.statusCode, 400);

  const missing = await call(router(null), `/attestation/${ATTESTATION_ID}/dispute`, {
    reporter: 'r2',
    reason: 'x',
  });
  assert.equal(missing.statusCode, 404);

  const revoked = await call(
    router({ id: ATTESTATION_ID, issuer: 'i', subject: 's', status: 'revoked', revoked: true }),
    `/attestation/${ATTESTATION_ID}/dispute`,
    { reporter: 'r2', reason: 'x' },
  );
  assert.equal(revoked.statusCode, 409);
});
