import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  estimateStorageCost,
  resolveStorageCostConstants,
  StorageCostValidationError,
  stroopsToXlm,
} from '../src/storage-cost.js';

// #1490 BE-57: contract storage cost estimation.

test('create: rent follows ceil(size * feePerWrite1kb * ttl / (1024 * denominator))', () => {
  const result = estimateStorageCost({
    operation: 'create',
    entrySizeBytes: 500,
    ttlLedgers: 17_280,
  });
  // ceil(500 * 11800 * 17280 / (1024 * 2103)) = 47344
  assert.equal(result.breakdown.rentStroops, 47_344);
  // TTL record write: 10000 + ceil(48 * 11800 / 1024) = 10554
  assert.equal(result.breakdown.ttlEntryWriteFeeStroops, 10_554);
  // Entry write: 10000 + ceil(500 * 11800 / 1024) = 15762
  assert.equal(result.breakdown.entryWriteFeeStroops, 15_762);
  assert.equal(result.totalStroops, 73_660);
  assert.equal(result.totalXlm, '0.0073660');
  assert.equal(result.effectiveTtlLedgers, 17_280);
  assert.equal(result.extensionLedgers, 17_280);
  assert.equal(result.assumptions.estimate, true);
  assert.equal(result.assumptions.feePerWrite1kbStroops, 11_800);
  assert.equal(result.assumptions.persistentRentRateDenominator, 2_103);
});

test('rent scales linearly with TTL and entry size; write fees do not scale with TTL', () => {
  const base = estimateStorageCost({ operation: 'create', entrySizeBytes: 500, ttlLedgers: 17_280 });
  const doubleTtl = estimateStorageCost({ operation: 'create', entrySizeBytes: 500, ttlLedgers: 34_560 });
  const doubleSize = estimateStorageCost({ operation: 'create', entrySizeBytes: 1_000, ttlLedgers: 17_280 });

  // Within one stroop of exact doubling (ceil rounding per estimate).
  assert.ok(Math.abs(doubleTtl.breakdown.rentStroops - 2 * base.breakdown.rentStroops) <= 1);
  assert.ok(Math.abs(doubleSize.breakdown.rentStroops - 2 * base.breakdown.rentStroops) <= 1);
  assert.equal(doubleTtl.breakdown.entryWriteFeeStroops, base.breakdown.entryWriteFeeStroops);
  assert.equal(doubleTtl.rentPerLedgerStroops, base.rentPerLedgerStroops);
  assert.ok(doubleSize.rentPerLedgerStroops > base.rentPerLedgerStroops);
});

test('entryCount multiplies rent and per-entry write fees', () => {
  const one = estimateStorageCost({ operation: 'create', entrySizeBytes: 500, ttlLedgers: 17_280 });
  const three = estimateStorageCost({
    operation: 'create',
    entrySizeBytes: 500,
    ttlLedgers: 17_280,
    entryCount: 3,
  });
  assert.equal(three.breakdown.rentStroops, 3 * one.breakdown.rentStroops);
  assert.equal(three.breakdown.entryWriteFeeStroops, 3 * one.breakdown.entryWriteFeeStroops);
  assert.ok(three.totalStroops > one.totalStroops);
});

test('update with no growth and no TTL extension charges no rent', () => {
  const result = estimateStorageCost({
    operation: 'update',
    entrySizeBytes: 500,
    ttlLedgers: 17_280,
    previousEntrySizeBytes: 500,
    previousTtlLedgers: 17_280,
  });
  assert.equal(result.extensionLedgers, 0);
  assert.equal(result.breakdown.rentStroops, 0);
  assert.equal(result.breakdown.ttlEntryWriteFeeStroops, 0);
  assert.equal(result.totalStroops, result.breakdown.entryWriteFeeStroops);
});

test('update charges extension rent at new size plus growth top-up on prepaid ledgers', () => {
  const result = estimateStorageCost({
    operation: 'update',
    entrySizeBytes: 1_000,
    ttlLedgers: 34_560,
    previousEntrySizeBytes: 500,
    previousTtlLedgers: 17_280,
  });
  // Extension: ceil(1000 * 11800 * 17280 / (1024 * 2103)) = 94687
  // Top-up:    ceil( 500 * 11800 * 17280 / (1024 * 2103)) = 47344
  assert.equal(result.breakdown.rentStroops, 94_687 + 47_344);
  assert.equal(result.extensionLedgers, 17_280);
});

test('update defaults assume same-size entry with no prepaid TTL (full re-extension)', () => {
  const update = estimateStorageCost({ operation: 'update', entrySizeBytes: 500, ttlLedgers: 17_280 });
  const create = estimateStorageCost({ operation: 'create', entrySizeBytes: 500, ttlLedgers: 17_280 });
  assert.equal(update.previousEntrySizeBytes, 500);
  assert.equal(update.previousTtlLedgers, 0);
  assert.equal(update.totalStroops, create.totalStroops);
});

test('shrinking an entry never refunds rent', () => {
  const result = estimateStorageCost({
    operation: 'update',
    entrySizeBytes: 100,
    ttlLedgers: 17_280,
    previousEntrySizeBytes: 500,
    previousTtlLedgers: 17_280,
  });
  assert.equal(result.breakdown.rentStroops, 0);
});

test('ttlLedgers below the contract minimum is raised to TTL_MIN and flagged', () => {
  const result = estimateStorageCost({ operation: 'create', entrySizeBytes: 500, ttlLedgers: 100 });
  assert.equal(result.requestedTtlLedgers, 100);
  assert.equal(result.effectiveTtlLedgers, 17_280);
  assert.equal(result.ttlClamped, true);
});

test('expiresAt converts like ttl_for_credential and clamps to TTL_MAX', () => {
  const nowSeconds = 1_700_000_000;
  const oneDay = estimateStorageCost(
    { operation: 'create', entrySizeBytes: 500, expiresAt: nowSeconds + 86_400 },
    {},
    { nowSeconds },
  );
  assert.equal(oneDay.effectiveTtlLedgers, 17_280); // 86400 / 5
  assert.equal(oneDay.ttlClamped, false);

  const iso = estimateStorageCost(
    { operation: 'create', entrySizeBytes: 500, expiresAt: new Date((nowSeconds + 86_400) * 1000).toISOString() },
    {},
    { nowSeconds },
  );
  assert.equal(iso.totalStroops, oneDay.totalStroops);

  const farFuture = estimateStorageCost(
    { operation: 'create', entrySizeBytes: 500, expiresAt: nowSeconds + 10 * 365 * 86_400 },
    {},
    { nowSeconds },
  );
  assert.equal(farFuture.effectiveTtlLedgers, 6_312_000);
  assert.equal(farFuture.ttlClamped, true);
});

test('constants are configurable via config and echoed in assumptions', () => {
  const doubled = estimateStorageCost(
    { operation: 'create', entrySizeBytes: 500, ttlLedgers: 17_280 },
    { storageCostFeePerWrite1kbStroops: 23_600 },
  );
  const base = estimateStorageCost({ operation: 'create', entrySizeBytes: 500, ttlLedgers: 17_280 });
  assert.ok(Math.abs(doubled.breakdown.rentStroops - 2 * base.breakdown.rentStroops) <= 1);
  assert.equal(doubled.assumptions.feePerWrite1kbStroops, 23_600);

  assert.equal(
    resolveStorageCostConstants({ storageCostFeePerWrite1kbStroops: 5_000 }).feePerWrite1kbStroops,
    5_000,
  );
  // Invalid config values fall back to documented defaults.
  assert.equal(
    resolveStorageCostConstants({ storageCostFeePerWrite1kbStroops: -1 }).feePerWrite1kbStroops,
    11_800,
  );
});

test('stroopsToXlm formats exact 7-decimal XLM', () => {
  assert.equal(stroopsToXlm(0), '0.0000000');
  assert.equal(stroopsToXlm(10_000_000), '1.0000000');
  assert.equal(stroopsToXlm(73_660), '0.0073660');
});

test('validation rejects unknown operation, bad sizes, and unbounded TTL', () => {
  const invalid = [
    { operation: 'delete', entrySizeBytes: 500, ttlLedgers: 17_280 },
    { operation: 'create', entrySizeBytes: 0, ttlLedgers: 17_280 },
    { operation: 'create', entrySizeBytes: -5, ttlLedgers: 17_280 },
    { operation: 'create', entrySizeBytes: 65_537, ttlLedgers: 17_280 },
    { operation: 'create', entrySizeBytes: 1.5, ttlLedgers: 17_280 },
    { operation: 'create', entrySizeBytes: 500, ttlLedgers: 0 },
    { operation: 'create', entrySizeBytes: 500, ttlLedgers: 6_312_001 },
    { operation: 'create', entrySizeBytes: 500 },
    { operation: 'create', entrySizeBytes: 500, ttlLedgers: 17_280, expiresAt: 1_900_000_000 },
    { operation: 'create', entrySizeBytes: 500, ttlLedgers: 17_280, entryCount: 0 },
    { operation: 'create', entrySizeBytes: 500, ttlLedgers: 17_280, entryCount: 101 },
    { operation: 'create', entrySizeBytes: 500, expiresAt: 'not-a-date' },
    { operation: 'create', entrySizeBytes: 500, ttlLedgers: 17_280, previousTtlLedgers: 10 },
    null,
    'create',
  ];
  for (const input of invalid) {
    assert.throws(
      () => estimateStorageCost(input, {}, { nowSeconds: 1_700_000_000 }),
      (error) => error instanceof StorageCostValidationError && error.status === 400 && error.errors.length > 0,
      `expected 400 validation error for ${JSON.stringify(input)}`,
    );
  }
  // Past expiry is rejected, not silently clamped.
  assert.throws(
    () => estimateStorageCost(
      { operation: 'create', entrySizeBytes: 500, expiresAt: 1_600_000_000 },
      {},
      { nowSeconds: 1_700_000_000 },
    ),
    StorageCostValidationError,
  );
});
