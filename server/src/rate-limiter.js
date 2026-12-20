import { logger } from './logger.js';

/**
 * Tiered Rate Limiter (#681)
 *
 * Implements request throttling based on user subscription tiers:
 * - free: 60 reads/min, 20 writes/min (max 60 req/min)
 * - pro: 300 reads/min, 100 writes/min (max 300 req/min)
 * - enterprise: 1200 reads/min, 500 writes/min (max 1200 req/min)
 */

export const RATE_LIMIT_ERROR_CODE = 'RATE_LIMIT_EXCEEDED';

/**
 * Build the standardized 429 payload for a denied request (#1581).
 *
 * `retryAfter` is expressed in whole seconds and is mirrored in the
 * `Retry-After` header so clients can rely on either.
 */
export function buildRateLimitResponse(retryAfter, message) {
  const seconds = Math.max(1, Math.ceil(Number(retryAfter) || 0));
  return {
    status: 429,
    headers: { 'Retry-After': String(seconds) },
    body: {
      error_code: RATE_LIMIT_ERROR_CODE,
      message: message ?? `Too many requests, try again in ${seconds}s`,
      retry_after: seconds,
    },
  };
}

export const RATE_LIMIT_TIERS = {
  free: {
    name: 'free',
    windowMs: 60 * 1000,
    readLimit: 60,
    writeLimit: 20,
    maxRequests: 60,
  },
  pro: {
    name: 'pro',
    windowMs: 60 * 1000,
    readLimit: 300,
    writeLimit: 100,
    maxRequests: 300,
  },
  enterprise: {
    name: 'enterprise',
    windowMs: 60 * 1000,
    readLimit: 1200,
    writeLimit: 500,
    maxRequests: 1200,
  },
  issuer: {
    name: 'issuer',
    windowMs: 60 * 1000,
    readLimit: 1000,
    writeLimit: 1000,
    maxRequests: 1000,
  },
};

/**
 * Per-endpoint limits, applied on top of the tier limits.
 *
 * Credential issuance is far more expensive than a read and is the endpoint an
 * abuser would target, so it gets its own much tighter window regardless of
 * tier. The first matching rule wins, so more specific patterns come first.
 */
export const ENDPOINT_RULES = [
  {
    name: 'credential_issuance',
    method: 'POST',
    pattern: /^\/credentials(\/issue)?$/,
    windowMs: 15 * 60 * 1000,
    limit: 10,
  },
  {
    name: 'credential_revocation',
    method: 'POST',
    pattern: /^\/credentials\/[^/]+\/revoke$/,
    windowMs: 15 * 60 * 1000,
    limit: 20,
  },
  {
    name: 'general',
    method: null,
    pattern: /^\//,
    windowMs: 15 * 60 * 1000,
    limit: 100,
  },
];

/**
 * Find the endpoint rule governing a request.
 */
export function matchEndpointRule(method, pathname, rules = ENDPOINT_RULES) {
  const upperMethod = String(method ?? '').toUpperCase();
  return (
    rules.find(
      (rule) =>
        (rule.method === null || rule.method === upperMethod) && rule.pattern.test(pathname),
    ) ?? null
  );
}

/**
 * Whether an address is exempt from rate limiting.
 *
 * Supports exact addresses and CIDR-style `/N` prefixes for IPv4.
 */
export function isWhitelisted(ip, whitelist = []) {
  if (!ip || whitelist.length === 0) return false;

  for (const entry of whitelist) {
    if (!entry.includes('/')) {
      if (entry === ip) return true;
      continue;
    }

    const [network, bitsRaw] = entry.split('/');
    const bits = Number.parseInt(bitsRaw, 10);
    if (!Number.isFinite(bits) || bits < 0 || bits > 32) continue;

    const toInt = (value) => {
      const parts = value.split('.');
      if (parts.length !== 4) return null;
      let total = 0;
      for (const part of parts) {
        const octet = Number.parseInt(part, 10);
        if (!Number.isFinite(octet) || octet < 0 || octet > 255) return null;
        total = total * 256 + octet;
      }
      return total;
    };

    const ipInt = toInt(ip);
    const networkInt = toInt(network);
    if (ipInt === null || networkInt === null) continue;

    // A /0 mask matches everything; shifting by 32 is undefined in JS, so it
    // is handled explicitly rather than via (-1 << (32 - bits)).
    const mask = bits === 0 ? 0 : (-1 << (32 - bits)) >>> 0;
    if ((ipInt & mask) === (networkInt & mask)) return true;
  }

  return false;
}

export class TieredRateLimiter {
  constructor(options = {}) {
    this.tiers = options.tiers ?? RATE_LIMIT_TIERS;
    this.clients = new Map();
    this.now = options.now ?? (() => Date.now());
    this.endpointRules = options.endpointRules ?? ENDPOINT_RULES;
    this.whitelist = options.whitelist ?? [];
    this.trustProxy = options.trustProxy ?? false;
    this.maxBuckets = options.maxBuckets ?? 10_000;
    // Tenant registry (#1053). May be a Map, a plain object keyed by tenant id,
    // or an object exposing getTenant(id). When absent, behaviour is unchanged.
    this.tenantRegistry = options.tenantRegistry ?? null;
    // Trusted issuer tier (#1564). API keys are validated before any per-IP
    // counting happens; a valid trusted-issuer key bypasses the IP limit and is
    // governed by its own per-key sliding-window quota instead.
    this.apiKeyValidator = options.apiKeyValidator ?? null;
    this.trustedIssuerKeys = options.trustedIssuerKeys ?? null;
    this.quotaStore = options.quotaStore ?? null;
    this.quotaRegistry = options.quotaRegistry ?? null;
    this.violations = 0;
  }

  /**
   * Validate the API key attached to a request.
   *
   * Returns the key record (with at least `id` and `trustedIssuer`) when the
   * key is valid, otherwise null. Supports an injected validator function, a
   * Map/object of known keys, or a key record already resolved by auth
   * middleware onto `req.auth.apiKey`.
   */
  validateApiKey(req) {
    const rawKey =
      req?.apiKey ??
      req?.headers?.['x-api-key'] ??
      (typeof req?.headers?.authorization === 'string' &&
      /^bearer\s+/i.test(req.headers.authorization)
        ? req.headers.authorization.replace(/^bearer\s+/i, '').trim()
        : null);

    if (typeof this.apiKeyValidator === 'function') {
      const result = this.apiKeyValidator(rawKey, req);
      if (result && typeof result === 'object') return result;
      if (result === true && req?.auth?.apiKey) return req.auth.apiKey;
      return null;
    }

    if (this.trustedIssuerKeys) {
      const lookup = (key) => {
        if (!key) return null;
        if (this.trustedIssuerKeys instanceof Map) return this.trustedIssuerKeys.get(key) ?? null;
        if (typeof this.trustedIssuerKeys === 'object') return this.trustedIssuerKeys[key] ?? null;
        return null;
      };
      const record = lookup(rawKey);
      if (record) return record;
    }

    const attached = req?.auth?.apiKey;
    if (attached && (attached.id || attached.keyId)) return attached;
    return null;
  }

  /**
   * Whether a validated key belongs to the trusted issuer tier.
   */
  isTrustedIssuerKey(keyRecord) {
    if (!keyRecord) return false;
    if (keyRecord.trustedIssuer === true || keyRecord.trusted === true) return true;
    if (keyRecord.tier && String(keyRecord.tier).toLowerCase() === 'issuer') return true;
    return false;
  }

  /**
   * Resolve the per-key quota for a trusted issuer key.
   *
   * Quotas are read from the key record first, then from the admin-managed
   * quota registry, so an admin update takes effect on the next request without
   * restarting the server.
   */
  resolveQuota(keyRecord) {
    const keyId = keyRecord.id ?? keyRecord.keyId ?? null;
    const registry = this.quotaRegistry;
    let registered = null;
    if (registry && keyId) {
      if (typeof registry.getQuota === 'function') registered = registry.getQuota(keyId) ?? null;
      else if (registry instanceof Map) registered = registry.get(keyId) ?? null;
      else if (typeof registry === 'object') registered = registry[keyId] ?? null;
    }

    const source = { ...(registered ?? {}), ...(keyRecord.quota ?? {}) };
    const perMinute = Number.isFinite(source.requestsPerMinute)
      ? source.requestsPerMinute
      : Number.isFinite(source.requestsPerMin)
        ? source.requestsPerMin
        : Number.isFinite(source.perMinute)
          ? source.perMinute
          : null;
    const perDay = Number.isFinite(source.requestsPerDay)
      ? source.requestsPerDay
      : Number.isFinite(source.perDay)
        ? source.perDay
        : null;

    return {
      keyId,
      requestsPerMinute: perMinute,
      requestsPerDay: perDay,
    };
  }

  /**
   * Sliding-window counter backed by Redis when a store is configured, with an
   * in-memory fallback so the limiter still works in tests and single-process
   * deployments.
   */
  async consumeSlidingWindow(key, limit, windowMs, now) {
    const windowStart = now - windowMs;
    if (this.quotaStore && typeof this.quotaStore.consumeSlidingWindow === 'function') {
      return this.quotaStore.consumeSlidingWindow({ key, limit, windowMs, now });
    }

    if (!this.slidingWindows) this.slidingWindows = new Map();
    let entries = this.slidingWindows.get(key);
    if (!entries) {
      entries = [];
      this.slidingWindows.set(key, entries);
    }
    while (entries.length > 0 && entries[0] <= windowStart) entries.shift();

    const count = entries.length + 1;
    const allowed = count <= limit;
    if (allowed) entries.push(now);

    const oldest = entries[0] ?? now;
    const retryAfter = allowed ? 0 : Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    return { allowed, count, limit, remaining: Math.max(0, limit - count), retryAfter };
  }

  /**
   * Enforce the per-key quota for a trusted issuer key.
   *
   * Both the per-minute and per-day sliding windows must have room; the
   * stricter of the two denials determines the Retry-After value.
   */
  async checkTrustedIssuerQuota(req, keyRecord) {
    const quota = this.resolveQuota(keyRecord);
    const now = this.now();
    const keyId = quota.keyId ?? 'unknown';
    const minuteWindowMs = 60 * 1000;
    const dayWindowMs = 24 * 60 * 60 * 1000;

    const minute = Number.isFinite(quota.requestsPerMinute)
      ? await this.consumeSlidingWindow(
          `quota:${keyId}:minute`,
          quota.requestsPerMinute,
          minuteWindowMs,
          now,
        )
      : { allowed: true, limit: null, remaining: Infinity, retryAfter: 0 };

    const day = Number.isFinite(quota.requestsPerDay)
      ? await this.consumeSlidingWindow(`quota:${keyId}:day`, quota.requestsPerDay, dayWindowMs, now)
      : { allowed: true, limit: null, remaining: Infinity, retryAfter: 0 };

    const allowed = minute.allowed && day.allowed;
    const binding = !minute.allowed ? minute : !day.allowed ? day : minute.remaining <= day.remaining ? minute : day;
    const retryAfter = allowed ? 0 : Math.max(1, minute.retryAfter || 0, day.retryAfter || 0);

    return {
      allowed,
      scope: 'quota',
      tier: 'issuer',
      apiKeyId: keyId,
      limit: binding.limit,
      remaining: allowed ? Math.max(0, binding.remaining) : 0,
      retryAfter,
      resetAt: Math.ceil((now + retryAfter * 1000) / 1000),
      minute,
      day,
    };
  }

  /**
   * Look up a tenant record from the configured registry.
   *
   * Returns null when no registry is configured or the tenant is unknown, so
   * callers can fall back to tier defaults.
   */
  getTenant(tenantId) {
    if (!tenantId || !this.tenantRegistry) return null;
    const registry = this.tenantRegistry;
    if (typeof registry.getTenant === 'function') {
      return registry.getTenant(tenantId) ?? null;
    }
    if (registry instanceof Map) {
      return registry.get(tenantId) ?? null;
    }
    if (typeof registry === 'object') {
      return registry[tenantId] ?? null;
    }
    return null;
  }

  /**
   * Resolve the tenant id for a request, if any.
   *
   * Prefers an explicit request property (set by tenant-routing middleware),
   * then the auth context, then the `x-tenant-id` header.
   */
  resolveTenantId(req) {
    const candidates = [
      req.tenantId,
      req.tenant?.id,
      req.auth?.tenantId,
      req.auth?.apiKey?.tenantId,
      req.headers?.['x-tenant-id'],
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    return null;
  }

  /**
   * Resolve the effective limits for a request.
   *
   * Tenant-specific read/write limits (and window) override the tier defaults;
   * anything the tenant does not specify falls back to the tier.
   */
  resolveLimits(req, tierName, tier) {
    const tenantId = this.resolveTenantId(req);
    const tenant = this.getTenant(tenantId);
    const limits = {
      tenantId,
      tenant,
      windowMs: tier.windowMs,
      readLimit: tier.readLimit,
      writeLimit: tier.writeLimit,
      maxRequests: tier.maxRequests,
    };

    if (tenant) {
      const overrides = tenant.rateLimits ?? tenant.limits ?? tenant;
      if (Number.isFinite(overrides.windowMs) && overrides.windowMs > 0) {
        limits.windowMs = overrides.windowMs;
      }
      if (Number.isFinite(overrides.readLimit) && overrides.readLimit >= 0) {
        limits.readLimit = overrides.readLimit;
      }
      if (Number.isFinite(overrides.writeLimit) && overrides.writeLimit >= 0) {
        limits.writeLimit = overrides.writeLimit;
      }
      if (Number.isFinite(overrides.maxRequests) && overrides.maxRequests >= 0) {
        limits.maxRequests = overrides.maxRequests;
      }
    }

    return limits;
  }

  /**
   * Drop expired buckets so an unbounded stream of distinct clients cannot grow
   * the map without limit. Called opportunistically on write rather than on a
   * timer, so an idle process does no work.
   */
  evictExpired(now = this.now()) {
    let evicted = 0;
    for (const [key, state] of this.clients) {
      if (now >= state.resetTime) {
        this.clients.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  /**
   * Consume one unit of the per-endpoint budget for this request.
   *
   * This is independent of the tier budget: a request must satisfy both. It is
   * evaluated first, since the endpoint rules are the tighter constraint on the
   * expensive routes.
   */
  consumeEndpoint(req, pathname) {
    const rule = matchEndpointRule(req.method, pathname, this.endpointRules);
    if (!rule) return { allowed: true, rule: null };

    const clientKey = this.getClientKey(req);
    const tenantId = this.resolveTenantId(req);
    const tenantKey = tenantId ? `tenant:${tenantId}` : 'tenant:none';
    const bucketKey = `${tenantKey}:${clientKey}:endpoint:${rule.name}`;
    const now = this.now();

    let state = this.clients.get(bucketKey);
    if (!state || now >= state.resetTime) {
      state = { count: 0, resetTime: now + rule.windowMs, limit: rule.limit, tier: rule.name };
      this.clients.set(bucketKey, state);
    }

    state.count += 1;
    const allowed = state.count <= rule.limit;

    return {
      allowed,
      rule: rule.name,
      limit: rule.limit,
      remaining: Math.max(0, rule.limit - state.count),
      resetAt: Math.ceil(state.resetTime / 1000),
      retryAfter: allowed ? 0 : Math.max(1, Math.ceil((state.resetTime - now) / 1000)),
    };
  }

  /**
   * Full check for one request: API key validation, then whitelist, then
   * endpoint budget, then tier budget. Denials are logged so violations are
   * visible in the access log.
   *
   * A valid trusted-issuer API key bypasses the per-IP limits entirely and is
   * governed by its per-key sliding-window quota instead.
   */
  async check(req, pathname) {
    if (String((req ?? request)?.method ?? "").toUpperCase() === "OPTIONS") {
      return { allowed: true, whitelisted: true, bypass: "cors_preflight", scope: "preflight" };
    }
    const ip = this.resolveIp(req);

    const apiKey = this.validateApiKey(req);
    if (apiKey && this.isTrustedIssuerKey(apiKey)) {
      const quota = await this.checkTrustedIssuerQuota(req, apiKey);
      if (!quota.allowed) {
        this.recordViolation({ req, ip, pathname, scope: 'quota', result: quota });
        return { ...quota, allowed: false, ip, statusCode: 429 };
      }
      return { ...quota, allowed: true, whitelisted: true, ip, bypass: 'trusted_issuer' };
    }

    if (isWhitelisted(ip, this.whitelist)) {
      return { allowed: true, whitelisted: true, ip };
    }

    const endpoint = this.consumeEndpoint(req, pathname);
    if (!endpoint.allowed) {
      this.recordViolation({ req, ip, pathname, scope: 'endpoint', result: endpoint });
      return {
        ...endpoint,
        allowed: false,
        scope: 'endpoint',
        ip,
        response: buildRateLimitResponse(endpoint.retryAfter),
      };
    }

    const tier = this.consume(req);
    if (!tier.allowed) {
      this.recordViolation({ req, ip, pathname, scope: 'tier', result: tier });
      return {
        ...tier,
        allowed: false,
        scope: 'tier',
        ip,
        endpoint,
        response: buildRateLimitResponse(tier.retryAfter),
      };
    }

    // Surface whichever budget is closer to exhaustion, so the headers a client
    // sees reflect the limit that will actually stop them first.
    const binding = endpoint.remaining <= tier.remaining ? endpoint : tier;
    return { ...tier, allowed: true, scope: 'tier', ip, endpoint, binding };
  }

  resolveIp(req) {
    if (this.trustProxy) {
      const forwarded = req.headers?.['x-forwarded-for'];
      if (forwarded) {
        const first = String(forwarded).split(',')[0].trim();
        if (first) return first;
      }
    }
    return req.socket?.remoteAddress ?? 'unknown';
  }

  recordViolation({ req, ip, pathname, scope, result }) {
    this.violations += 1;
    logger.warn(
      {
        type: 'rate_limit_violation',
        scope,
        rule: result.rule ?? result.tier,
        ip,
        method: req.method,
        path: pathname,
        limit: result.limit,
        retryAfter: result.retryAfter,
        tenantId: result.tenantId ?? this.resolveTenantId(req),
        apiKeyId: req.apiKeyId ?? null,
        userAgent: req.headers?.['user-agent'] ?? null,
      },
      'Rate limit exceeded',
    );
  }

  resolveTier(req) {
    if (req.userTier && this.tiers[req.userTier.toLowerCase()]) {
      return req.userTier.toLowerCase();
    }
    const headerTier = req.headers?.['x-user-tier']?.toLowerCase();
    if (headerTier && this.tiers[headerTier]) {
      return headerTier;
    }
    if (req.auth?.apiKey?.tier && this.tiers[req.auth.apiKey.tier.toLowerCase()]) {
      return req.auth.apiKey.tier.toLowerCase();
    }
    return 'free';
  }

  getClientKey(req) {
    if (req.apiKeyId) return `key:${req.apiKeyId}`;
    if (req.auth?.apiKey?.id) return `key:${req.auth.apiKey.id}`;
    const forwarded = req.headers?.['x-forwarded-for'];
    const ip = forwarded ? forwarded.split(',')[0].trim() : (req.socket?.remoteAddress || 'unknown');
    return `ip:${ip}`;
  }

  consume(req) {
    const tierName = this.resolveTier(req);
    const tier = this.tiers[tierName] ?? this.tiers.free;
    const clientKey = this.getClientKey(req);
    const now = this.now();

    const isWrite = req.method && !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
    const limits = this.resolveLimits(req, tierName, tier);
    const limit = isWrite ? limits.writeLimit : limits.readLimit;

    // Buckets are keyed by tenant as well as client, so one tenant can never
    // consume another tenant's budget even if client keys collide.
    const tenantKey = limits.tenantId ? `tenant:${limits.tenantId}` : 'tenant:none';
    const bucketKey = `${tenantKey}:${clientKey}:${tierName}:${isWrite ? 'write' : 'read'}`;

    let state = this.clients.get(bucketKey);
    if (!state || now >= state.resetTime) {
      if (this.clients.size >= this.maxBuckets) this.evictExpired(now);
      state = {
        count: 1,
        resetTime: now + limits.windowMs,
        limit,
        tier: tierName,
        tenantId: limits.tenantId,
      };
      this.clients.set(bucketKey, state);
      return {
        allowed: true,
        tier: tierName,
        tenantId: limits.tenantId,
        limit,
        remaining: Math.max(0, limit - 1),
        resetAt: Math.ceil(state.resetTime / 1000),
        retryAfter: 0,
      };
    }

    state.count += 1;
    const allowed = state.count <= limit;
    const remaining = Math.max(0, limit - state.count);
    const resetAt = Math.ceil(state.resetTime / 1000);
    const retryAfter = allowed ? 0 : Math.max(1, Math.ceil((state.resetTime - now) / 1000));

    return {
      allowed,
      tier: tierName,
      tenantId: limits.tenantId,
      limit,
      remaining,
      resetAt,
      retryAfter,
    };
  }

  /**
   * Send the standardized 429 response for a denied check result (#1581).
   *
   * Works with any Express-compatible `res` (setHeader + status + json) and
   * returns the payload that was written, which is handy for tests.
   */
  sendRateLimitResponse(res, result, message) {
    const payload =
      result?.response ?? buildRateLimitResponse(result?.retryAfter, message);
    if (res && typeof res.setHeader === 'function') {
      for (const [name, value] of Object.entries(payload.headers)) {
        res.setHeader(name, value);
      }
    }
    if (res && typeof res.status === 'function') {
      res.status(payload.status);
      if (typeof res.json === 'function') res.json(payload.body);
    }
    return payload;
  }

  /**
   * Express middleware wrapper. Denials from either the endpoint budget or the
   * tier budget are answered with the same JSON schema.
   */
  middleware() {
    return (req, res, next) => {
      const pathname = (req.path ?? req.url ?? '/').split('?')[0];
      const result = this.check(req, pathname);
      if (!result.allowed) {
        this.sendRateLimitResponse(res, result);
        return;
      }
      next();
    };
  }

  reset() {
    this.clients.clear();
    if (this.slidingWindows) this.slidingWindows.clear();
    this.violations = 0;
  }

  /**
   * Bucket and violation counts, for the metrics endpoint.
   */
  getStats() {
    const tenants = new Set();
    for (const state of this.clients.values()) {
      if (state.tenantId) tenants.add(state.tenantId);
    }
    return {
      buckets: this.clients.size,
      violations: this.violations,
      whitelistEntries: this.whitelist.length,
      tenants: tenants.size,
    };
  }
}
