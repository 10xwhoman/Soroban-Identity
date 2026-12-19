/**
 * Contract storage cost estimation (#1490, BE-57).
 *
 * Pure, offline estimation of the Soroban storage (rent) fee a credential
 * create/update would incur, so a client can show the cost *before* the user
 * signs. No RPC / simulation call is made: `server/src/soroban.js` only wraps
 * `stellar contract invoke` (a signed, submitted invocation), so there is no
 * existing unsigned `simulateTransaction` path to reuse without a live
 * network and a built transaction envelope. This module therefore implements
 * the documented Soroban rent model directly and labels every result an
 * estimate.
 *
 * Rent model (mirrors `compute_rent_fee` / `rent_fee_for_size_and_ledgers`
 * in soroban-env-host `fees.rs`):
 *
 *   rentFee(sizeBytes, ledgers) =
 *     ceil(sizeBytes * feePerWrite1kbStroops * ledgers
 *          / (1024 * persistentRentRateDenominator))
 *
 *   rent = rentFee(newSize, extensionLedgers)                     // TTL extension
 *        + rentFee(max(0, newSize - oldSize), prepaidLedgers)     // size-growth top-up
 *
 * where extensionLedgers = max(0, effectiveTtl - previousTtl) and
 * prepaidLedgers = previousTtl for an update (0 for a create). Shrinking an
 * entry never refunds rent, matching the host.
 *
 * On top of rent, two write components are itemised:
 *   - ttlEntryWriteFee: writing each extended entry's TTL record
 *     (feePerWriteEntry + ceil(ttlEntrySizeBytes * feePerWrite1kb / 1024)
 *     per entry, only when the TTL is actually extended / created);
 *   - entryWriteFee: the ledger-write resource fee for the data entries
 *     themselves (feePerWriteEntry per entry + write bytes per 1KB).
 *
 * Excluded (not storage rent): inclusion/base fee, CPU instruction fee,
 * ledger read fees, transaction-size / history / event fees, and any
 * restoration fee for archived entries. The figure a wallet ultimately signs
 * comes from RPC simulation against current network settings; the constants
 * below are network settings that validators can change, so every one of
 * them is configurable (see `loadConfig` STORAGE_COST_* env vars) and is
 * echoed back in the response under `assumptions`.
 */

export const STROOPS_PER_XLM = 10_000_000;

/**
 * Default estimation constants.
 *
 * - feePerWrite1kbStroops / feePerWriteEntryStroops /
 *   persistentRentRateDenominator: Soroban network fee settings. The
 *   defaults are the long-standing published example values
 *   (11,800 stroops per 1KB written, 10,000 stroops per entry written,
 *   persistent rent rate denominator 2,103); they are *not* a live quote.
 *   Operators should override them from current network settings
 *   (STORAGE_COST_FEE_PER_WRITE_1KB_STROOPS etc.) for their network.
 * - ttlEntrySizeBytes: host estimate for a TTL ledger entry (48 bytes).
 * - ledgerSeconds: nominal ledger close time; the credential-manager
 *   contract's `ttl_for_credential` also divides by 5.
 * - minTtlLedgers / maxTtlLedgers: credential-manager TTL_MIN (17,280,
 *   ~1 day) and TTL_MAX (6,312,000, ~1 year).
 * - maxEntrySizeBytes: serialized contract-data entry cap (64 KiB).
 * - maxEntryCount: bound for one estimate request (matches the batch cap).
 */
export const DEFAULT_STORAGE_COST_CONSTANTS = Object.freeze({
  feePerWrite1kbStroops: 11_800,
  feePerWriteEntryStroops: 10_000,
  persistentRentRateDenominator: 2_103,
  ttlEntrySizeBytes: 48,
  ledgerSeconds: 5,
  minTtlLedgers: 17_280,
  maxTtlLedgers: 6_312_000,
  maxEntrySizeBytes: 65_536,
  maxEntryCount: 100,
});

const OPERATIONS = new Set(["create", "update"]);

/** Validation failure carrying the API's consistent 400 error shape. */
export class StorageCostValidationError extends Error {
  constructor(errors) {
    super("Request validation failed.");
    this.name = "StorageCostValidationError";
    this.status = 400;
    this.code = "VALIDATION_FAILED";
    this.errors = errors;
  }

  toResponseBody() {
    return {
      error: "validation_failed",
      code: this.code,
      message: this.message,
      errors: this.errors,
    };
  }
}

function fieldError(field, message) {
  return { field: `body.${field}`, source: "body", message, code: "invalid_value" };
}

function positiveConstant(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Resolve estimation constants from app config (STORAGE_COST_* env vars via
 * loadConfig) or from a plain constants object (tests / direct callers).
 * Invalid or missing values fall back to the documented defaults.
 */
export function resolveStorageCostConstants(config = {}) {
  const d = DEFAULT_STORAGE_COST_CONSTANTS;
  const pick = (configKey, constantKey) =>
    positiveConstant(config?.[configKey] ?? config?.[constantKey], d[constantKey]);
  const constants = {
    feePerWrite1kbStroops: pick("storageCostFeePerWrite1kbStroops", "feePerWrite1kbStroops"),
    feePerWriteEntryStroops: pick("storageCostFeePerWriteEntryStroops", "feePerWriteEntryStroops"),
    persistentRentRateDenominator: pick(
      "storageCostPersistentRentRateDenominator",
      "persistentRentRateDenominator",
    ),
    ttlEntrySizeBytes: pick("storageCostTtlEntrySizeBytes", "ttlEntrySizeBytes"),
    ledgerSeconds: pick("storageCostLedgerSeconds", "ledgerSeconds"),
    minTtlLedgers: pick("storageCostMinTtlLedgers", "minTtlLedgers"),
    maxTtlLedgers: pick("storageCostMaxTtlLedgers", "maxTtlLedgers"),
    maxEntrySizeBytes: d.maxEntrySizeBytes,
    maxEntryCount: d.maxEntryCount,
  };
  if (constants.minTtlLedgers > constants.maxTtlLedgers) {
    constants.minTtlLedgers = d.minTtlLedgers;
    constants.maxTtlLedgers = d.maxTtlLedgers;
  }
  return constants;
}

/** ceil(a / b) for BigInts, b > 0. */
function ceilDiv(a, b) {
  return a === 0n ? 0n : (a + b - 1n) / b;
}

/** Rent for one entry of `sizeBytes` kept live for `ledgers` (BigInt stroops). */
function rentFeeStroops(sizeBytes, ledgers, constants) {
  if (sizeBytes <= 0 || ledgers <= 0) return 0n;
  const numerator =
    BigInt(sizeBytes) * BigInt(constants.feePerWrite1kbStroops) * BigInt(ledgers);
  const denominator = 1024n * BigInt(constants.persistentRentRateDenominator);
  return ceilDiv(numerator, denominator);
}

/** Write fee for `bytes` at the per-1KB rate (BigInt stroops). */
function writeBytesFeeStroops(bytes, constants) {
  if (bytes <= 0) return 0n;
  return ceilDiv(BigInt(bytes) * BigInt(constants.feePerWrite1kbStroops), 1024n);
}

/** Format stroops as an exact XLM decimal string (7 decimal places). */
export function stroopsToXlm(stroops) {
  const value = BigInt(stroops);
  const whole = value / BigInt(STROOPS_PER_XLM);
  const fraction = (value % BigInt(STROOPS_PER_XLM)).toString().padStart(7, "0");
  return `${whole}.${fraction}`;
}

function isInteger(value) {
  return typeof value === "number" && Number.isInteger(value);
}

/**
 * Parse `expiresAt` (unix seconds, or an ISO-8601 string) to unix seconds.
 * Returns null when unparseable.
 */
function parseExpiresAt(value) {
  if (isInteger(value) && value > 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const millis = Date.parse(value);
    if (Number.isFinite(millis)) return Math.floor(millis / 1000);
  }
  return null;
}

/**
 * Estimate the storage fee for a credential create/update.
 *
 * @param {object} input
 * @param {"create"|"update"} input.operation
 * @param {number} input.entrySizeBytes Serialized entry size incl. key, > 0.
 * @param {number} [input.entryCount=1] Entries written, 1..100.
 * @param {number} [input.ttlLedgers] Requested lifetime in ledgers
 *   (1..maxTtlLedgers; values below minTtlLedgers are raised to the
 *   contract minimum and reported via `effectiveTtlLedgers`).
 * @param {number|string} [input.expiresAt] Alternative to ttlLedgers: unix
 *   seconds or ISO-8601. Converted exactly like the contract's
 *   `ttl_for_credential` (floor((expiresAt - now) / ledgerSeconds), clamped
 *   to [minTtlLedgers, maxTtlLedgers]). Exactly one of ttlLedgers/expiresAt
 *   must be supplied.
 * @param {number} [input.previousEntrySizeBytes] Update only: current entry
 *   size. Defaults to entrySizeBytes (same-size rewrite).
 * @param {number} [input.previousTtlLedgers=0] Update only: ledgers of TTL
 *   already paid for / remaining. Defaults to 0 (full re-extension).
 * @param {object} [config] App config or constants overrides.
 * @param {{ nowSeconds?: number }} [options] Clock override for tests.
 * @returns {object} Itemised estimate; stroop amounts are integers, XLM
 *   amounts are exact decimal strings.
 * @throws {StorageCostValidationError} On any invalid input (status 400).
 */
export function estimateStorageCost(input, config = {}, options = {}) {
  const constants = resolveStorageCostConstants(config);
  const errors = [];
  const body = input && typeof input === "object" && !Array.isArray(input) ? input : null;
  if (!body) {
    throw new StorageCostValidationError([
      fieldError("operation", "Request body must be a JSON object."),
    ]);
  }

  const operation = body.operation;
  if (!OPERATIONS.has(operation)) {
    errors.push(fieldError("operation", 'operation must be "create" or "update".'));
  }

  const entrySizeBytes = body.entrySizeBytes;
  if (!isInteger(entrySizeBytes) || entrySizeBytes <= 0) {
    errors.push(fieldError("entrySizeBytes", "entrySizeBytes must be a positive integer."));
  } else if (entrySizeBytes > constants.maxEntrySizeBytes) {
    errors.push(
      fieldError(
        "entrySizeBytes",
        `entrySizeBytes must not exceed ${constants.maxEntrySizeBytes} (64 KiB contract-data entry cap).`,
      ),
    );
  }

  const entryCount = body.entryCount ?? 1;
  if (!isInteger(entryCount) || entryCount <= 0 || entryCount > constants.maxEntryCount) {
    errors.push(
      fieldError("entryCount", `entryCount must be an integer between 1 and ${constants.maxEntryCount}.`),
    );
  }

  const hasTtl = body.ttlLedgers !== undefined && body.ttlLedgers !== null;
  const hasExpiresAt = body.expiresAt !== undefined && body.expiresAt !== null;
  let requestedTtlLedgers = null;
  let effectiveTtlLedgers = null;
  let ttlClamped = false;

  if (hasTtl && hasExpiresAt) {
    errors.push(fieldError("ttlLedgers", "Supply only one of ttlLedgers and expiresAt."));
  } else if (hasTtl) {
    if (!isInteger(body.ttlLedgers) || body.ttlLedgers <= 0) {
      errors.push(fieldError("ttlLedgers", "ttlLedgers must be a positive integer."));
    } else if (body.ttlLedgers > constants.maxTtlLedgers) {
      errors.push(
        fieldError("ttlLedgers", `ttlLedgers must not exceed ${constants.maxTtlLedgers} (contract TTL_MAX).`),
      );
    } else {
      requestedTtlLedgers = body.ttlLedgers;
      effectiveTtlLedgers = Math.max(body.ttlLedgers, constants.minTtlLedgers);
      ttlClamped = effectiveTtlLedgers !== requestedTtlLedgers;
    }
  } else if (hasExpiresAt) {
    const expiresAtSeconds = parseExpiresAt(body.expiresAt);
    const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (expiresAtSeconds === null) {
      errors.push(fieldError("expiresAt", "expiresAt must be unix seconds or an ISO-8601 timestamp."));
    } else if (expiresAtSeconds <= nowSeconds) {
      errors.push(fieldError("expiresAt", "expiresAt must be in the future."));
    } else {
      // Mirror ttl_for_credential: floor division, then clamp to [MIN, MAX].
      requestedTtlLedgers = Math.floor((expiresAtSeconds - nowSeconds) / constants.ledgerSeconds);
      effectiveTtlLedgers = Math.min(
        Math.max(requestedTtlLedgers, constants.minTtlLedgers),
        constants.maxTtlLedgers,
      );
      ttlClamped = effectiveTtlLedgers !== requestedTtlLedgers;
    }
  } else {
    errors.push(fieldError("ttlLedgers", "One of ttlLedgers or expiresAt is required."));
  }

  let previousEntrySizeBytes = 0;
  let previousTtlLedgers = 0;
  if (operation === "update") {
    previousEntrySizeBytes = body.previousEntrySizeBytes ?? entrySizeBytes;
    if (
      !isInteger(previousEntrySizeBytes) ||
      previousEntrySizeBytes <= 0 ||
      previousEntrySizeBytes > constants.maxEntrySizeBytes
    ) {
      errors.push(
        fieldError(
          "previousEntrySizeBytes",
          `previousEntrySizeBytes must be an integer between 1 and ${constants.maxEntrySizeBytes}.`,
        ),
      );
    }
    previousTtlLedgers = body.previousTtlLedgers ?? 0;
    if (
      !isInteger(previousTtlLedgers) ||
      previousTtlLedgers < 0 ||
      previousTtlLedgers > constants.maxTtlLedgers
    ) {
      errors.push(
        fieldError(
          "previousTtlLedgers",
          `previousTtlLedgers must be an integer between 0 and ${constants.maxTtlLedgers}.`,
        ),
      );
    }
  } else if (body.previousEntrySizeBytes !== undefined || body.previousTtlLedgers !== undefined) {
    errors.push(
      fieldError("previousEntrySizeBytes", "previousEntrySizeBytes/previousTtlLedgers apply only to update."),
    );
  }

  if (errors.length > 0) throw new StorageCostValidationError(errors);

  const extensionLedgers = Math.max(0, effectiveTtlLedgers - previousTtlLedgers);
  const sizeIncreaseBytes = Math.max(0, entrySizeBytes - previousEntrySizeBytes);
  const prepaidLedgers = operation === "update" ? previousTtlLedgers : 0;

  const count = BigInt(entryCount);
  const rentPerEntry =
    rentFeeStroops(entrySizeBytes, extensionLedgers, constants) +
    rentFeeStroops(sizeIncreaseBytes, prepaidLedgers, constants);
  const rentStroops = rentPerEntry * count;

  const ttlExtended = extensionLedgers > 0;
  const ttlEntryWriteFeeStroops = ttlExtended
    ? BigInt(constants.feePerWriteEntryStroops) * count +
      writeBytesFeeStroops(constants.ttlEntrySizeBytes * entryCount, constants)
    : 0n;

  const entryWriteFeeStroops =
    BigInt(constants.feePerWriteEntryStroops) * count +
    writeBytesFeeStroops(entrySizeBytes * entryCount, constants);

  const totalStroops = rentStroops + ttlEntryWriteFeeStroops + entryWriteFeeStroops;

  // Theoretical rent rate for the (new) entry set, before ceil rounding.
  const rentPerLedgerStroops =
    (entrySizeBytes * entryCount * constants.feePerWrite1kbStroops) /
    (1024 * constants.persistentRentRateDenominator);

  const toNumber = (value) => Number(value);
  return {
    operation,
    entrySizeBytes,
    entryCount,
    previousEntrySizeBytes: operation === "update" ? previousEntrySizeBytes : null,
    previousTtlLedgers: operation === "update" ? previousTtlLedgers : null,
    requestedTtlLedgers,
    effectiveTtlLedgers,
    ttlClamped,
    extensionLedgers,
    estimatedLifetimeSeconds: effectiveTtlLedgers * constants.ledgerSeconds,
    rentPerLedgerStroops: Math.round(rentPerLedgerStroops * 1e6) / 1e6,
    breakdown: {
      rentStroops: toNumber(rentStroops),
      rentXlm: stroopsToXlm(rentStroops),
      ttlEntryWriteFeeStroops: toNumber(ttlEntryWriteFeeStroops),
      entryWriteFeeStroops: toNumber(entryWriteFeeStroops),
    },
    totalStroops: toNumber(totalStroops),
    totalXlm: stroopsToXlm(totalStroops),
    assumptions: {
      estimate: true,
      model: "soroban-persistent-rent",
      formula:
        "rent = ceil(entrySizeBytes * feePerWrite1kbStroops * extensionLedgers / (1024 * persistentRentRateDenominator)) + ceil(sizeIncreaseBytes * feePerWrite1kbStroops * prepaidLedgers / (1024 * persistentRentRateDenominator)), per entry",
      ...constants,
      stroopsPerXlm: STROOPS_PER_XLM,
      excludes: [
        "inclusion/base fee",
        "CPU instruction fee",
        "ledger read fees",
        "transaction-size, history and event fees",
        "archived-entry restoration fee",
      ],
      note: "Offline estimate from configured constants, not an RPC simulation quote. Actual fees depend on current network settings and the built transaction; confirm via simulation before signing.",
    },
  };
}
