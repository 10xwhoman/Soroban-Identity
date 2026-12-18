import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { resolveStorageCostConstants } from '../src/storage-cost.js';

// #1490 BE-57: POST /storage/estimate endpoint.
// ── Endpoint ────────────────────────────────────────────────────────────────

function makeApp() {
  return createApp({
    config: {
      adminApiKey: 'test-admin-key',
      adminActor: 'admin',
      corsAllowedOrigins: ['*'],
      maxBodyBytes: 64 * 1024,
      credentialStorePath: ':memory:',
      auditLogPath: ':memory:',
    },
    soroban: {
      getIssuers: async () => [],
      pingAllContracts: async () => ({ identity: true, credential: true, reputation: true }),
    },
    metrics: { renderPrometheus: () => '# mock metrics' },
  });
}

async function postEstimate(body, apiKey = 'test-admin-key:credentials:read') {
  const server = http.createServer(makeApp());
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['X-API-Key'] = apiKey;
    const response = await fetch(`http://127.0.0.1:${server.address().port}/storage/estimate`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

test('POST /storage/estimate returns an itemised estimate for credentials:read', async () => {
  const { status, body } = await postEstimate({
    operation: 'create',
    entrySizeBytes: 500,
    ttlLedgers: 17_280,
  });
  assert.equal(status, 200);
  assert.equal(body.totalStroops, 73_660);
  assert.equal(body.totalXlm, '0.0073660');
  assert.equal(body.breakdown.rentStroops, 47_344);
  assert.equal(body.assumptions.estimate, true);
});

test('POST /storage/estimate requires auth and the credentials:read scope', async () => {
  const payload = { operation: 'create', entrySizeBytes: 500, ttlLedgers: 17_280 };
  assert.equal((await postEstimate(payload, null)).status, 401);
  assert.equal((await postEstimate(payload, 'test-admin-key:credentials:write')).status, 403);
});

test('POST /storage/estimate rejects invalid input with 400', async () => {
  for (const payload of [
    { operation: 'delete', entrySizeBytes: 500, ttlLedgers: 17_280 },
    { operation: 'create', entrySizeBytes: -1, ttlLedgers: 17_280 },
    { operation: 'create', entrySizeBytes: 500, ttlLedgers: 6_312_001 },
    { operation: 'create', entrySizeBytes: 500 },
  ]) {
    const { status, body } = await postEstimate(payload);
    assert.equal(status, 400, JSON.stringify(payload));
    assert.equal(body.code, 'VALIDATION_FAILED');
  }
});

test('STORAGE_COST_* env vars flow through loadConfig into the estimator', () => {
  const config = loadConfig({ STORAGE_COST_FEE_PER_WRITE_1KB_STROOPS: '5000' });
  assert.equal(config.storageCostFeePerWrite1kbStroops, 5_000);
  assert.equal(resolveStorageCostConstants(config).feePerWrite1kbStroops, 5_000);
  assert.equal(loadConfig({}).storageCostPersistentRentRateDenominator, 2_103);
});
