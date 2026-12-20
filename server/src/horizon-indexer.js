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
 * Normalize a raw Horizon contract event into a row suitable for the
 * `contract_events` table.
 *
 * @param {object} event
 * @returns {object}
 */
function normalizeEvent(event) {
  return {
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
         (id, contract_id, ledger, ledger_closed_at, paging_token, type, topics, value, in_successful_contract_call, raw, indexed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
       ON CONFLICT (id) DO UPDATE SET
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
    return inIndexerSpan(
      'indexer.contract.poll',
      { 'indexer.contract_id': contractId },
      async (span) => {
        let cursor = await this.getCursor(contractId);
        let hasMore = true;
        let pageCount = 0;
        let eventCount = 0;

        while (hasMore && !this.stopping) {
          const { events, nextCursor } = await this.fetchPage(contractId, cursor);
          pageCount += 1;
          if (events.length === 0) {
            hasMore = false;
            break;
          }

          await this.upsertEvents(events.map(normalizeEvent));
          eventCount += events.length;
          if (nextCursor && nextCursor !== cursor) {
            cursor = nextCursor;
            await this.setCursor(contractId, cursor);
          } else {
            hasMore = false;
          }
          if (events.length < this.pageLimit) hasMore = false;
        }
        span.setAttribute('indexer.pages', pageCount);
        span.setAttribute('indexer.events', eventCount);
      },
    );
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

export { HorizonIndexer, decodeScVal, decodeTopics, normalizeEvent };
