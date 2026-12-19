import { createHmac, timingSafeEqual } from 'node:crypto';

export const WEBHOOK_SIGNATURE_HEADER = 'X-Signature';
export const WEBHOOK_TIMESTAMP_HEADER = 'X-Signature-Timestamp';
export const WEBHOOK_KEY_ID_HEADER = 'X-Signature-Key-Id';
export const WEBHOOK_SIGNATURE_DEPRECATION_HEADER = 'X-Signature-Deprecation';

export const WEBHOOK_SIGNATURE_ALGORITHM = 'sha256';
export const LEGACY_WEBHOOK_SIGNATURE_ALGORITHM = 'sha1';
export const LEGACY_SIGNATURE_DEPRECATION_DAYS = 30;
export const LEGACY_SIGNATURE_DEPRECATION_MS = LEGACY_SIGNATURE_DEPRECATION_DAYS * 24 * 60 * 60 * 1000;

export function normalizeWebhookPayload(payload) {
  if (typeof payload === 'string') return payload;
  if (Buffer.isBuffer(payload)) return payload.toString('utf8');
  return JSON.stringify(payload ?? {});
}

export function generateWebhookSignature({ payload, secret, timestamp, algorithm = WEBHOOK_SIGNATURE_ALGORITHM } = {}) {
  const now = timestamp ?? Math.floor(Date.now() / 1000);
  const normalized = normalizeWebhookPayload(payload);
  const signed = `${now}.${normalized}`;
  return createHmac(algorithm, secret).update(signed).digest('hex');
}

export function isLegacySignatureDeprecated(now = Date.now()) {
  return now < LEGACY_SIGNATURE_DEPRECATION_MS;
}

export function signWebhookRequest({ payload, secret, keyId = 'default', timestamp, algorithm = WEBHOOK_SIGNATURE_ALGORITHM } = {}) {
  const now = timestamp ?? Math.floor(Date.now() / 1000);
  const signature = generateWebhookSignature({ payload, secret, timestamp: now, algorithm });
  const headers = {
    [WEBHOOK_SIGNATURE_HEADER]: `${algorithm}=${signature}`,
    [WEBHOOK_TIMESTAMP_HEADER]: String(now),
    [WEBHOOK_KEY_ID_HEADER]: keyId,
  };

  if (algorithm === LEGACY_WEBHOOK_SIGNATURE_ALGORITHM && isLegacySignatureDeprecated()) {
    headers[WEBHOOK_SIGNATURE_DEPRECATION_HEADER] =
      `sha1 signatures are deprecated and will be removed after ${LEGACY_SIGNATURE_DEPRECATION_DAYS} days; use sha256`;
  }

  return headers;
}

export function verifyWebhookSignature({
  payload,
  secret,
  signature,
  timestamp,
  toleranceSec = 300,
  allowLegacySha1 = true,
} = {}) {
  if (!signature || !secret) return false;

  const ts = Number(timestamp);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > toleranceSec) {
    return false;
  }

  const trimmed = String(signature).trim();
  const match = /^(sha256|sha1)=(.+)$/i.exec(trimmed);
  const algorithm = match ? match[1].toLowerCase() : WEBHOOK_SIGNATURE_ALGORITHM;
  const provided = (match ? match[2] : trimmed).trim();

  if (algorithm === LEGACY_WEBHOOK_SIGNATURE_ALGORITHM) {
    if (!allowLegacySha1 || !isLegacySignatureDeprecated()) {
      return false;
    }
  } else if (algorithm !== WEBHOOK_SIGNATURE_ALGORITHM) {
    return false;
  }

  const expected = generateWebhookSignature({ payload, secret, timestamp: ts, algorithm });
  const expectedBuffer = Buffer.from(expected, 'hex');
  const providedBuffer = Buffer.from(provided, 'hex');

  if (expectedBuffer.length !== providedBuffer.length) {
    return false;
  }

  return timingSafeEqual(expectedBuffer, providedBuffer);
}

export default {
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WEBHOOK_KEY_ID_HEADER,
  WEBHOOK_SIGNATURE_DEPRECATION_HEADER,
  WEBHOOK_SIGNATURE_ALGORITHM,
  LEGACY_WEBHOOK_SIGNATURE_ALGORITHM,
  LEGACY_SIGNATURE_DEPRECATION_DAYS,
  LEGACY_SIGNATURE_DEPRECATION_MS,
  generateWebhookSignature,
  isLegacySignatureDeprecated,
  signWebhookRequest,
  verifyWebhookSignature,
};
