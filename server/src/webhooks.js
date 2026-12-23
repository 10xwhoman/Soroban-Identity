import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from './logger.js';
import { correlationHeaders } from './middleware/tracing.js';
import { writeAtomic, ensureDataDir } from './storage.js';

/**
 * Signature algorithm used for all new webhook deliveries (#1572).
 */
export const WEBHOOK_SIGNATURE_ALGORITHM = 'sha256';
export const WEBHOOK_SIGNATURE_PREFIX = 'sha256=';

/**
 * Legacy algorithm still accepted for verification during the 30-day
 * deprecation window (#1572).
 */
export const LEGACY_WEBHOOK_SIGNATURE_ALGORITHM = 'sha1';
export const LEGACY_WEBHOOK_SIGNATURE_PREFIX = 'sha1=';

/**
 * Number of days legacy sha1= deliveries remain accepted before removal.
 */
export const LEGACY_SIGNATURE_DEPRECATION_DAYS = 30;

/**
 * Generate HMAC SHA-256 signature for webhook payload.
 *
 * @param {string} payload - JSON string payload
 * @param {string} secret - Webhook secret key
 * @param {number|string} timestamp - Unix timestamp in seconds
 * @returns {string} HMAC SHA-256 hex digest
 */
export function generateWebhookSignature(payload, secret, timestamp) {
  const signaturePayload = `${timestamp}.${payload}`;
  return crypto
    .createHmac(WEBHOOK_SIGNATURE_ALGORITHM, secret)
    .update(signaturePayload, 'utf8')
    .digest('hex');
}

/**
 * Generate a legacy HMAC SHA-1 signature. Only used to verify deliveries
 * from clients that have not yet migrated (#1572).
 *
 * @param {string} payload - JSON string payload
 * @param {string} secret - Webhook secret key
 * @param {number|string} timestamp - Unix timestamp in seconds
 * @returns {string} HMAC SHA-1 hex digest
 */
export function generateLegacyWebhookSignature(payload, secret, timestamp) {
  const signaturePayload = `${timestamp}.${payload}`;
  return crypto
    .createHmac(LEGACY_WEBHOOK_SIGNATURE_ALGORITHM, secret)
    .update(signaturePayload, 'utf8')
    .digest('hex');
}

/**
 * Build the X-Signature header value for a payload using SHA-256.
 *
 * @param {string} payload - JSON string payload
 * @param {string} secret - Webhook secret key
 * @param {number|string} timestamp - Unix timestamp in seconds
 * @returns {string} `sha256=<hex digest>`
 */
export function buildWebhookSignatureHeader(payload, secret, timestamp) {
  return `${WEBHOOK_SIGNATURE_PREFIX}${generateWebhookSignature(payload, secret, timestamp)}`;
}

/**
 * Verify incoming webhook signature against payload and secret.
 *
 * Accepts `sha256=<hex>` (preferred) and, during the 30-day deprecation
 * window, legacy `sha1=<hex>` signatures (#1572).
 *
 * @param {object} options
 * @param {string} options.payload - Raw payload string
 * @param {string} options.signature - Received signature (hex, sha256=hex, or sha1=hex)
 * @param {string} options.secret - Webhook secret
 * @param {number|string} options.timestamp - Timestamp sent with webhook
 * @param {number} [options.toleranceSec=300] - Max allowed timestamp drift in seconds
 * @returns {boolean}
 */
export function verifyWebhookSignature({ payload, signature, secret, timestamp, toleranceSec = 300 }) {
  if (!payload || !signature || !secret || !timestamp) return false;

  const nowSec = Math.floor(Date.now() / 1000);
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > toleranceSec) {
    return false;
  }

  let algorithm = WEBHOOK_SIGNATURE_ALGORITHM;
  let cleanSignature = signature;

  if (signature.startsWith(WEBHOOK_SIGNATURE_PREFIX)) {
    cleanSignature = signature.slice(WEBHOOK_SIGNATURE_PREFIX.length);
  } else if (signature.startsWith(LEGACY_WEBHOOK_SIGNATURE_PREFIX)) {
    algorithm = LEGACY_WEBHOOK_SIGNATURE_ALGORITHM;
    cleanSignature = signature.slice(LEGACY_WEBHOOK_SIGNATURE_PREFIX.length);
  }

  const expectedSignature = algorithm === LEGACY_WEBHOOK_SIGNATURE_ALGORITHM
    ? generateLegacyWebhookSignature(payload, secret, timestamp)
    : generateWebhookSignature(payload, secret, timestamp);

  const sigBuf = Buffer.from(cleanSignature, 'hex');
  const expBuf = Buffer.from(expectedSignature, 'hex');

  if (sigBuf.length !== expBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(sigBuf, expBuf);
}

/**
 * Build the deprecation headers sent alongside legacy sha1= deliveries so
 * existing clients are notified during the 30-day migration window (#1572).
 *
 * @returns {object} Header map
 */
export function legacySignatureDeprecationHeaders() {
  return {
    'x-signature-deprecation': `sha1= is deprecated; migrate to ${WEBHOOK_SIGNATURE_PREFIX} within ${LEGACY_SIGNATURE_DEPRECATION_DAYS} days`,
    'x-signature-deprecation-sunset-days': String(LEGACY_SIGNATURE_DEPRECATION_DAYS),
  };
}

/**
 * Webhook Storage helper functions
 */
export function getWebhooksFilePath(config) {
  return path.join(config.dataDir, 'webhooks.json');
}

export function getWebhookLogsFilePath(config) {
  return path.join(config.dataDir, 'webhook-logs.ndjson');
}

export async function readWebhooks(config) {
  const filePath = getWebhooksFilePath(config);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed.webhooks) ? parsed.webhooks : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function writeWebhooks(config, webhooks) {
  await ensureDataDir(config);
  const filePath = getWebhooksFilePath(config);
  await writeAtomic(filePath, JSON.stringify({ webhooks }, null, 2));
}

/**
 * Validate that a webhook URL is an absolute HTTPS URL (#1557).
 *
 * @param {string} url
 * @returns {{ ok: true, url: string } | { ok: false, message: string }}
 */
export function validateWebhookUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') {
    return { ok: false, message: 'Webhook url is required.' };
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, message: 'Webhook url must be a valid absolute URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, message: 'Webhook url must use HTTPS.' };
  }
  return { ok: true, url: parsed.toString() };
}

export async function createWebhookRecord(config, { url, events = ['*'], secret, authToken, description, tenant_id }) {
  const checked = validateWebhookUrl(url);
  if (!checked.ok) {
    const error = new Error(checked.message);
    error.code = 'INVALID_WEBHOOK_URL';
    error.statusCode = 400;
    throw error;
  }
  url = checked.url;
  const webhooks = await readWebhooks(config);
  const webhook = {
    id: `whk_${crypto.randomUUID()}`,
    tenant_id: tenant_id || config.tenantId || 'default',
    url,
    events: Array.isArray(events) && events.length > 0 ? events : ['*'],
    secret: secret || crypto.randomBytes(24).toString('hex'),
    authToken: authToken || null,
    description: description || '',
    active: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  webhooks.push(webhook);
  await writeWebhooks(config, webhooks);
  return webhook;
}

export async function deleteWebhookRecord(config, id) {
  const webhooks = await readWebhooks(config);
  const filtered = webhooks.filter((w) => w.id !== id);
  if (filtered.length === webhooks.length) return false;
  await writeWebhooks(config, filtered);
  return true;
}

export async function getWebhookRecord(config, id) {
  const webhooks = await readWebhooks(config);
  return webhooks.find((w) => w.id === id) || null;
}

export async function appendWebhookLog(config, logEntry) {
  await ensureDataDir(config);
  const filePath = getWebhookLogsFilePath(config);
  const record = {
    timestamp: new Date().toISOString(),
    ...logEntry,
  };
  const line = `${JSON.stringify(record)}\n`;
  await fs.appendFile(filePath, line, 'utf8');
  return record;
}

// `all: true` skips the limit so the caller can paginate the full set (#958).
export async function readWebhookLogs(config, { webhookId = null, limit = 50, all = false } = {}) {
  const filePath = getWebhookLogsFilePath(config);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    const logs = lines
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    let filtered = logs;
    if (webhookId) {
      filtered = filtered.filter((log) => log.webhookId === webhookId);
    }

    filtered.reverse(); // Newest first
    // `limit: null` returns every entry so callers can paginate (#944).
    if (limit === null) return filtered;
    return filtered.slice(0, Math.min(limit, 200));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * In-memory Delivery Queue with exponential backoff retries and concurrency control.
 */
export class WebhookDeliveryService {
  constructor(config, options = {}) {
    this.config = config;
    this.maxRetries = options.maxRetries ?? 4;
    // Fixed retry schedule (#1557): 1m, 5m, 25m after the initial attempt.
    this.retryDelaysMs = options.retryDelaysMs ?? [60_000, 300_000, 1_500_000];
    this.baseDelayMs = options.baseDelayMs ?? 1000;
    this.maxDelayMs = options.maxDelayMs ?? 60000;
    this.concurrency = options.concurrency ?? 5;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.queue = [];
    this.runningCount = 0;
    this.activeTimers = new Set();
  }

  /**
   * Queue a webhook delivery event.
   *
   * @param {string} event - Event name (e.g. 'credential.issued', 'credential.revoked', 'did.created')
   * @param {object} data - Payload data
   * @returns {Promise<void>}
   */
  async trigger(event, data) {
    try {
      const webhooks = await readWebhooks(this.config);
      const matching = webhooks.filter((w) =>
        w.active && (w.events.includes('*') || w.events.includes(event))
      );

      for (const webhook of matching) {
        this.enqueue({
          deliveryId: `del_${crypto.randomUUID()}`,
          webhook,
          event,
          data,
          attempt: 1,
        });
      }
    } catch (error) {
      logger.error({ error: error.message, event }, 'Failed to trigger webhooks');
    }
  }

  /**
   * Enqueue a delivery task.
   */
  enqueue(task) {
    this.queue.push(task);
    this.processQueue();
  }

  /**
   * Process items in the queue with bounded concurrency.
   */
  processQueue() {
    while (this.runningCount < this.concurrency && this.queue.length > 0) {
      const task = this.queue.shift();
      this.runningCount++;
      this.deliver(task)
        .catch((err) => {
          logger.error({ error: err.message, deliveryId: task.deliveryId }, 'Unexpected delivery error');
        })
        .finally(() => {
          this.runningCount--;
          this.processQueue();
        });
    }
  }

  /**
   * Deliver webhook payload with HMAC signature and handle retries with backoff.
   */
  async deliver(task) {
    const { deliveryId, webhook, event, data, attempt } = task;
    const timestamp = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify({
      id: deliveryId,
      event,
      timestamp,
      data,
    });

    const signatureHeader = buildWebhookSignatureHeader(payload, webhook.secret, timestamp);
    const headers = {
      'content-type': 'application/json',
      'user-agent': 'Soroban-Identity-Webhook/1.0',
      'x-webhook-id': webhook.id,
      'x-webhook-event': event,
      'x-webhook-delivery': deliveryId,
      'x-webhook-timestamp': String(timestamp),
      'x-webhook-signature': signatureHeader,
      ...correlationHeaders(),
    };

    // Notify clients still relying on legacy sha1= signatures (#1572).
    if (signatureHeader.startsWith(LEGACY_WEBHOOK_SIGNATURE_PREFIX)) {
      Object.assign(headers, legacySignatureDeprecationHeaders());
    }

    if (webhook.authToken) {
      headers.authorization = `Bearer ${webhook.authToken}`;
    }

    const startTime = Date.now();
    let statusCode = 0;
    let success = false;
    let errorMessage = null;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      const response = await fetch(webhook.url, {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal,
      });
      clearTimeout(timer);

      statusCode = response.status;
      success = response.ok;
      if (!success) {
        errorMessage = `HTTP status ${statusCode}`;
      }
    } catch (err) {
      errorMessage = err.name === 'AbortError' ? 'Request timed out' : err.message;
    }

    const durationMs = Date.now() - startTime;

    // Log the attempt
    await appendWebhookLog(this.config, {
      deliveryId,
      webhookId: webhook.id,
      url: webhook.url,
      event,
      statusCode,
      success,
      attempt,
      durationMs,
      error: errorMessage,
    });

    // Schedule retry using the fixed 1m / 5m / 25m schedule (#1557).
    const scheduledDelay = this.retryDelaysMs[attempt - 1];
    if (!success && scheduledDelay !== undefined) {
      const backoffDelay = scheduledDelay;
      // eslint-disable-next-line no-unused-vars

      logger.warn({
        deliveryId,
        webhookId: webhook.id,
        attempt,
        nextAttempt: attempt + 1,
        backoffDelayMs: backoffDelay,
        error: errorMessage,
      }, 'Webhook delivery failed, scheduling retry');

      const retryTimer = setTimeout(() => {
        this.activeTimers.delete(retryTimer);
        this.enqueue({
          ...task,
          attempt: attempt + 1,
        });
      }, backoffDelay);

      this.activeTimers.add(retryTimer);
    } else if (!success) {
      logger.error({
        deliveryId,
        webhookId: webhook.id,
        totalAttempts: attempt,
        error: errorMessage,
      }, 'Webhook delivery permanently failed');
    }

    return { deliveryId, success, statusCode, durationMs, error: errorMessage };
  }

  /**
   * Send a test ping payload immediately and wait for response.
   */
  async deliverTest(webhook) {
    const deliveryId = `test_${crypto.randomUUID()}`;
    const timestamp = Math.floor(Date.now() / 1000);
    const event = 'test.ping';
    const payload = JSON.stringify({
      id: deliveryId,
      event,
      timestamp,
      data: {
        message: 'This is a test notification from Soroban Identity Webhook System',
        webhookId: webhook.id,
      },
    });

    const signatureHeader = buildWebhookSignatureHeader(payload, webhook.secret, timestamp);
    const headers = {
      'content-type': 'application/json',
      'user-agent': 'Soroban-Identity-Webhook/1.0',
      'x-webhook-id': webhook.id,
      'x-webhook-event': event,
      'x-webhook-delivery': deliveryId,
      'x-webhook-timestamp': String(timestamp),
      'x-webhook-signature': signatureHeader,
      ...correlationHeaders(),
    };

    // Notify clients still relying on legacy sha1= signatures (#1572).
    if (signatureHeader.startsWith(LEGACY_WEBHOOK_SIGNATURE_PREFIX)) {
      Object.assign(headers, legacySignatureDeprecationHeaders());
    }

    if (webhook.authToken) {
      headers.authorization = `Bearer ${webhook.authToken}`;
    }

    const startTime = Date.now();
    let statusCode = 0;
    let success = false;
    let errorMessage = null;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      const response = await fetch(webhook.url, {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal,
      });
      clearTimeout(timer);

      statusCode = response.status;
      success = response.ok;
      if (!success) errorMessage = `HTTP status ${statusCode}`;
    } catch (err) {
      errorMessage = err.name === 'AbortError' ? 'Request timed out' : err.message;
    }

    const durationMs = Date.now() - startTime;

    await appendWebhookLog(this.config, {
      deliveryId,
      webhookId: webhook.id,
      url: webhook.url,
      event,
      statusCode,
      success,
      attempt: 1,
      durationMs,
      error: errorMessage,
    });

    return {
      deliveryId,
      success,
      statusCode,
      durationMs,
      error: errorMessage,
    };
  }

  /**
   * Clear active timers on shutdown.
   */
  drain() {
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    this.queue = [];
  }
}
