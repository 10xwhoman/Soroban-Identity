import { Horizon, xdr, scValToNative } from '@stellar/stellar-sdk';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import {
  MAX_EVENT_ATTEMPTS,
  deadLetterPublisherFromEnv,
} from './indexer-dlq.js';

/**
 * Horizon event indexer service.
 *
 * Polls Horizon's `/contract_events` endpoint for configured contract IDs,
 * decodes event topics/values, and upserts rows into the `contract_events`
 * table idempotently. Supports configurable poll interval, exponential
 * backoff on errors, graceful shutdown, and a start/stop API.
 *
 * Poison events: an event that fails processing MAX_EVENT_ATTEMPTS (3)
 * times is moved to the dead-letter queue (SQS, see indexer-dlq.js) for
 * manual inspection and replay, an alert is raised, and polling continues
 * past it instead of retrying the same page forever (#1491).
 */

const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_PAGE_LIMIT = 200;
const DEFAULT_BACKOFF_BASE_MS = 1000;
const DEFAULT_BACKOFF_MAX_MS = 60000;
const tracer = trace.getTracer('soroban-identity-indexer');

async function inIndexerSpan(name, attributes, operation) {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      const result = await operation(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      span.recordException(error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: error?.message ?? String(error) });
      throw error;
    } finally {
      span.end();
    }
  });
}

/** Schema version emitted by the current contract build. */
const CURRENT_SCHEMA_VERSION = 1;
const SUPPORTED_SCHEMA_VERSIONS = [1, 2];

// Ledger timing defaults (#1570). Stellar's protocol targets a 5s close time,
// but the real average drifts, so expiry math must use live Horizon data.
const DEFAULT_LEDGER_AVG_CLOSE_TIME_SECONDS = 5;
const LEDGER_TIMING_SAMPLE_SIZE = 100;
const LEDGER_TIMING_CACHE_TTL_MS = 60000;
const LEDGER_TIMING_FETCH_TIMEOUT_MS = 5000;

/**
 * Parse a Horizon timestamp (ISO string or epoch ms/seconds) into epoch ms.
 *
 * @param {string|number|Date|null|undefined} value
 * @returns {number|null}
 */
function parseCloseTimeMs(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    // Heuristic: values below 1e12 are seconds, not milliseconds.
    return value < 1e12 ? value * 1000 : value;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Compute the average ledger close time (in seconds) from a list of ledger
 * records ordered oldest -> newest. Returns null when fewer than two usable
 * close times are present.
 *
 * @param {object[]} ledgers
 * @returns {number|null}
 */
function averageCloseTimeSeconds(ledgers) {
  if (!Array.isArray(ledgers) || ledgers.length < 2) return null;
  const times = ledgers
    .map((l) => parseCloseTimeMs(l && (l.closed_at || l.closedAt || l.close_time)))
    .filter((t) => t != null);
  if (times.length < 2) return null;
  // Records may arrive newest-first; sort ascending so deltas are positive.
  times.sort((a, b) => a - b);
  const spanMs = times[times.length - 1] - times[0];
  const intervals = times.length - 1;
  if (spanMs <= 0 || intervals <= 0) return null;
  return spanMs / intervals / 1000;
}

/**
 * Fetch current ledger timing from Horizon: the latest ledger sequence and
 * close time plus the average close time over the last 100 ledgers.
 *
 * Results are cached for LEDGER_TIMING_CACHE_TTL_MS. On any failure the
 * previous cached value (if any) is returned, or a graceful fallback using
 * the protocol's 5s target close time and the local clock.
 *
 * @param {object} [options]
 * @param {string} [options.horizonUrl] - Horizon base URL.
 * @param {object} [options.server] - Horizon.Server-like instance (for tests).
 * @param {Function} [options.fetchImpl] - fetch implementation (for tests).
 * @param {number} [options.sampleSize] - Number of ledgers to average.
 * @param {number} [options.cacheTtlMs] - Cache lifetime in milliseconds.
 * @param {number} [options.timeoutMs] - Per-request timeout in milliseconds.
 * @param {object} [options.logger] - Logger with warn/error methods.
 * @returns {Promise<{currentLedger: number, currentCloseTimeMs: number, avgCloseTimeSeconds: number, source: string}>}
 */
async function fetchLedgerTiming(options = {}) {
  const horizonUrl =
    options.horizonUrl || process.env.HORIZON_URL || 'https://horizon.stellar.org';
  const sampleSize = options.sampleSize || LEDGER_TIMING_SAMPLE_SIZE;
  const cacheTtlMs =
    options.cacheTtlMs != null ? options.cacheTtlMs : LEDGER_TIMING_CACHE_TTL_MS;
  const timeoutMs =
    options.timeoutMs != null ? options.timeoutMs : LEDGER_TIMING_FETCH_TIMEOUT_MS;
  const logger = options.logger || console;

  const cacheKey = `${horizonUrl}|${sampleSize}`;
  const cached = ledgerTimingCache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < cacheTtlMs) {
    return { ...cached.value };
  }

  const fallback = (reason) => {
    if (cached) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(
          `[horizon-indexer] Ledger timing refresh failed (${reason}); using cached value.`
        );
      }
      return { ...cached.value };
    }
    if (logger && typeof logger.warn === 'function') {
      logger.warn(
        `[horizon-indexer] Ledger timing unavailable (${reason}); falling back to ` +
          `${DEFAULT_LEDGER_AVG_CLOSE_TIME_SECONDS}s average close time.`
      );
    }
    return {
      currentLedger: null,
      currentCloseTimeMs: Date.now(),
      avgCloseTimeSeconds: DEFAULT_LEDGER_AVG_CLOSE_TIME_SECONDS,
      source: 'fallback',
    };
  };

  try {
    const server = options.server || new Horizon.Server(horizonUrl);
    const fetchImpl = options.fetchImpl || globalThis.fetch;

    const withTimeout = (promise) => {
      if (!timeoutMs || typeof setTimeout !== 'function') return promise;
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Horizon request timed out')), timeoutMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      });
      return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    };

    const latest = await withTimeout(server.ledgers().order('desc').limit(1).call());
    const latestRecord =
      latest && latest.records && latest.records.length > 0 ? latest.records[0] : null;
    if (!latestRecord) {
      return fallback('no ledgers returned');
    }

    const currentLedger = Number(latestRecord.sequence);
    const currentCloseTimeMs = parseCloseTimeMs(latestRecord.closed_at);
    if (!Number.isFinite(currentLedger) || currentCloseTimeMs == null) {
      return fallback('malformed latest ledger record');
    }

    let avgCloseTimeSeconds = null;
    if (typeof fetchImpl === 'function') {
      try {
        const url = new URL('/ledgers', horizonUrl);
        url.searchParams.set('order', 'desc');
        url.searchParams.set('limit', String(sampleSize));
        const res = await withTimeout(fetchImpl(url.toString()));
        if (res && res.ok) {
          const body = await res.json();
          avgCloseTimeSeconds = averageCloseTimeSeconds(body && body._embedded && body._embedded.records);
        }
      } catch (err) {
        // Fall through to the per-ledger close time below.
      }
    }

    if (avgCloseTimeSeconds == null) {
      // Fallback: derive the average from the latest ledger's close time and
      // the protocol's 5s target when the sample request is unavailable.
      avgCloseTimeSeconds = DEFAULT_LEDGER_AVG_CLOSE_TIME_SECONDS;
    }

    const value = {
      currentLedger,
      currentCloseTimeMs,
      avgCloseTimeSeconds,
      source: 'horizon',
    };
    ledgerTimingCache.set(cacheKey, { value, fetchedAt: Date.now() });
    return { ...value };
  } catch (err) {
    return fallback(err && err.message ? err.message : String(err));
  }
}

/**
 * Compute the Unix timestamp (ms) at which `expiryLedger` closes, using live
 * ledger timing: currentCloseTime + (expiryLedger - currentLedger) * avgCloseTime.
 *
 * @param {number} expiryLedger
 * @param {object} [timing] - Result of fetchLedgerTiming(); fetched if omitted.
 * @returns {Promise<number>} expiry time in epoch milliseconds
 */
async function computeExpiryTimeMs(expiryLedger, timing) {
  const t = timing || (await fetchLedgerTiming());
  const ledger = Number(expiryLedger);
  if (!Number.isFinite(ledger)) return NaN;
  const currentLedger = Number.isFinite(t.currentLedger) ? t.currentLedger : ledger;
  const avg = Number.isFinite(t.avgCloseTimeSeconds)
    ? t.avgCloseTimeSeconds
    : DEFAULT_LEDGER_AVG_CLOSE_TIME_SECONDS;
  return t.currentCloseTimeMs + (ledger - currentLedger) * avg * 1000;
}

// Cache of ledger timing keyed by horizonUrl|sampleSize.
const ledgerTimingCache = new Map();

/**
 * Decode a base64-encoded XDR ScVal into a plain JS value where possible.
 * Falls back to the raw base64 string if decoding fails.
 *
 * @param {string} base64Xdr
 * @returns {*}
 */
function decodeScVal(base64Xdr) {
  if (base64Xdr == null) return null;
  try {
    const scVal = xdr.ScVal.fromXDR(base64Xdr, 'base64');
    return scValToNative(scVal);
  } catch (err) {
    return base64Xdr;
  }
}

/**
 * Decode an array of base64-encoded topics.
 *
 * @param {string[]} topics
 * @returns {*[]}
 */
function decodeTopics(topics) {
  if (!Array.isArray(topics)) return [];
  return topics.map(decodeScVal);
}

/**
 * Extract the schema_version from a raw Horizon event. The version is
 * expected as the first topic (u32 ScVal) or as an explicit
 * `schemaVersion` / `schema_version` field. Events without a version are
 * treated as v1 for backwards compatibility with pre-versioning contracts.
 *
 * @param {object} event
 * @returns {number}
 */
function extractSchemaVersion(event) {
  const explicit =
    event.schemaVersion != null ? event.schemaVersion : event.schema_version;
  if (explicit != null) {
    const parsed = Number(explicit);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }

  const rawTopics = event.topic || event.topics;
  if (Array.isArray(rawTopics) && rawTopics.length > 0) {
    const first = decodeScVal(rawTopics[0]);
    if (typeof first === 'number' && Number.isInteger(first) && first >= 0) {
      return first;
    }
  }

  return CURRENT_SCHEMA_VERSION;
}

/**
 * Versioned decoder registry. Each decoder receives the raw event and
 * returns the normalized row fields (without `raw`).
 */
const EVENT_DECODERS = {
  1: (event) => ({
    id: event.id,
    contract_id: event.contractId || event.contract_id || null,
    ledger: event.ledger != null ? Number(event.ledger) : null,
    ledger_closed_at: event.ledgerClosedAt || event.ledger_closed_at || null,
    paging_token: event.pagingToken || event.paging_token || null,
    type: event.type || null,
    topics: decodeTopics(event.topic || event.topics),
    value: decodeScVal(event.value),
    in_successful_contract_call:
      event.inSuccessfulContractCall != null
        ? event.inSuccessfulContractCall
        : event.in_successful_contract_call != null
          ? event.in_successful_contract_call
          : null,
  }),
  2: (event) => {
    const base = EVENT_DECODERS[1](event);
    // v2 carries a leading schema_version topic; strip it from topics.
    const rawTopics = event.topic || event.topics;
    if (Array.isArray(rawTopics) && rawTopics.length > 0) {
      base.topics = decodeTopics(rawTopics.slice(1));
    }
    return base;
  },
};

/**
 * Normalize a raw Horizon contract event into a row suitable for the
 * `contract_events` table, dispatching to the decoder for its
 * schema_version. Returns null when the version is unknown so the caller
 * can route the event to the holding table.
 *
 * @param {object} event
 * @returns {object|null}
 */
function normalizeEvent(event) {
  const schemaVersion = extractSchemaVersion(event);
  const decoder = EVENT_DECODERS[schemaVersion];
  if (!decoder) return null;
  return {
    schema_version: schemaVersion,
    ...decoder(event),
    raw: event,
  };
}

class HorizonIndexer {
  /**
   * @param {object} options
   * @param {object} options.db - Database client with a `query(text, params)` method.
   * @param {string} [options.horizonUrl] - Horizon base URL.
   * @param {string[]} [options.contractIds] - Contract IDs to index.
   * @param {number} [options.pollIntervalMs] - Poll interval in milliseconds.
   * @param {number} [options.pageLimit] - Page size for Horizon requests.
   * @param {number} [options.backoffBaseMs] - Base backoff delay.
   * @param {number} [options.backoffMaxMs] - Max backoff delay.
   * @param {object} [options.logger] - Logger with info/warn/error methods.
   * @param {number} [options.maxEventAttempts] - Failures before an event is
   *   dead-lettered (default 3).
   * @param {object} [options.deadLetterPublisher] - Publisher with
   *   `publish(message)`; defaults to the SQS publisher configured via
   *   INDEXER_DLQ_SQS_URL, or null when unconfigured.
   * @param {Function} [options.onDeadLetter] - Alert hook called with the
   *   dead-letter message after a successful DLQ publish.
   */
  constructor(options = {}) {
    if (!options.db || typeof options.db.query !== 'function') {
      throw new Error('HorizonIndexer requires a db client with a query() method');
    }

    this.db = options.db;
    this.horizonUrl =
      options.horizonUrl ||
      process.env.HORIZON_URL ||
      'https://horizon.stellar.org';
    this.contractIds =
      options.contractIds ||
      (process.env.HORIZON_INDEXER_CONTRACT_IDS
        ? process.env.HORIZON_INDEXER_CONTRACT_IDS.split(',').map((s) => s.trim()).filter(Boolean)
        : []);
    this.pollIntervalMs =
      options.pollIntervalMs != null
        ? options.pollIntervalMs
        : Number(process.env.HORIZON_INDEXER_POLL_INTERVAL_MS) || DEFAULT_POLL_INTERVAL_MS;
    this.pageLimit =
      options.pageLimit != null
        ? options.pageLimit
        : Number(process.env.HORIZON_INDEXER_PAGE_LIMIT) || DEFAULT_PAGE_LIMIT;
    this.backoffBaseMs =
      options.backoffBaseMs != null ? options.backoffBaseMs : DEFAULT_BACKOFF_BASE_MS;
    this.backoffMaxMs =
      options.backoffMaxMs != null ? options.backoffMaxMs : DEFAULT_BACKOFF_MAX_MS;
    this.logger = options.logger || console;
    this.maxEventAttempts =
      options.maxEventAttempts != null
        ? options.maxEventAttempts
        : Number(process.env.HORIZON_INDEXER_MAX_EVENT_ATTEMPTS) || MAX_EVENT_ATTEMPTS;
    this.deadLetterPublisher =
      options.deadLetterPublisher !== undefined
        ? options.deadLetterPublisher
        : deadLetterPublisherFromEnv();
    this.onDeadLetter = options.onDeadLetter || null;
    this.onEvent = options.onEvent || null;
    // eventId -> consecutive processing failures
    this.eventAttempts = new Map();
    // eventIds already moved to the DLQ; never dead-letter twice
    this.deadLetteredEventIds = new Set();

    this.server = new Horizon.Server(this.horizonUrl);

    this.running = false;
    this.stopping = false;
    this.timer = null;
    this.currentBackoffMs = this.backoffBaseMs;
    this._loopPromise = null;
  }

  /**
   * Read the persisted cursor for a given contract from the database.
   *
   * @param {string} contractId
   * @returns {Promise<string|null>}
   */
  async getCursor(contractId) {
    const result = await this.db.query(
      'SELECT cursor FROM horizon_indexer_cursors WHERE contract_id = $1',
      [contractId]
    );
    if (result && result.rows && result.rows.length > 0) {
      return result.rows[0].cursor || null;
    }
    return null;
  }

  /**
   * Persist the cursor for a given contract.
   *
   * @param {string} contractId
   * @param {string} cursor
   * @returns {Promise<void>}
   */
  async setCursor(contractId, cursor) {
    await this.db.query(
      `INSERT INTO horizon_indexer_cursors (contract_id, cursor, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (contract_id)
       DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = NOW()`,
      [contractId, cursor]
    );
  }

  /**
   * Upsert one normalized event. Extracted so failures can be tracked
   * per event for dead-lettering.
   *
   * @param {object} ev
   * @returns {Promise<void>}
   */
  async upsertEvent(ev) {
    await this.db.query(
      `INSERT INTO contract_events
         (id, schema_version, contract_id, ledger, ledger_closed_at, paging_token, type, topics, value, in_successful_contract_call, raw, indexed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
       ON CONFLICT (id) DO UPDATE SET
         schema_version = EXCLUDED.schema_version,
         contract_id = EXCLUDED.contract_id,
         ledger = EXCLUDED.ledger,
         ledger_closed_at = EXCLUDED.ledger_closed_at,
         paging_token = EXCLUDED.paging_token,
         type = EXCLUDED.type,
         topics = EXCLUDED.topics,
         value = EXCLUDED.value,
         in_successful_contract_call = EXCLUDED.in_successful_contract_call,
         raw = EXCLUDED.raw,
         indexed_at = NOW()`,
      [
        ev.id,
        ev.schema_version != null ? ev.schema_version : CURRENT_SCHEMA_VERSION,
        ev.contract_id,
        ev.ledger,
        ev.ledger_closed_at,
        ev.paging_token,
        ev.type,
        JSON.stringify(ev.topics),
        JSON.stringify(ev.value),
        ev.in_successful_contract_call,
        JSON.stringify(ev.raw),
      ]
    );
  }

  /**
   * Write an event with an unknown schema_version to the holding table
   * for manual review. Idempotent on the event id.
   *
   * @param {object} rawEvent
   * @param {number} schemaVersion
   * @returns {Promise<void>}
   */
  async holdUnknownEvent(rawEvent, schemaVersion) {
    await this.db.query(
      `INSERT INTO contract_events_holding
         (id, schema_version, contract_id, raw, reason, created_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (id) DO UPDATE SET
         schema_version = EXCLUDED.schema_version,
         raw = EXCLUDED.raw,
         reason = EXCLUDED.reason`,
      [
        rawEvent.id,
        schemaVersion,
        rawEvent.contractId || rawEvent.contract_id || null,
        JSON.stringify(rawEvent),
        `unsupported schema_version ${schemaVersion}`,
      ]
    );
  }

  /**
   * Move a poison event to the dead-letter queue and raise an alert.
   * The message carries the raw event so it can be inspected in SQS and
   * replayed with replayDeadLetter() or the console's DLQ redrive.
   *
   * @param {object} ev - normalized event
   * @param {Error} err - last processing error
   * @param {number} attempts
   * @returns {Promise<void>}
   */
  async deadLetterEvent(ev, err, attempts) {
    const message = {
      eventId: ev.id,
      contractId: ev.contract_id,
      attempts,
      error: err && err.message ? err.message : String(err),
      failedAt: new Date().toISOString(),
      event: ev.raw,
    };
    const { messageId } = await this.deadLetterPublisher.publish(message);
    this.deadLetteredEventIds.add(ev.id);
    this.eventAttempts.delete(ev.id);
    this.logger.error(
      `[horizon-indexer] ALERT: event ${ev.id} dead-lettered after ${attempts} failed attempts` +
        (messageId ? ` (DLQ message ${messageId})` : '') +
        `: ${message.error}`
    );
    if (this.onDeadLetter) {
      try {
        await this.onDeadLetter({ ...message, messageId });
      } catch (alertErr) {
        this.logger.error(
          '[horizon-indexer] Dead-letter alert hook failed:',
          alertErr && alertErr.message ? alertErr.message : alertErr
        );
      }
    }
  }

  /**
   * Replay one dead-letter message: re-process its raw event. On success
   * the event's failure tracking is cleared so it is treated as new.
   *
   * @param {object} message - DLQ message as published by deadLetterEvent
   * @returns {Promise<void>}
   */
  async replayDeadLetter(message) {
    const raw = message && message.event ? message.event : message;
    const ev = normalizeEvent(raw);
    if (!ev) {
      const schemaVersion = extractSchemaVersion(raw);
      await this.holdUnknownEvent(raw, schemaVersion);
      this.logger.warn(
        `[horizon-indexer] Replayed event ${raw && raw.id} has unsupported schema_version ${schemaVersion}; moved to holding table.`
      );
      return;
    }
    await this.upsertEvent(ev);
    this.eventAttempts.delete(ev.id);
    this.deadLetteredEventIds.delete(ev.id);
  }

  /**
   * Upsert a batch of normalized events into the `contract_events` table.
   * Idempotent on the event `id` primary key.
   *
   * Failure handling (#1491): a failing event is retried on later poll
   * cycles; after `maxEventAttempts` (default 3) consecutive failures it
   * is moved to the dead-letter queue and skipped, so one poison event
   * cannot block the cursor forever. Events that have not yet exhausted
   * their attempts rethrow, so the page is retried with backoff. If no
   * DLQ publisher is configured the error also rethrows rather than
   * silently dropping the event.
   *
   * @param {object[]} events
   * @returns {Promise<number>} number of rows upserted
   */
  async upsertEvents(events) {
    if (!events.length) return 0;

    let count = 0;
    for (const ev of events) {
      if (!ev.id) continue;
      if (this.deadLetteredEventIds.has(ev.id)) continue;
      try {
        await this.upsertEvent(ev);
        this.eventAttempts.delete(ev.id);
        count += 1;
        if (this.onEvent) {
          try {
            await this.onEvent(ev);
          } catch (notificationError) {
            this.logger.error(
              `[horizon-indexer] Notification callback failed for ${ev.id}: ${notificationError.message}`,
            );
          }
        }
      } catch (err) {
        const attempts = (this.eventAttempts.get(ev.id) || 0) + 1;
        this.eventAttempts.set(ev.id, attempts);
        if (attempts < this.maxEventAttempts) throw err;
        if (!this.deadLetterPublisher) {
          this.logger.error(
            `[horizon-indexer] Event ${ev.id} failed ${attempts} times but no ` +
              'dead-letter queue is configured (set INDEXER_DLQ_SQS_URL); ' +
              'keeping it for retry instead of dropping it.'
          );
          throw err;
        }
        // If publishing to the DLQ itself fails this throws and the page
        // is retried: the event is preserved, never silently lost.
        await this.deadLetterEvent(ev, err, attempts);
      }
    }
    return count;
  }

  /**
   * Fetch a single page of contract events for a contract starting at cursor.
   *
   * @param {string} contractId
   * @param {string|null} cursor
   * @returns {Promise<{events: object[], nextCursor: string|null}>}
   */
  async fetchPage(contractId, cursor) {
    return inIndexerSpan(
      'indexer.horizon.fetch_page',
      { 'indexer.contract_id': contractId, 'indexer.page.limit': this.pageLimit },
      async (span) => {
        const builder = this.server.contractEvents()
          .forContract(contractId)
          .limit(this.pageLimit)
          .order('asc');

        if (cursor) builder.cursor(cursor);

        const response = await builder.call();
        const records = (response && response.records) || [];
        const nextCursor =
          records.length > 0
            ? records[records.length - 1].pagingToken ||
              records[records.length - 1].paging_token ||
              cursor
            : cursor;
        span.setAttribute('indexer.page.event_count', records.length);
        return { events: records, nextCursor };
      },
    );
  }

  /**
   * Poll a single contract until caught up (no more records).
   *
   * @param {string} contractId
   * @returns {Promise<void>}
   */
  async pollContract(contractId) {
    let cursor = await this.getCursor(contractId);
    let hasMore = true;

    while (hasMore && !this.stopping) {
      const { events, nextCursor } = await this.fetchPage(contractId, cursor);

      if (events.length === 0) {
        hasMore = false;
        break;
      }

      const normalized = [];
      for (const rawEvent of events) {
        const ev = normalizeEvent(rawEvent);
        if (ev) {
          normalized.push(ev);
          continue;
        }
        const schemaVersion = extractSchemaVersion(rawEvent);
        this.logger.warn(
          `[horizon-indexer] Event ${rawEvent && rawEvent.id} has unsupported schema_version ${schemaVersion}; writing to holding table.`
        );
        try {
          await this.holdUnknownEvent(rawEvent, schemaVersion);
        } catch (holdErr) {
          this.logger.error(
            `[horizon-indexer] Failed to write event ${rawEvent && rawEvent.id} to holding table:`,
            holdErr && holdErr.message ? holdErr.message : holdErr
          );
        }
      }
      await this.upsertEvents(normalized);

      if (nextCursor && nextCursor !== cursor) {
        cursor = nextCursor;
        await this.setCursor(contractId, cursor);
      } else {
        hasMore = false;
      }

      if (events.length < this.pageLimit) {
        hasMore = false;
      }
    }
  }

  /**
   * Run one full polling cycle across all configured contracts.
   *
   * @returns {Promise<void>}
   */
  async pollOnce() {
    return inIndexerSpan(
      'indexer.poll_once',
      { 'indexer.contract.count': this.contractIds.length },
      async () => {
        if (!this.contractIds.length) {
          this.logger.warn('[horizon-indexer] No contract IDs configured; skipping poll.');
          return;
        }
        for (const contractId of this.contractIds) {
          if (this.stopping) break;
          await this.pollContract(contractId);
        }
      },
    );
  }

  /**
   * Schedule the next poll cycle.
   *
   * @param {number} delayMs
   */
  scheduleNext(delayMs) {
    if (!this.running || this.stopping) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this._runCycle();
    }, delayMs);
    if (this.timer && typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  /**
   * Execute a poll cycle with error handling and backoff.
   *
   * @returns {Promise<void>}
   */
  async _runCycle() {
    if (!this.running || this.stopping) return;

    try {
      await inIndexerSpan('indexer.poll_cycle', {}, () => this.pollOnce());
      this.currentBackoffMs = this.backoffBaseMs;
      this.scheduleNext(this.pollIntervalMs);
    } catch (err) {
      this.logger.error('[horizon-indexer] Poll cycle failed:', err && err.message ? err.message : err);
      const delay = Math.min(this.currentBackoffMs, this.backoffMaxMs);
      this.currentBackoffMs = Math.min(this.currentBackoffMs * 2, this.backoffMaxMs);
      this.scheduleNext(delay);
    }
  }

  /**
   * Start the indexer loop.
   */
  start() {
    if (this.running) {
      this.logger.warn('[horizon-indexer] Already running.');
      return;
    }
    this.running = true;
    this.stopping = false;
    this.currentBackoffMs = this.backoffBaseMs;
    this.logger.info(
      `[horizon-indexer] Starting with ${this.contractIds.length} contract(s), poll interval ${this.pollIntervalMs}ms.`
    );
    this._loopPromise = this._runCycle();
  }

  /**
   * Stop the indexer loop gracefully, waiting for the current cycle to finish.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    if (!this.running) return;
    this.logger.info('[horizon-indexer] Stopping...');
    this.stopping = true;
    this.running = false;

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    if (this._loopPromise) {
      try {
        await this._loopPromise;
      } catch (err) {
        // Errors already logged in _runCycle.
      }
      this._loopPromise = null;
    }

    this.logger.info('[horizon-indexer] Stopped.');
  }
}

export {
  HorizonIndexer,
  decodeScVal,
  decodeTopics,
  normalizeEvent,
  extractSchemaVersion,
  CURRENT_SCHEMA_VERSION,
  SUPPORTED_SCHEMA_VERSIONS,
  fetchLedgerTiming,
  computeExpiryTimeMs,
  averageCloseTimeSeconds,
  parseCloseTimeMs,
  DEFAULT_LEDGER_AVG_CLOSE_TIME_SECONDS,
  LEDGER_TIMING_SAMPLE_SIZE,
  LEDGER_TIMING_CACHE_TTL_MS,
};
