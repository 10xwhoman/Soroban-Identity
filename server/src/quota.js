import { logger } from './logger.js';
import { renderQuotaSubject, renderQuotaBody } from './email.js';

const ONE_MINUTE_MS = 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_REQUESTS_PER_MINUTE = 60;
const DEFAULT_REQUESTS_PER_DAY = 10_000;

/**
 * API Quota Tracking (#748)
 *
 * Deliberately independent of the tiered rate limiter (rate-limiter.js):
 * rate limiting protects the server from bursts on a rolling per-minute
 * window, while quotas are a billing concern measured against calendar
 * day/month boundaries. A client can be well under its rate limit and still
 * be over quota, or vice versa, so the two checks are kept as separate
 * budgets that a request must satisfy independently.
 */

export const QUOTA_TIERS = {
  free: { name: 'free', dailyLimit: 1_000, monthlyLimit: 20_000 },
  pro: { name: 'pro', dailyLimit: 20_000, monthlyLimit: 400_000 },
  enterprise: { name: 'enterprise', dailyLimit: 200_000, monthlyLimit: 4_000_000 },
};

/** Fractions of a period's limit that trigger a usage notification. */
export const QUOTA_WARNING_THRESHOLDS = [0.8, 1.0];

function startOfNextUtcDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1));
}

function startOfNextUtcMonth(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

export class QuotaTracker {
  /**
   * @param {object} [options]
   * @param {Record<string,{name:string,dailyLimit:number,monthlyLimit:number}>} [options.tiers]
   * @param {() => number} [options.now] - Injectable clock for tests
   * @param {'block'|'allow'} [options.overageMode] - Whether a request over
   *   quota is rejected outright ('block') or allowed through flagged as
   *   overage ('allow'), e.g. for a tier billed for overage rather than
   *   capped by it.
   * @param {(info: object) => void|Promise<void>} [options.onThreshold] -
   *   Called (fire-and-forget from the tracker's perspective) the first time
   *   a period's usage crosses 80% or 100% of its limit.
   * @param {number} [options.maxBuckets] - Upper bound on tracked clients,
   *   mirroring TieredRateLimiter's bucket cap so an unbounded stream of
   *   distinct clients cannot grow memory without limit.
   * @param {Record<string,{tier?:string,dailyLimit?:number,monthlyLimit?:number,overageMode?:'block'|'allow'}>}
   *   [options.tenantOverrides] - Per-tenant budget overrides keyed by tenant
   *   id. A tenant may be pinned to a different tier and/or given explicit
   *   daily/monthly limits and overage mode, so each tenant's quotas are
   *   enforced independently of the default per-key/IP behaviour.
   */
  constructor(options = {}) {
    this.tiers = options.tiers ?? QUOTA_TIERS;
    this.now = options.now ?? (() => Date.now());
    this.overageMode = options.overageMode === 'allow' ? 'allow' : 'block';
    this.onThreshold = options.onThreshold ?? null;
    this.maxBuckets = options.maxBuckets ?? 10_000;
    this.tenantOverrides = options.tenantOverrides ?? {};
    this.clients = new Map();
  }

  /** Resolve the tenant id from the request context, if any. */
  resolveTenant(req) {
    const tenant =
      req.tenantId ??
      req.tenant?.id ??
      req.auth?.tenantId ??
      req.auth?.apiKey?.tenantId ??
      req.headers?.['x-tenant-id'] ??
      null;
    return tenant ? String(tenant) : null;
  }

  /** Look up the per-tenant override record, if one is configured. */
  getTenantOverride(tenantId) {
    if (!tenantId) return null;
    return this.tenantOverrides[tenantId] ?? null;
  }

  /**
   * Resolve the effective tier for a request, applying any tenant override
   * before falling back to the existing per-request/per-key resolution.
   */
  resolveTier(req) {
    const override = this.getTenantOverride(this.resolveTenant(req));
    if (override?.tier && this.tiers[override.tier.toLowerCase()]) {
      return override.tier.toLowerCase();
    }
    if (req.userTier && this.tiers[req.userTier.toLowerCase()]) {
      return req.userTier.toLowerCase();
    }
    if (req.auth?.apiKey?.tier && this.tiers[req.auth.apiKey.tier.toLowerCase()]) {
      return req.auth.apiKey.tier.toLowerCase();
    }
    const headerTier = req.headers?.['x-user-tier']?.toLowerCase();
    if (headerTier && this.tiers[headerTier]) return headerTier;
    return 'free';
  }

  /**
   * Resolve the effective limits for a request, layering any tenant override
   * (explicit daily/monthly limits and overage mode) on top of the tier
   * defaults. Without a tenant override this is exactly the tier record, so
   * the default per-key/IP behaviour is unchanged.
   */
  resolveLimits(req, tierName) {
    const tier = this.tiers[tierName] ?? this.tiers.free;
    const override = this.getTenantOverride(this.resolveTenant(req));
    if (!override) return { tier, overageMode: this.overageMode };
    return {
      tier: {
        name: tier.name,
        dailyLimit: override.dailyLimit ?? tier.dailyLimit,
        monthlyLimit: override.monthlyLimit ?? tier.monthlyLimit,
      },
      overageMode: override.overageMode === 'allow' ? 'allow'
        : override.overageMode === 'block' ? 'block'
        : this.overageMode,
    };
  }

  getClientKey(req) {
    const tenantId = this.resolveTenant(req);
    if (tenantId) return `tenant:${tenantId}`;
    if (req.apiKeyId) return `key:${req.apiKeyId}`;
    if (req.auth?.apiKey?.id) return `key:${req.auth.apiKey.id}`;
    const forwarded = req.headers?.['x-forwarded-for'];
    const ip = forwarded ? forwarded.split(',')[0].trim() : (req.socket?.remoteAddress || 'unknown');
    return `ip:${ip}`;
  }

  /**
   * Fetch (creating if absent) a client's counter state, rolling each period
   * over to zero if its calendar boundary has passed. Rolling over lazily on
   * access — rather than on a timer — is the same "reset schedule" strategy
   * TieredRateLimiter uses for its windows: no background job is needed for
   * correctness, only the opportunistic eviction below for memory hygiene.
   */
  getOrInitState(key, tierName, now) {
    let state = this.clients.get(key);
    const nowDate = new Date(now);
    if (!state) {
      if (this.clients.size >= this.maxBuckets) this.evictExpired(now);
      state = {
        tier: tierName,
        dailyCount: 0,
        dailyResetAt: startOfNextUtcDay(nowDate).getTime(),
        monthlyCount: 0,
        monthlyResetAt: startOfNextUtcMonth(nowDate).getTime(),
        notifiedDaily: new Set(),
        notifiedMonthly: new Set(),
      };
      this.clients.set(key, state);
    }
    if (now >= state.dailyResetAt) {
      state.dailyCount = 0;
      state.dailyResetAt = startOfNextUtcDay(nowDate).getTime();
      state.notifiedDaily = new Set();
    }
    if (now >= state.monthlyResetAt) {
      state.monthlyCount = 0;
      state.monthlyResetAt = startOfNextUtcMonth(nowDate).getTime();
      state.notifiedMonthly = new Set();
    }
    state.tier = tierName;
    return state;
  }

  /** Drop buckets whose monthly window rolled over more than a day ago. */
  evictExpired(now = this.now()) {
    let evicted = 0;
    for (const [key, state] of this.clients) {
      if (now >= state.monthlyResetAt + ONE_DAY_MS) {
        this.clients.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  describe(state, tier) {
    return {
      tier: state.tier,
      daily: {
        limit: tier.dailyLimit,
        used: state.dailyCount,
        remaining: Math.max(0, tier.dailyLimit - state.dailyCount),
        resetAt: Math.ceil(state.dailyResetAt / 1000),
      },
      monthly: {
        limit: tier.monthlyLimit,
        used: state.monthlyCount,
        remaining: Math.max(0, tier.monthlyLimit - state.monthlyCount),
        resetAt: Math.ceil(state.monthlyResetAt / 1000),
      },
    };
  }

  /** Read current usage without consuming a unit of quota. */
  peek(req) {
    const tierName = this.resolveTier(req);
    const { tier } = this.resolveLimits(req, tierName);
    const key = this.getClientKey(req);
    const state = this.getOrInitState(key, tierName, this.now());
    return this.describe(state, tier);
  }

  /**
   * Consume one unit of quota for this request.
   *
   * @returns {{allowed:boolean, overage:boolean, scope:'daily'|'monthly'|null, tier:string, daily:object, monthly:object}}
   */
  consume(req) {
    const tierName = this.resolveTier(req);
    const { tier, overageMode } = this.resolveLimits(req, tierName);
    const key = this.getClientKey(req);
    const apiKeyId = req.apiKeyId ?? req.auth?.apiKey?.id ?? null;
    const now = this.now();
    const state = this.getOrInitState(key, tierName, now);

    const wouldExceedDaily = state.dailyCount + 1 > tier.dailyLimit;
    const wouldExceedMonthly = state.monthlyCount + 1 > tier.monthlyLimit;
    const overage = wouldExceedDaily || wouldExceedMonthly;
    const blocked = overage && overageMode === 'block';

    if (!blocked) {
      state.dailyCount += 1;
      state.monthlyCount += 1;
    }

    this.checkThresholds({ key, apiKeyId, state, tier });

    return {
      allowed: !blocked,
      overage,
      scope: overage ? (wouldExceedDaily ? 'daily' : 'monthly') : null,
      ...this.describe(state, tier),
    };
  }

  /** Fire the threshold callback (once per period per threshold) at 80%/100% usage. */
  checkThresholds({ key, apiKeyId, state, tier }) {
    if (!this.onThreshold) return;

    const periods = [
      ['daily', state.dailyCount, tier.dailyLimit, state.notifiedDaily],
      ['monthly', state.monthlyCount, tier.monthlyLimit, state.notifiedMonthly],
    ];

    for (const [period, used, limit, notified] of periods) {
      if (limit <= 0) continue;
      const fraction = used / limit;
      for (const threshold of QUOTA_WARNING_THRESHOLDS) {
        if (fraction < threshold || notified.has(threshold)) continue;
        notified.add(threshold);
        try {
          const result = this.onThreshold({ key, apiKeyId, tier: state.tier, period, threshold, used, limit });
          if (result && typeof result.then === 'function') {
            result.catch((error) =>
              logger.error({ error: error.message, key, period, threshold }, 'Quota threshold callback rejected'),
            );
          }
        } catch (error) {
          logger.error({ error: error.message, key, period, threshold }, 'Quota threshold callback failed');
        }
      }
    }
  }

  reset() {
    this.clients.clear();
  }

  getStats() {
    return {
      buckets: this.clients.size,
      overageMode: this.overageMode,
      tenants: Object.keys(this.tenantOverrides).length,
    };
  }
}

/**
 * Pick whichever period (daily or monthly) is proportionally closer to
 * exhaustion, so the headers a client sees reflect the budget that will
 * actually stop it first — the same rationale TieredRateLimiter uses to pick
 * between its endpoint and tier budgets.
 */
export function pickQuotaBinding(usage) {
  const dailyFraction = usage.daily.limit > 0 ? usage.daily.remaining / usage.daily.limit : 1;
  const monthlyFraction = usage.monthly.limit > 0 ? usage.monthly.remaining / usage.monthly.limit : 1;
  return dailyFraction <= monthlyFraction
    ? { period: 'daily', ...usage.daily }
    : { period: 'monthly', ...usage.monthly };
}

/**
 * Resolve a notification recipient for an API key and deliver the
 * 80%/100% quota email. Best-effort: a missing transport, key record, or
 * recipient address is a silent no-op rather than a failure.
 */
export async function notifyQuotaThresholdOwner({ config, apiKeyService, emailTransport, apiKeyId, tier, period, threshold, used, limit }) {
  if (!emailTransport?.enabled || !apiKeyService || !apiKeyId) return;

  const record = await apiKeyService.getKey(apiKeyId);
  const recipient = (record?.owner && record.owner.includes('@')) ? record.owner : (config.notificationEmail || null);
  if (!recipient) return;

  const subject = renderQuotaSubject({ tier, period, threshold });
  const { text, html } = renderQuotaBody({ tier, period, threshold, used, limit });

  try {
    await emailTransport.send({ to: recipient, subject, text, html });
    logger.info({ apiKeyId, tier, period, threshold, recipient }, 'Quota threshold notification delivered');
  } catch (error) {
    logger.error({ apiKeyId, tier, period, threshold, error: error.message }, 'Quota threshold notification failed');
  }
}

/**
 * Per-API-key quota configuration (#1564)
 *
 * Trusted enterprise issuers bypass the per-IP rate limiter and are instead
 * governed by a quota stored on their API key record. The admin-facing
 * methods persist the new limits and invalidate the in-memory cache so a
 * change takes effect on the next request without restarting the server.
 */
export class ApiKeyQuotaConfig {
  /**
   * @param {object} options
   * @param {{ getKey: (id: string) => Promise<object|null>, updateKey?: (id: string, patch: object) => Promise<object> }} options.apiKeyService
   * @param {() => number} [options.now]
   */
  constructor({ apiKeyService, now = () => Date.now() } = {}) {
    this.apiKeyService = apiKeyService;
    this.now = now;
    this.cache = new Map();
  }

  /** Normalise a stored quota record, falling back to defaults. */
  static normalize(record) {
    const requestsPerMinute = Number.isFinite(record?.requestsPerMinute) && record.requestsPerMinute > 0
      ? Math.floor(record.requestsPerMinute)
      : DEFAULT_REQUESTS_PER_MINUTE;
    const requestsPerDay = Number.isFinite(record?.requestsPerDay) && record.requestsPerDay > 0
      ? Math.floor(record.requestsPerDay)
      : DEFAULT_REQUESTS_PER_DAY;
    return { requestsPerMinute, requestsPerDay };
  }

  /** Read the quota for an API key, using the cache when warm. */
  async getQuota(apiKeyId) {
    if (!apiKeyId) return ApiKeyQuotaConfig.normalize(null);
    const cached = this.cache.get(apiKeyId);
    if (cached) return cached;
    const record = await this.apiKeyService?.getKey(apiKeyId);
    const quota = ApiKeyQuotaConfig.normalize(record);
    this.cache.set(apiKeyId, quota);
    return quota;
  }

  /** Drop any cached quota for a key so the next read hits the store. */
  invalidate(apiKeyId) {
    if (apiKeyId) this.cache.delete(apiKeyId);
    else this.cache.clear();
  }

  /**
   * Admin update: persist new per-minute/per-day limits on the key record and
   * invalidate the cache so the change applies immediately.
   */
  async updateQuota(apiKeyId, { requestsPerMinute, requestsPerDay } = {}) {
    if (!apiKeyId) throw new Error('apiKeyId is required');
    const patch = {};
    if (requestsPerMinute !== undefined) {
      if (!Number.isFinite(requestsPerMinute) || requestsPerMinute <= 0) {
        throw new Error('requestsPerMinute must be a positive number');
      }
      patch.requestsPerMinute = Math.floor(requestsPerMinute);
    }
    if (requestsPerDay !== undefined) {
      if (!Number.isFinite(requestsPerDay) || requestsPerDay <= 0) {
        throw new Error('requestsPerDay must be a positive number');
      }
      patch.requestsPerDay = Math.floor(requestsPerDay);
    }
    if (Object.keys(patch).length === 0) {
      throw new Error('At least one of requestsPerMinute or requestsPerDay is required');
    }

    const updated = this.apiKeyService?.updateKey
      ? await this.apiKeyService.updateKey(apiKeyId, patch)
      : { ...(await this.apiKeyService?.getKey(apiKeyId)), ...patch };

    this.invalidate(apiKeyId);
    const quota = ApiKeyQuotaConfig.normalize(updated);
    this.cache.set(apiKeyId, quota);
    return quota;
  }
}

/**
 * Redis-backed sliding-window quota accounting for trusted API keys (#1564).
 *
 * Each window is a sorted set keyed by the API key id whose members are
 * request ids scored by timestamp. On each request the expired entries are
 * trimmed (ZREMRANGEBYSCORE), the remaining count is read (ZCARD), and — if
 * the request fits — the new entry is added (ZADD). When a window is full the
 * Retry-After value is derived from the oldest surviving entry, i.e. the time
 * until that entry falls out of the window.
 */
export class SlidingWindowQuota {
  /**
   * @param {object} options
   * @param {object} options.redis - Redis client exposing zremrangebyscore/zcard/zadd/pexpire
   * @param {ApiKeyQuotaConfig} [options.config] - Quota configuration source
   * @param {() => number} [options.now] - Injectable clock for tests
   * @param {string} [options.prefix] - Key namespace prefix
   */
  constructor({ redis, config, now = () => Date.now(), prefix = 'quota:sw' } = {}) {
    this.redis = redis;
    this.config = config;
    this.now = now;
    this.prefix = prefix;
    this.sequence = 0;
  }

  minuteKey(apiKeyId) {
    return `${this.prefix}:${apiKeyId}:minute`;
  }

  dayKey(apiKeyId) {
    return `${this.prefix}:${apiKeyId}:day`;
  }

  /**
   * Check and consume one unit of quota for an API key.
   *
   * @returns {Promise<{allowed:boolean, retryAfter:number, scope:'minute'|'day'|null, minute:object, day:object}>}
   */
  async consume(apiKeyId) {
    const quota = await this.config.getQuota(apiKeyId);
    const now = this.now();

    const minute = await this.checkWindow(this.minuteKey(apiKeyId), ONE_MINUTE_MS, quota.requestsPerMinute, now);
    if (!minute.allowed) {
      return {
        allowed: false,
        retryAfter: minute.retryAfter,
        scope: 'minute',
        minute: { limit: quota.requestsPerMinute, used: minute.used, remaining: 0 },
        day: { limit: quota.requestsPerDay, used: null, remaining: null },
      };
    }

    const day = await this.checkWindow(this.dayKey(apiKeyId), ONE_DAY_MS, quota.requestsPerDay, now);
    if (!day.allowed) {
      return {
        allowed: false,
        retryAfter: day.retryAfter,
        scope: 'day',
        minute: { limit: quota.requestsPerMinute, used: minute.used, remaining: Math.max(0, quota.requestsPerMinute - minute.used) },
        day: { limit: quota.requestsPerDay, used: day.used, remaining: 0 },
      };
    }

    return {
      allowed: true,
      retryAfter: 0,
      scope: null,
      minute: { limit: quota.requestsPerMinute, used: minute.used, remaining: Math.max(0, quota.requestsPerMinute - minute.used) },
      day: { limit: quota.requestsPerDay, used: day.used, remaining: Math.max(0, quota.requestsPerDay - day.used) },
    };
  }

  /**
   * Trim expired entries, count the window, and add the new entry if there is
   * room. Returns the count after the operation and, when full, the number of
   * seconds until the oldest entry expires.
   */
  async checkWindow(key, windowMs, limit, now) {
    const cutoff = now - windowMs;
    await this.redis.zremrangebyscore(key, '-inf', cutoff);
    const used = await this.redis.zcard(key);

    if (used >= limit) {
      const oldest = await this.redis.zrange(key, 0, 0, 'WITHSCORES');
      const oldestScore = Array.isArray(oldest) && oldest.length >= 2
        ? Number(oldest[1])
        : (Array.isArray(oldest) && oldest.length === 1 ? Number(oldest[0]) : now);
      const retryAfterMs = Math.max(0, oldestScore + windowMs - now);
      return { allowed: false, used, retryAfter: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }

    this.sequence += 1;
    const member = `${now}:${this.sequence}`;
    await this.redis.zadd(key, now, member);
    await this.redis.pexpire(key, windowMs);
    return { allowed: true, used: used + 1, retryAfter: 0 };
  }

  /** Read current usage for an API key without consuming quota. */
  async peek(apiKeyId) {
    const quota = await this.config.getQuota(apiKeyId);
    const now = this.now();
    const minuteKey = this.minuteKey(apiKeyId);
    const dayKey = this.dayKey(apiKeyId);
    await this.redis.zremrangebyscore(minuteKey, '-inf', now - ONE_MINUTE_MS);
    await this.redis.zremrangebyscore(dayKey, '-inf', now - ONE_DAY_MS);
    const minuteUsed = await this.redis.zcard(minuteKey);
    const dayUsed = await this.redis.zcard(dayKey);
    return {
      minute: { limit: quota.requestsPerMinute, used: minuteUsed, remaining: Math.max(0, quota.requestsPerMinute - minuteUsed) },
      day: { limit: quota.requestsPerDay, used: dayUsed, remaining: Math.max(0, quota.requestsPerDay - dayUsed) },
    };
  }
}
