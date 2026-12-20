import { readCredentials, upsertCredential, writeCredentials } from './storage.js';
import { logger } from './logger.js';
import { correlationHeaders } from './middleware/tracing.js';
import { CronJob } from './cron.js';
import { EmailTransport, renderExpirySubject, renderExpiryBody, resolveRecipient } from './email.js';
import { appendNotificationLog } from './notification-log.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// Fallback average ledger close time (in seconds) used only when Horizon data
// is unavailable. Stellar's nominal close time is ~5s, but this is never used
// when live ledger data can be fetched.
const DEFAULT_AVG_CLOSE_TIME_SECONDS = 5;
const LEDGER_SAMPLE_SIZE = 100;

let _indexedCredentials = null;
let _expiryIndex = null;

/**
 * Fetch the current ledger sequence and close time from Horizon, plus the
 * average close time derived from the last `LEDGER_SAMPLE_SIZE` ledgers.
 *
 * @param {string} horizonUrl - Base URL of the Horizon instance.
 * @param {Function} [fetchImpl] - Injectable fetch implementation (for tests).
 * @returns {Promise<{currentLedger: number, currentCloseTime: number, avgCloseTime: number}>}
 */
export async function fetchLedgerTiming(horizonUrl, fetchImpl = fetch) {
  const base = String(horizonUrl ?? '').replace(/\/+$/, '');
  if (!base) throw new Error('Horizon URL is required to fetch ledger timing');

  const latestRes = await fetchImpl(`${base}/ledgers?order=desc&limit=1`);
  if (!latestRes.ok) {
    throw new Error(`Horizon ledger request failed with HTTP ${latestRes.status}`);
  }
  const latestJson = await latestRes.json();
  const latest = latestJson?._embedded?.records?.[0];
  if (!latest) throw new Error('Horizon returned no ledger records');

  const currentLedger = Number(latest.sequence);
  const currentCloseTime = Number(latest.closed_at);
  if (!Number.isFinite(currentLedger) || !Number.isFinite(currentCloseTime)) {
    throw new Error('Horizon ledger record is missing sequence or closed_at');
  }

  // Fetch the last N ledgers to compute the average close time. If this fails
  // we still have the latest ledger, so fall back to the nominal close time.
  let avgCloseTime = DEFAULT_AVG_CLOSE_TIME_SECONDS;
  try {
    const sampleRes = await fetchImpl(`${base}/ledgers?order=desc&limit=${LEDGER_SAMPLE_SIZE}`);
    if (sampleRes.ok) {
      const sampleJson = await sampleRes.json();
      const records = sampleJson?._embedded?.records ?? [];
      const closeTimes = records
        .map((r) => Number(r.closed_at))
        .filter(Number.isFinite)
        .sort((a, b) => a - b);
      if (closeTimes.length >= 2) {
        const span = closeTimes[closeTimes.length - 1] - closeTimes[0];
        const intervals = closeTimes.length - 1;
        const computed = span / intervals;
        if (Number.isFinite(computed) && computed > 0) {
          avgCloseTime = computed;
        }
      }
    }
  } catch {
    // Keep the fallback average close time.
  }

  return { currentLedger, currentCloseTime, avgCloseTime };
}

/**
 * Convert a ledger sequence to a Unix timestamp (seconds) using live ledger
 * timing: `current_time + (expiry_ledger - current_ledger) * avg_close_time`.
 *
 * Past ledgers resolve to a past timestamp and future ledgers resolve to a
 * future timestamp, so a future expiry ledger is never reported as expired.
 *
 * @param {number} expiryLedger - Target ledger sequence.
 * @param {{currentLedger: number, currentCloseTime: number, avgCloseTime: number}} timing
 * @returns {number} Unix timestamp in seconds.
 */
export function ledgerToUnixSeconds(expiryLedger, timing) {
  const ledger = Number(expiryLedger);
  if (!Number.isFinite(ledger)) return 0;
  const { currentLedger, currentCloseTime, avgCloseTime } = timing ?? {};
  if (
    !Number.isFinite(Number(currentLedger)) ||
    !Number.isFinite(Number(currentCloseTime)) ||
    !Number.isFinite(Number(avgCloseTime)) ||
    Number(avgCloseTime) <= 0
  ) {
    return 0;
  }
  const delta = ledger - Number(currentLedger);
  return Math.round(Number(currentCloseTime) + delta * Number(avgCloseTime));
}

/**
 * Resolve an attestation's expiry ledger to a Unix timestamp using live
 * Horizon ledger timing. Falls back to the credential's existing `expires_at`
 * when Horizon data cannot be fetched.
 *
 * @param {Object} attestation - Attestation/credential with `expiry_ledger`.
 * @param {string} horizonUrl - Horizon base URL.
 * @param {Function} [fetchImpl] - Injectable fetch implementation (for tests).
 * @returns {Promise<number>} Unix timestamp in seconds.
 */
export async function resolveAttestationExpiry(attestation, horizonUrl, fetchImpl = fetch) {
  const expiryLedger = attestation?.expiry_ledger ?? attestation?.expiryLedger;
  if (expiryLedger === undefined || expiryLedger === null) {
    return normalizeExpirySeconds(attestation?.expires_at ?? attestation?.expiresAt);
  }
  try {
    const timing = await fetchLedgerTiming(horizonUrl, fetchImpl);
    return ledgerToUnixSeconds(expiryLedger, timing);
  } catch (error) {
    logger.warn(
      { error: error.message, expiryLedger },
      'Failed to fetch Horizon ledger timing; falling back to stored expiry',
    );
    return normalizeExpirySeconds(attestation?.expires_at ?? attestation?.expiresAt);
  }
}

/**
 * Determine whether an attestation is expired, resolving its expiry ledger
 * against live Horizon timing when available. A future expiry ledger is never
 * reported as expired.
 *
 * @param {Object} attestation
 * @param {string} horizonUrl
 * @param {Function} [fetchImpl]
 * @param {number} [nowSeconds]
 * @returns {Promise<boolean>}
 */
export async function isAttestationExpired(
  attestation,
  horizonUrl,
  fetchImpl = fetch,
  nowSeconds = Math.floor(Date.now() / 1000),
) {
  const expiryLedger = attestation?.expiry_ledger ?? attestation?.expiryLedger;
  if (expiryLedger !== undefined && expiryLedger !== null) {
    try {
      const timing = await fetchLedgerTiming(horizonUrl, fetchImpl);
      if (Number(expiryLedger) > Number(timing.currentLedger)) return false;
      const expirySeconds = ledgerToUnixSeconds(expiryLedger, timing);
      return expirySeconds <= nowSeconds;
    } catch (error) {
      logger.warn(
        { error: error.message, expiryLedger },
        'Failed to fetch Horizon ledger timing; falling back to stored expiry',
      );
    }
  }
  const expiresAt = normalizeExpirySeconds(attestation?.expires_at ?? attestation?.expiresAt);
  return expiresAt > 0 && expiresAt <= nowSeconds;
}

/**
 * Create a bounded concurrency limiter that processes tasks with a maximum
 * number of concurrent executions.
 * 
 * @param {number} concurrency - Maximum number of concurrent tasks
 * @returns {Function} Async function that wraps a task with concurrency control
 */
function createConcurrencyPool(concurrency) {
  let running = 0;
  const queue = [];
  
  async function run(fn) {
    while (running >= concurrency) {
      await new Promise(resolve => queue.push(resolve));
    }
    
    running++;
    try {
      return await fn();
    } finally {
      running--;
      const next = queue.shift();
      if (next) next();
    }
  }
  
  return run;
}

export function normalizeExpirySeconds(value) {
  if (typeof value === 'bigint') return Number(value);
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return num < 0 ? num >>> 0 : num;
}

export function safeIsoFromUnixSeconds(seconds) {
  const sec = normalizeExpirySeconds(seconds);
  if (sec <= 0) return null;
  const ms = sec * 1000;
  if (ms > 8_640_000_000_000_000) return `+${Math.floor(sec / 31557600) + 1970}-01-01T00:00:00.000Z`;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Build a sorted index of credentials that have an `expires_at` value, ordered
 * ascending by expiry time. Pass this to `findExpiringCredentials` to avoid
 * O(n) scans on every call.
 *
 * @param {Array} credentials - Full credentials array.
 * @returns {Array} Sorted array of credentials with `expires_at > 0`.
 */
export function buildExpiryIndex(credentials) {
  return credentials
    .filter((c) => normalizeExpirySeconds(c.expires_at ?? c.expiresAt) > 0)
    .sort((a, b) => normalizeExpirySeconds(a.expires_at ?? a.expiresAt) - normalizeExpirySeconds(b.expires_at ?? b.expiresAt));
}

function lowerBound(index, nowMs) {
  let lo = 0;
  let hi = index.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (normalizeExpirySeconds(index[mid].expires_at ?? index[mid].expiresAt) * 1000 < nowMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(index, upper) {
  let lo = 0;
  let hi = index.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (normalizeExpirySeconds(index[mid].expires_at ?? index[mid].expiresAt) * 1000 <= upper) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function findExpiringCredentials(
  credentials,
  {
    windowDays,
    thresholds = [30, 7, 1],
    now = new Date(),
    includeNotified = false,
    includeSnoozed = false,
  } = {}
) {
  if (_indexedCredentials !== credentials) {
    _expiryIndex = buildExpiryIndex(credentials);
    _indexedCredentials = credentials;
  }

  const nowMs = now.getTime();
  const sortedThresholds = Array.isArray(thresholds) && thresholds.length > 0
    ? [...thresholds].sort((a, b) => a - b)
    : null;
  const maxThreshold = sortedThresholds ? sortedThresholds[sortedThresholds.length - 1] : 7;
  const effectiveWindowDays = windowDays ?? maxThreshold;
  const upper = nowMs + effectiveWindowDays * DAY_MS;

  const lo = lowerBound(_expiryIndex, nowMs);
  const hi = upperBound(_expiryIndex, upper);

  return _expiryIndex
    .slice(lo, hi)
    .filter((c) => {
      // Exclude dismissed credentials unless requested
      if (!includeSnoozed && c.expiry_dismissed) return false;
      // Exclude snoozed credentials unless snooze has expired
      if (!includeSnoozed && c.snoozed_until && Number(c.snoozed_until) > nowMs) return false;

      if (includeNotified) return true;

      // When thresholds are specified (e.g. [1, 7, 30])
      if (sortedThresholds) {
        const expiresAtMs = Number(c.expires_at || c.expiresAt) * 1000;
        const daysRemaining = Math.max(0, Math.ceil((expiresAtMs - nowMs) / DAY_MS));
        c.daysRemaining = daysRemaining;

        // Find applicable threshold: smallest threshold >= daysRemaining
        const dueThreshold = sortedThresholds.find((t) => daysRemaining <= t);
        if (dueThreshold === undefined) return false;

        const notifiedThresholds = Array.isArray(c.notified_thresholds) ? c.notified_thresholds : [];
        if (notifiedThresholds.includes(dueThreshold)) return false;

        c.dueThreshold = dueThreshold;
        return true;
      }

      return !c.expiry_notified_at;
    });
}

/**
 * Encode an item id as an opaque cursor. Kept as a thin base64url wrapper
 * around `{ id }` rather than the raw id, so the value in a response is
 * clearly a token to pass back verbatim rather than something to parse.
 */
export function encodeCursor(id) {
  return Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64url');
}

/**
 * Decode a cursor produced by `encodeCursor`. Falls back to treating the
 * input as a raw id when it isn't validly-encoded JSON, so a client (or an
 * older caller) that passes a bare id string still works rather than
 * silently restarting at the first page.
 */
export function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (decoded && typeof decoded.id === 'string') return decoded.id;
  } catch {
    // Not one of our encoded cursors — fall through and treat it as a raw id.
  }
  return cursor;
}

/**
 * Cursor-based pagination over an array sorted by `id`.
 *
 * `direction: 'next'` (the default) returns the page immediately after the
 * cursor; `direction: 'prev'` returns the page immediately before it, in the
 * same forward order, so a client can walk backward through results without
 * re-deriving an offset. Both directions return both `nextCursor` and
 * `previousCursor` so a client can page either way from any page.
 *
 * An unresolvable cursor (unknown or removed id) is treated as "start of
 * list" for `next` and "end of list" for `prev`, rather than raising an
 * error — the cursor may simply refer to an item that has since been
 * deleted.
 */
export function paginateCursor(items, { limit = 50, cursor = null, direction = 'next' } = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
  const decodedId = decodeCursor(cursor);
  const anchorIndex = decodedId !== null ? items.findIndex((item) => item.id === decodedId) : -1;

  if (direction === 'prev') {
    const endIndex = anchorIndex === -1 ? items.length : anchorIndex;
    const startIndex = Math.max(0, endIndex - safeLimit);
    const page = items.slice(startIndex, endIndex);
    return {
      items: page,
      nextCursor: page.length > 0 ? encodeCursor(page[page.length - 1].id) : null,
      previousCursor: startIndex > 0 ? encodeCursor(items[startIndex].id) : null,
    };
  }

  const startIndex = anchorIndex === -1 ? 0 : anchorIndex + 1;
  const page = items.slice(startIndex, startIndex + safeLimit);
  const nextCursor =
    page.length === safeLimit && startIndex + safeLimit < items.length
      ? encodeCursor(page[page.length - 1].id)
      : null;
  const previousCursor = startIndex > 0 && page.length > 0 ? encodeCursor(page[0].id) : null;
  return { items: page, nextCursor, previousCursor };
}

export function paginate(items, { page = 1, pageSize = 50 } = {}) {
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safePageSize = Math.min(200, Math.max(1, Number.parseInt(pageSize, 10) || 50));
  const totalItems = items.length;
  const totalPages = Math.ceil(totalItems / safePageSize) || 1;
  // Normalise to 0-based index internally so that a 1-indexed `page` param
  // never causes the final item to appear on a phantom extra page.
  const start = (safePage - 1) * safePageSize;
  // Clamp end to the actual array length to prevent duplicates on the last page.
  const end = Math.min(start + safePageSize, totalItems);
  const hasNextPage = end < totalItems;
  return {
    page: safePage,
    pageSize: safePageSize,
    totalItems,
    totalPages,
    hasNextPage,
    items: start >= totalItems ? [] : items.slice(start, end),
  };
}

export class ExpiryNotificationJob {
  constructor(config, soroban = null, { emailTransport = null } = {}) {
    this.config = config;
    this.soroban = soroban;
    this.emailTransport = emailTransport ?? new EmailTransport(config);
    this.cronJob = null;
    this.timer = null;
    this.nextLedger = Number.parseInt(process.env.EXPIRY_EVENTS_START_LEDGER ?? '0', 10);

    // Use the validated value from config rather than re-parsing the env var
    // inline. config.expiryConcurrency has already been through parseInteger's
    // NaN/< 1 guards, so we only need to enforce a floor of 1 here.
    this.concurrency = Math.max(1, config.expiryConcurrency ?? 8);
    
    logger.info({ concurrency: this.concurrency }, 'Expiry notification job concurrency configured');
  }

  /**
   * Load the persisted watermark on startup.
   * If persisted watermark exists, it takes precedence over EXPIRY_EVENTS_START_LEDGER.
   * 
   * @returns {Promise<void>}
   */
  async loadWatermark() {
    const { readExpiryWatermark } = await import('./storage.js');
    const persistedLedger = await readExpiryWatermark(this.config);
    if (persistedLedger !== null) {
      logger.info({ persistedLedger, previousDefault: this.nextLedger }, 'Loaded persisted expiry watermark');
      this.nextLedger = persistedLedger;
    }
  }

  /**
   * Persist the current watermark to storage.
   * 
   * @returns {Promise<void>}
   */
  async persistWatermark() {
    const { writeExpiryWatermark } = await import('./storage.js');
    await writeExpiryWatermark(this.config, this.nextLedger);
  }

  /**
   * Start the job.
   *
   * When `EXPIRY_CRON_SCHEDULE` is set the job runs on that cron schedule;
   * otherwise it falls back to the historical fixed-interval behaviour so
   * existing deployments keep working unchanged.
   */
  start() {
    if (this.timer || this.cronJob) return;

    const runSafely = () =>
      this.runOnce().catch((error) =>
        logger.error({ error: error.message, stack: error.stack }, 'Expiry job failed'),
      );

    if (this.config.expiryCronSchedule) {
      this.cronJob = new CronJob(this.config.expiryCronSchedule, () => this.runOnce(), {
        name: 'expiry-notifications',
      });
      this.cronJob.start();
      return;
    }

    runSafely();
    this.timer = setInterval(runSafely, this.config.expiryJobIntervalMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.cronJob) this.cronJob.stop();
    this.cronJob = null;
  }

  async runOnce() {
    let credentials = await readCredentials(this.config);
    credentials = await this.indexCredentialEvents(credentials);
    const thresholds = this.config.expiryReminderThresholds ?? [30, 7, 1];
    const expiring = findExpiringCredentials(credentials, {
      thresholds,
      windowDays: Math.max(...thresholds, this.config.expiryWarningDays ?? 7),
    });
    
    // Always persist credentials, even if none are expiring
    if (expiring.length === 0) {
      await writeCredentials(this.config, credentials);
      await this.persistWatermark();
      return 0;
    }
    
    logger.info({ count: expiring.length, concurrency: this.concurrency, thresholds }, 'Processing expiring credentials');
    
    // Create bounded concurrency pool
    const pool = createConcurrencyPool(this.concurrency);
    
    // Process credentials concurrently with bounded parallelism
    const results = await Promise.allSettled(
      expiring.map(credential => 
        pool(async () => {
          try {
            const dispatchResult = await this.dispatch(credential);
            return { credential, success: true, dispatchResult };
          } catch (error) {
            logger.error({ 
              credentialId: credential.id,
              error: error.message,
              stack: error.stack 
            }, 'Failed to dispatch expiry notification');
            return { credential, success: false, error };
          }
        })
      )
    );
    
    // Update credentials with notification timestamps and delivery status
    let updated = credentials;
    let successCount = 0;
    let failureCount = 0;
    const nowIso = new Date().toISOString();
    
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.success) {
        const { credential, dispatchResult } = result.value;
        const dueThreshold = credential.dueThreshold ?? this.config.expiryWarningDays ?? 7;
        const notifiedThresholds = Array.isArray(credential.notified_thresholds)
          ? [...new Set([...credential.notified_thresholds, dueThreshold])]
          : [dueThreshold];

        updated = upsertCredential(updated, { 
          ...credential, 
          expiry_notified_at: nowIso,
          notified_thresholds: notifiedThresholds,
          last_delivery_status: {
            status: 'delivered',
            timestamp: nowIso,
            threshold: dueThreshold,
            target: dispatchResult?.target,
          },
        });
        successCount++;
      } else {
        const credential = result.status === 'fulfilled' ? result.value.credential : null;
        if (credential) {
          updated = upsertCredential(updated, {
            ...credential,
            last_delivery_status: {
              status: 'failed',
              timestamp: nowIso,
              error: result.value?.error?.message ?? 'Dispatch error',
            },
          });
        }
        failureCount++;
      }
    }
    
    await writeCredentials(this.config, updated);
    await this.persistWatermark();
    
    logger.info({ 
      total: expiring.length,
      success: successCount,
      failed: failureCount 
    }, 'Completed expiry notification processing');
    
    return successCount;
  }

  async indexCredentialEvents(credentials) {
    if (!this.soroban) return credentials;
    const events = await this.soroban.getEvents(this.nextLedger);
    let next = credentials;
    for (const event of events) {
      const credential = credentialFromEvent(event);
      if (credential) next = upsertCredential(next, credential);
    }
    const newest = events.map((event) => Number(event.ledger ?? 0)).filter(Number.isFinite).sort((a, b) => b - a)[0];
    if (newest) this.nextLedger = newest + 1;
    return next;
  }

  /**
   * Deliver expiry notifications for one credential across every configured
   * channel (webhook and email). Each channel is attempted independently with
   * bounded retries, and every attempt is written to the notification log.
   *
   * Resolves when at least one channel delivered, or when every configured
   * channel was skipped. Throws when all configured channels failed.
   */
  async dispatch(credential) {
    let expiresAt = normalizeExpirySeconds(credential.expires_at ?? credential.expiresAt);
    if (credential.expiry_ledger !== undefined && credential.expiry_ledger !== null) {
      const resolved = await resolveAttestationExpiry(
        credential,
        this.config.horizonUrl ?? process.env.HORIZON_URL,
      );
      if (resolved > 0) expiresAt = resolved;
    }
    const now = Math.floor(Date.now() / 1000);
    const daysRemaining =
      credential.daysRemaining ?? Math.max(0, Math.ceil((expiresAt - now) / (24 * 3600)));
    const threshold = credential.dueThreshold ?? this.config.expiryWarningDays ?? 7;

    const results = await Promise.all([
      this.deliverWebhook(credential, { expiresAt, daysRemaining, threshold }),
      this.deliverEmail(credential, { daysRemaining, threshold }),
    ]);

    const delivered = results.filter((result) => result.status === 'delivered');
    const failed = results.filter((result) => result.status === 'failed');

    if (delivered.length === 0 && failed.length > 0) {
      throw new Error(
        `all notification channels failed: ${failed
          .map((result) => `${result.channel}: ${result.error}`)
          .join('; ')}`,
      );
    }

    return {
      target: delivered[0]?.target ?? null,
      skipped: delivered.length === 0,
      channels: results,
      daysRemaining,
      threshold,
    };
  }

  /**
   * Run one delivery attempt with exponential backoff, logging every attempt
   * (success or failure) to the notification log.
   */
  async attemptWithRetries({ credential, channel, target, threshold, daysRemaining, send }) {
    const maxRetries = Math.max(1, this.config.notificationMaxRetries ?? 3);
    const baseMs = Math.max(1, this.config.notificationRetryBaseMs ?? 500);
    let lastError = null;

    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      const startTime = Date.now();
      try {
        const result = await send();
        await appendNotificationLog(this.config, {
          credentialId: credential.id,
          channel,
          status: 'delivered',
          target,
          threshold,
          daysRemaining,
          attempt,
          durationMs: result?.durationMs ?? Date.now() - startTime,
        });
        logger.info(
          { credentialId: credential.id, channel, target, attempt, threshold, daysRemaining },
          'Expiry notification delivered',
        );
        // Spread first so the channel-level `status` is never shadowed by the
        // transport's HTTP status code.
        return {
          ...result,
          httpStatus: result?.status,
          channel,
          status: 'delivered',
          target,
          attempt,
        };
      } catch (error) {
        lastError = error;
        await appendNotificationLog(this.config, {
          credentialId: credential.id,
          channel,
          status: 'failed',
          target,
          threshold,
          daysRemaining,
          attempt,
          durationMs: Date.now() - startTime,
          error: error.message,
        });
        logger.warn(
          {
            credentialId: credential.id,
            channel,
            target,
            attempt,
            maxRetries,
            error: error.message,
          },
          'Expiry notification attempt failed',
        );
        if (attempt < maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, baseMs * 2 ** (attempt - 1)));
        }
      }
    }

    return { channel, status: 'failed', target, error: lastError?.message ?? 'unknown error' };
  }

  async deliverWebhook(credential, { expiresAt, daysRemaining, threshold }) {
    const target =
      this.config.subjectNotificationWebhooks[credential.subject] ??
      credential.notificationWebhookUrl ??
      this.config.notificationWebhookUrl;

    if (!target) {
      return { channel: 'webhook', status: 'skipped', target: null };
    }

    const payload = {
      type: 'credential.expiry_reminder',
      event: 'credential.expiry_reminder',
      credential_id: credential.id,
      threshold_days: threshold,
      days_remaining: daysRemaining,
      credential: {
        id: credential.id,
        subject: credential.subject,
        issuer: credential.issuer,
        credentialType: credential.credentialType,
        expires_at: expiresAt,
        expiry_date: safeIsoFromUnixSeconds(expiresAt),
        issued_at: credential.issued_at || credential.issuedAt,
        claims: credential.claims,
      },
      warning_window_days: this.config.expiryWarningDays,
      timestamp: new Date().toISOString(),
    };

    return this.attemptWithRetries({
      credential,
      channel: 'webhook',
      target,
      threshold,
      daysRemaining,
      send: async () => {
        const startTime = Date.now();
        const response = await fetch(target, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...correlationHeaders() },
          body: JSON.stringify(payload),
        });
        const durationMs = Date.now() - startTime;
        if (!response.ok) {
          throw new Error(`notification dispatch failed with HTTP ${response.status}`);
        }
        return { status: response.status, durationMs };
      },
    });
  }

  async deliverEmail(credential, { daysRemaining, threshold }) {
    if (!this.emailTransport?.enabled) {
      return { channel: 'email', status: 'skipped', target: null };
    }

    const recipient = resolveRecipient(this.config, credential);
    if (!recipient) {
      await appendNotificationLog(this.config, {
        credentialId: credential.id,
        channel: 'email',
        status: 'skipped',
        threshold,
        daysRemaining,
        error: 'no recipient address configured',
      });
      return { channel: 'email', status: 'skipped', target: null };
    }

    const subject = renderExpirySubject({
      credentialType: credential.credentialType,
      daysRemaining,
    });
    const { text, html } = renderExpiryBody({ credential, daysRemaining, threshold });

    return this.attemptWithRetries({
      credential,
      channel: 'email',
      target: recipient,
      threshold,
      daysRemaining,
      send: () => this.emailTransport.send({ to: recipient, subject, text, html }),
    });
  }
}

/**
 * Classify events based on the contract's actual topic structure.
 * Credential-issued events from credential-manager have topics: ["CRED", "issued"]
 * where CRED is a Symbol short-code (represented as a string in the topic array).
 * 
 * @param {Object} event - Event object from Soroban RPC
 * @returns {Object|null} Extracted credential data or null if not a credential-issued event
 */
export function credentialFromEvent(event) {
  // Soroban contract events have a 'topic' array with Symbol values
  // Credential-issued events have topics: (CRED, symbol_short!("issued"))
  // In the event structure, this becomes something like ["CRED", "issued"] or similar
  if (!event || typeof event !== 'object') return null;
  
  const topic = event.topic;
  if (!Array.isArray(topic) || topic.length < 2) return null;
  
  // Check if this is a credential-issued event by examining the topic
  // The contract uses (CRED, symbol_short!("issued")) where CRED = symbol_short!("CRED")
  // After deserialization, the topic array should contain these symbols
  // Both should be present and in order
  const topicStr = JSON.stringify(topic).toLowerCase();
  const isCreditIssuedTopic = topicStr.includes('cred') && topicStr.includes('issued');
  
  if (!isCreditIssuedTopic) return null;
  
  // Extract credential data from the event value
  const value = event.value ?? event.data ?? event;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  
  const id = value.id ?? value.credential_id;
  const subject = value.subject;
  const issuer = value.issuer;
  const rawExpiry = value.expires_at ?? value.expiresAt;
  const numExpiry = typeof rawExpiry === 'bigint' ? Number(rawExpiry) : Number(rawExpiry);
  const expires_at = numExpiry < 0 ? numExpiry >>> 0 : numExpiry;
  const rawExpiryLedger = value.expiry_ledger ?? value.expiryLedger;
  const expiryLedgerNum =
    rawExpiryLedger === undefined || rawExpiryLedger === null
      ? null
      : typeof rawExpiryLedger === 'bigint'
        ? Number(rawExpiryLedger)
        : Number(rawExpiryLedger);
  const expiry_ledger = Number.isFinite(expiryLedgerNum) ? expiryLedgerNum : null;
  
  if (id && subject && issuer && (Number.isFinite(expires_at) || expiry_ledger !== null)) {
    return {
      id,
      subject,
      issuer,
      expires_at: Number.isFinite(expires_at) ? expires_at : 0,
      ...(expiry_ledger !== null ? { expiry_ledger } : {}),
      source: 'event',
    };
  }
  
  return null;
}
