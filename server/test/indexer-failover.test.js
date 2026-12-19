import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  IndexerFailoverMonitor,
  indexerActiveAtBoot,
  normalizeIndexerRole,
} from '../src/indexer-failover.js';
import { loadConfig, validateConfig } from '../src/config.js';

const silentLogger = { info() {}, warn() {}, error() {} };

function passiveConfig(overrides = {}) {
  return {
    indexerRole: 'passive',
    indexerRegion: 'eu-west-1',
    indexerPrimaryRegion: 'us-east-1',
    indexerSecondaryRegion: 'eu-west-1',
    indexerPrimaryHealthUrl: 'https://indexer-primary.example.com/health',
    indexerFailoverFailureThreshold: 3,
    indexerFailoverRecoveryThreshold: 2,
    indexerFailoverCheckIntervalMs: 30_000,
    indexerFailoverCheckTimeoutMs: 1_000,
    ...overrides,
  };
}

test('roles: passive is inactive at boot, primary/standalone are active', () => {
  assert.equal(indexerActiveAtBoot('passive'), false);
  assert.equal(indexerActiveAtBoot('primary'), true);
  assert.equal(indexerActiveAtBoot('standalone'), true);
  assert.equal(normalizeIndexerRole('PASSIVE'), 'passive');
  assert.equal(normalizeIndexerRole('bogus'), 'standalone');
  assert.equal(normalizeIndexerRole(undefined), 'standalone');
});

test('passive promotes only after failure threshold consecutive failures', async () => {
  let promotions = 0;
  const monitor = new IndexerFailoverMonitor(passiveConfig(), {
    fetchImpl: async () => ({ ok: false, status: 503 }),
    onPromote: () => { promotions += 1; },
    logger: silentLogger,
  });
  assert.equal(monitor.enabled, true);
  assert.equal(monitor.active, false);

  await monitor.checkOnce();
  await monitor.checkOnce();
  assert.equal(monitor.active, false, 'two failures must not promote (threshold 3)');
  assert.equal(promotions, 0);

  const status = await monitor.checkOnce();
  assert.equal(status.active, true);
  assert.equal(status.promoted, true);
  assert.equal(promotions, 1);

  await monitor.checkOnce();
  assert.equal(promotions, 1, 'promotion fires once, not per check');
});

test('a single success resets the failure streak', async () => {
  const results = [false, false, true, false, false];
  const monitor = new IndexerFailoverMonitor(passiveConfig(), {
    fetchImpl: async () => ({ ok: results.shift() }),
    logger: silentLogger,
  });
  for (let i = 0; i < 5; i += 1) await monitor.checkOnce();
  assert.equal(monitor.active, false);
  assert.equal(monitor.status().consecutiveFailures, 2);
});

test('promoted passive demotes after recovery threshold successes', async () => {
  let healthy = false;
  let demotions = 0;
  const monitor = new IndexerFailoverMonitor(passiveConfig(), {
    fetchImpl: async () => ({ ok: healthy }),
    onDemote: () => { demotions += 1; },
    logger: silentLogger,
  });
  await monitor.checkOnce();
  await monitor.checkOnce();
  await monitor.checkOnce();
  assert.equal(monitor.active, true);

  healthy = true;
  await monitor.checkOnce();
  assert.equal(monitor.active, true, 'one success must not demote (threshold 2)');
  await monitor.checkOnce();
  assert.equal(monitor.active, false);
  assert.equal(demotions, 1);
});

test('network errors count as primary failures', async () => {
  const monitor = new IndexerFailoverMonitor(
    passiveConfig({ indexerFailoverFailureThreshold: 1 }),
    {
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      logger: silentLogger,
    },
  );
  const status = await monitor.checkOnce();
  assert.equal(status.promoted, true);
});

test('primary/standalone monitors are disabled and always active', async () => {
  for (const role of ['primary', 'standalone']) {
    const monitor = new IndexerFailoverMonitor(passiveConfig({ indexerRole: role }), {
      fetchImpl: async () => { throw new Error('must not be called'); },
      logger: silentLogger,
    });
    assert.equal(monitor.enabled, false);
    assert.equal(monitor.active, true);
    assert.equal(monitor.start(), false);
    const status = await monitor.checkOnce();
    assert.equal(status.active, true);
  }
});

test('config: passive topology parses from env', () => {
  const config = loadConfig({
    INDEXER_ROLE: 'passive',
    INDEXER_REGION: 'eu-west-1',
    INDEXER_PRIMARY_REGION: 'us-east-1',
    INDEXER_SECONDARY_REGION: 'eu-west-1',
    INDEXER_PRIMARY_HEALTH_URL: 'https://indexer-primary.example.com/health',
    INDEXER_FAILOVER_FAILURE_THRESHOLD: '5',
  });
  assert.equal(config.indexerRole, 'passive');
  assert.equal(config.indexerRegion, 'eu-west-1');
  assert.equal(config.indexerPrimaryRegion, 'us-east-1');
  assert.equal(config.indexerFailoverFailureThreshold, 5);
  assert.equal(config.indexerFailoverRecoveryThreshold, 2);
});

test('config validation: passive requires health URL and two distinct regions', () => {
  const base = {
    STELLAR_SECRET_KEY: 'SAXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    CREDENTIAL_CONTRACT_ID: 'CAXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    ADMIN_API_KEY: 'test-admin-key',
  };
  const missing = validateConfig({ ...base, INDEXER_ROLE: 'passive' });
  assert.equal(missing.isValid, false);
  assert.ok(missing.invalid.some((e) => e.includes('INDEXER_PRIMARY_HEALTH_URL')));
  assert.ok(missing.invalid.some((e) => e.includes('INDEXER_PRIMARY_REGION')));

  const sameRegion = validateConfig({
    ...base,
    INDEXER_ROLE: 'passive',
    INDEXER_PRIMARY_HEALTH_URL: 'https://indexer-primary.example.com/health',
    INDEXER_PRIMARY_REGION: 'us-east-1',
    INDEXER_SECONDARY_REGION: 'us-east-1',
  });
  assert.equal(sameRegion.isValid, false);
  assert.ok(sameRegion.invalid.some((e) => e.includes('two different regions')));

  const ok = validateConfig({
    ...base,
    INDEXER_ROLE: 'passive',
    INDEXER_PRIMARY_HEALTH_URL: 'https://indexer-primary.example.com/health',
    INDEXER_PRIMARY_REGION: 'us-east-1',
    INDEXER_SECONDARY_REGION: 'eu-west-1',
  });
  assert.equal(ok.isValid, true, ok.invalid.join('; '));

  const badRole = validateConfig({ ...base, INDEXER_ROLE: 'active' });
  assert.equal(badRole.isValid, false);
  assert.ok(badRole.invalid.some((e) => e.includes('INDEXER_ROLE')));
});
