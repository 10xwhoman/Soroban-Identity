import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import { writeAtomic, recoverOrphanedFile, ensureDataDir } from './storage.js';
import { logger } from './logger.js';

/**
 * Hash raw API key using SHA-256 for secure storage at rest.
 * @param {string} rawKey 
 * @returns {string} 64-character lowercase hex SHA-256 hash
 */
export function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

const DEFAULT_TRUSTED_QUOTA = { requestsPerMinute: 600, requestsPerDay: 100_000 };
const DEFAULT_STANDARD_QUOTA = { requestsPerMinute: 60, requestsPerDay: 10_000 };

/**
 * Normalize a per-key quota object into positive integer limits.
 * @param {object|null} quota
 * @param {boolean} trustedIssuer
 * @returns {{requestsPerMinute: number, requestsPerDay: number}}
 */
export function normalizeQuota(quota, trustedIssuer = false) {
  const defaults = trustedIssuer ? DEFAULT_TRUSTED_QUOTA : DEFAULT_STANDARD_QUOTA;
  const src = quota && typeof quota === 'object' ? quota : {};
  const perMinute = Number(src.requestsPerMinute);
  const perDay = Number(src.requestsPerDay);
  return {
    requestsPerMinute: Number.isFinite(perMinute) && perMinute > 0
      ? Math.floor(perMinute)
      : defaults.requestsPerMinute,
    requestsPerDay: Number.isFinite(perDay) && perDay > 0
      ? Math.floor(perDay)
      : defaults.requestsPerDay,
  };
}

export class ApiKeyService {
  constructor(config = {}) {
    this.config = config;
    this.storePath = config.apiKeyStorePath
      ? path.resolve(config.apiKeyStorePath)
      : path.join(config.dataDir || path.resolve(process.cwd(), 'data'), 'api-keys.json');
    this.keys = new Map();
    this.byHash = new Map();
    this.graceKeys = new Map();
    this.loaded = false;
    // Bumped whenever quota/tier configuration changes so that consumers
    // (e.g. the rate-limit middleware) can invalidate cached quota state
    // without restarting the server.
    this.configVersion = 0;
  }

  async load() {
    try {
      await fs.mkdir(path.dirname(this.storePath), { recursive: true });
      await recoverOrphanedFile(this.storePath);
      const raw = await fs.readFile(this.storePath, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed.keys) ? parsed.keys : [];
      this.keys.clear();
      this.byHash.clear();
      this.graceKeys.clear();
      for (const record of list) {
        this.keys.set(record.id, record);
        if (record.hashedKey) {
          this.byHash.set(record.hashedKey, record.id);
        }
      }
      const graceList = Array.isArray(parsed.graceKeys) ? parsed.graceKeys : [];
      const now = Date.now();
      for (const entry of graceList) {
        if (entry && entry.hashedKey && entry.id && entry.expiresAt > now) {
          this.graceKeys.set(entry.hashedKey, { id: entry.id, expiresAt: entry.expiresAt });
        }
      }
      this.loaded = true;
    } catch (err) {
      if (err.code === 'ENOENT') {
        this.keys.clear();
        this.byHash.clear();
        this.graceKeys.clear();
        this.loaded = true;
        return;
      }
      logger.warn({ error: err.message, path: this.storePath }, 'Could not read API keys store file');
      this.loaded = true;
    }
  }

  async persist() {
    try {
      await fs.mkdir(path.dirname(this.storePath), { recursive: true });
      const now = Date.now();
      const graceKeys = Array.from(this.graceKeys.entries())
        .filter(([, entry]) => entry.expiresAt > now)
        .map(([hashedKey, entry]) => ({ hashedKey, id: entry.id, expiresAt: entry.expiresAt }));
      const payload = JSON.stringify({ keys: Array.from(this.keys.values()), graceKeys }, null, 2);
      await writeAtomic(this.storePath, payload);
    } catch (err) {
      logger.error({ error: err.message, path: this.storePath }, 'Failed to persist API keys store');
      throw err;
    }
  }

  /**
   * Issue a new API key with configurable permissions, tier, and expiration.
   */
  async issueKey({ name = 'default', owner = 'system', scopes = ['credentials:read'], tier = 'free', expiresInDays = null, rateLimit = null, trustedIssuer = false, quota = null } = {}) {
    if (!this.loaded) await this.load();

    const id = `key_${crypto.randomBytes(8).toString('hex')}`;
    const rawSecret = crypto.randomBytes(32).toString('hex');
    const rawKey = `sk_${rawSecret}`;
    const hashedKey = hashApiKey(rawKey);
    // The signing secret is stored in the clear, unlike the API key itself:
    // verifying an HMAC requires recomputing it, which a hash cannot do. It is
    // a distinct value from the API key so that leaking one does not surrender
    // the other, and it is returned to the caller only at issue and rotation.
    const signingSecret = `ss_${crypto.randomBytes(32).toString('hex')}`;
    const now = Date.now();
    const expiresAt = expiresInDays ? now + expiresInDays * 24 * 60 * 60 * 1000 : null;

    const tierLimits = { free: { maxRequests: 60, windowMs: 60_000 }, pro: { maxRequests: 300, windowMs: 60_000 }, enterprise: { maxRequests: 1200, windowMs: 60_000 } };
    const defaults = tierLimits[String(tier).toLowerCase()] ?? tierLimits.free;
    const configuredRateLimit = rateLimit && typeof rateLimit === 'object' ? {
      maxRequests: Math.max(1, Math.floor(Number(rateLimit.maxRequests) || defaults.maxRequests)),
      windowMs: Math.max(1_000, Math.floor(Number(rateLimit.windowMs) || defaults.windowMs)),
    } : defaults;

    const normalizedTier = String(tier || 'free').toLowerCase();
    const isTrustedIssuer = Boolean(trustedIssuer) || normalizedTier === 'trusted_issuer';
    const normalizedQuota = normalizeQuota(quota, isTrustedIssuer);

    const record = {
      id,
      name,
      owner,
      keyPrefix: rawKey.slice(0, 7) + '...',
      hashedKey,
      signingSecret,
      scopes: Array.isArray(scopes) ? scopes : [scopes],
      tier: normalizedTier,
      trustedIssuer: isTrustedIssuer,
      rateLimit: configuredRateLimit,
      quota: normalizedQuota,
      usage: { total: 0, since: now },
      status: 'active',
      createdAt: now,
      expiresAt,
      lastUsedAt: null,
    };

    this.keys.set(id, record);
    this.byHash.set(hashedKey, id);
    this.configVersion += 1;
    await this.persist();

    return {
      apiKey: rawKey,
      signingSecret,
      id,
      name,
      owner,
      keyPrefix: record.keyPrefix,
      scopes: record.scopes,
      tier: record.tier,
      trustedIssuer: record.trustedIssuer,
      rateLimit: record.rateLimit,
      quota: record.quota,
      status: record.status,
      createdAt: new Date(now).toISOString(),
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    };
  }

  /**
   * Validate a raw API key and return the full key record (including tier and
   * quota) for the rate-limit middleware. Revoked, expired and unknown keys
   * yield null.
   *
   * @param {string} rawKey
   * @returns {Promise<object|null>}
   */
  async lookupKey(rawKey) {
    const record = await this.validateKey(rawKey);
    if (!record) return null;
    if (record.status !== 'active') return null;
    return record;
  }

  /**
   * Admin: update the per-key quota (requests/min and requests/day) and/or the
   * trusted-issuer flag. Changes are persisted immediately and take effect for
   * subsequent requests without restarting the server.
   *
   * @param {string} id
   * @param {{ requestsPerMinute?: number, requestsPerDay?: number, trustedIssuer?: boolean }} quota
   * @returns {Promise<object|null>} updated key metadata, or null if unknown
   */
  async updateQuota(id, quota = {}) {
    if (!this.loaded) await this.load();
    const record = this.keys.get(id);
    if (!record) return null;

    const nextTrusted = quota.trustedIssuer === undefined
      ? Boolean(record.trustedIssuer)
      : Boolean(quota.trustedIssuer);
    const base = record.quota ?? normalizeQuota(null, nextTrusted);
    const merged = {
      requestsPerMinute: quota.requestsPerMinute === undefined ? base.requestsPerMinute : quota.requestsPerMinute,
      requestsPerDay: quota.requestsPerDay === undefined ? base.requestsPerDay : quota.requestsPerDay,
    };

    record.trustedIssuer = nextTrusted;
    record.quota = normalizeQuota(merged, nextTrusted);
    record.quotaUpdatedAt = Date.now();
    this.configVersion += 1;
    await this.persist();

    return this.getKey(id);
  }

  /**
   * Validate raw API key, verify active status and expiration, and touch lastUsedAt.
   */
  async validateKey(rawKey) {
    if (!rawKey || typeof rawKey !== 'string') return null;
    if (!this.loaded) await this.load();

    const hashed = hashApiKey(rawKey);
    const now = Date.now();
    let keyId = this.byHash.get(hashed);
    let viaGrace = false;
    if (!keyId) {
      // Purge expired grace entries lazily
      for (const [graceHash, entry] of this.graceKeys.entries()) {
        if (entry.expiresAt <= now) {
          this.graceKeys.delete(graceHash);
        }
      }
      const graceEntry = this.graceKeys.get(hashed);
      if (graceEntry && graceEntry.expiresAt > now) {
        keyId = graceEntry.id;
        viaGrace = true;
      }
    }
    if (!keyId) {
      // Dummy constant-time comparison to protect against side-channels
      crypto.timingSafeEqual(Buffer.alloc(32), Buffer.alloc(32));
      return null;
    }

    const record = this.keys.get(keyId);
    if (!record) return null;

    if (!viaGrace && record.status !== 'active') {
      return null;
    }

    if (record.expiresAt && record.expiresAt < now) {
      return null;
    }

    // Touch last used timestamp
    record.lastUsedAt = now;
    // Debounced persist or fire-and-forget
    this.persist().catch((err) => logger.warn({ error: err.message }, 'Failed to persist lastUsedAt'));

    return record;
  }

  /**
   * List metadata for all keys (secrets excluded).
   */
  async listKeys() {
    if (!this.loaded) await this.load();
    return Array.from(this.keys.values()).map(({ hashedKey, signingSecret, ...rest }) => ({
      ...rest,
      // Presence is useful to an operator; the value never leaves the server
      // after the one response that issued or rotated it.
      hasSigningSecret: Boolean(signingSecret),
      createdAt: new Date(rest.createdAt).toISOString(),
      expiresAt: rest.expiresAt ? new Date(rest.expiresAt).toISOString() : null,
      lastUsedAt: rest.lastUsedAt ? new Date(rest.lastUsedAt).toISOString() : null,
    }));
  }

  /**
   * Get metadata for a specific key.
   */
  async getKey(id) {
    if (!this.loaded) await this.load();
    const record = this.keys.get(id);
    if (!record) return null;
    const { hashedKey, signingSecret, ...rest } = record;
    return {
      ...rest,
      hasSigningSecret: Boolean(signingSecret),
      createdAt: new Date(rest.createdAt).toISOString(),
      expiresAt: rest.expiresAt ? new Date(rest.expiresAt).toISOString() : null,
      lastUsedAt: rest.lastUsedAt ? new Date(rest.lastUsedAt).toISOString() : null,
    };
  }

  /**
   * Look up the signing secret for a key.
   *
   * Deliberately separate from `getKey`, which is what the admin endpoints
   * serialize into responses — the secret must never ride along with metadata
   * by accident.
   *
   * @param {string} id
   * @returns {Promise<string|null>}
   */
  async getSigningSecret(id) {
    if (!this.loaded) await this.load();
    const record = this.keys.get(id);
    if (!record || record.status !== 'active') return null;
    return record.signingSecret ?? null;
  }

  /** Return the configured per-key rate limit and rolling usage counters. */
  async getUsage(id, now = Date.now()) {
    if (!this.loaded) await this.load();
    const record = this.keys.get(id);
    if (!record) return null;
    const rateLimit = record.rateLimit ?? { maxRequests: 60, windowMs: 60_000 };
    const windowMs = rateLimit.windowMs;
    const usage = record.usage ?? { total: 0, since: now };
    if (now - usage.since >= windowMs) {
      usage.total = 0;
      usage.since = now;
    }
    record.usage = usage;
    return { id, tier: record.tier, rateLimit, used: usage.total, remaining: Math.max(0, rateLimit.maxRequests - usage.total), resetAt: usage.since + windowMs };
  }

  /** Consume one request from the key's enterprise/tier budget. */
  async consumeUsage(id, now = Date.now()) {
    const usage = await this.getUsage(id, now);
    if (!usage) return { allowed: false, reason: 'unknown_key' };
    if (usage.used >= usage.rateLimit.maxRequests) return { ...usage, allowed: false };
    const record = this.keys.get(id);
    record.usage.total += 1;
    this.persist().catch(() => {});
    return { ...(await this.getUsage(id, now)), allowed: true };
  }

  /**
   * Revoke an API key.
   */
  async revokeKey(id) {
    if (!this.loaded) await this.load();
    const record = this.keys.get(id);
    if (!record) return false;

    record.status = 'revoked';
    record.revokedAt = Date.now();
    this.configVersion += 1;
    this.byHash.delete(record.hashedKey);
    for (const [graceHash, entry] of this.graceKeys.entries()) {
      if (entry.id === id) {
        this.graceKeys.delete(graceHash);
      }
    }
    await this.persist();
    return true;
  }

  /**
   * Delete an API key completely.
   */
  async deleteKey(id) {
    if (!this.loaded) await this.load();
    const record = this.keys.get(id);
    if (!record) return false;

    this.byHash.delete(record.hashedKey);
    for (const [graceHash, entry] of this.graceKeys.entries()) {
      if (entry.id === id) {
        this.graceKeys.delete(graceHash);
      }
    }
    this.keys.delete(id);
    this.configVersion += 1;
    await this.persist();
    return true;
  }

  /**
   * Rotate an API key, issuing a new secret and invalidating the previous one.
   */
  async rotateKey(id, { expiresInDays = null } = {}) {
    if (!this.loaded) await this.load();
    const record = this.keys.get(id);
    if (!record) return null;

    const now = Date.now();
    const previousHashedKey = record.hashedKey;
    // Remove old hash mapping, but keep the previous key valid for a short
    // grace period so in-flight requests using it are not rejected mid-flight.
    this.byHash.delete(previousHashedKey);
    if (previousHashedKey) {
      this.graceKeys.set(previousHashedKey, {
        id: record.id,
        expiresAt: now + 60_000,
      });
    }

    const rawSecret = crypto.randomBytes(32).toString('hex');
    const newRawKey = `sk_${rawSecret}`;
    const newHashedKey = hashApiKey(newRawKey);
    // Rotation replaces the signing secret too. Leaving the old one in place
    // would mean a rotation prompted by a suspected leak still honoured
    // signatures made with the compromised material.
    const newSigningSecret = `ss_${crypto.randomBytes(32).toString('hex')}`;
    const expiresAt = expiresInDays ? now + expiresInDays * 24 * 60 * 60 * 1000 : record.expiresAt;

    record.signingSecret = newSigningSecret;
    record.hashedKey = newHashedKey;
    record.keyPrefix = newRawKey.slice(0, 7) + '...';
    record.status = 'active';
    record.rotatedAt = now;
    record.expiresAt = expiresAt;

    this.byHash.set(newHashedKey, id);
    await this.persist();

    return {
      apiKey: newRawKey,
      signingSecret: newSigningSecret,
      id: record.id,
      name: record.name,
      owner: record.owner,
      keyPrefix: record.keyPrefix,
      scopes: record.scopes,
      tier: record.tier,
      status: record.status,
      rotatedAt: new Date(now).toISOString(),
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    };
  }
}
