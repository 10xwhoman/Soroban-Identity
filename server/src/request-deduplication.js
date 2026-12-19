import crypto from 'node:crypto';
import { logger } from './logger.js';

/**
 * Request Deduplication Middleware (#719)
 *
 * Implements idempotent request handling to prevent duplicate credential issuance
 * from retry attempts. Uses request fingerprints and Redis for storage.
 */

/**
 * Generate a fingerprint from request data.
 * @param {Object} req - Node.js request object
 * @param {Buffer} body - Request body
 * @returns {string} - Fingerprint hash
 */
function generateRequestFingerprint(req, body) {
  const method = req.method;
  const path = req.url;
  const contentHash = crypto.createHash('sha256').update(body || '').digest('hex');
  
  // Include key headers in fingerprint to differentiate requests
  const keyIdHeader = req.headers['x-key-id'] || '';
  const authHeader = req.headers.authorization || '';
  
  const fingerprint = `${method}:${path}:${contentHash}:${keyIdHeader}:${authHeader}`;
  return crypto.createHash('sha256').update(fingerprint).digest('hex');
}

/**
 * Generate or extract idempotency key.
 * @param {Object} req - Node.js request object
 * @param {Buffer} body - Request body
 * @returns {string} - Idempotency key
 */
export function generateIdempotencyKey(req, body) {
  // Check if client provided idempotency key
  const providedKey = req.headers['idempotency-key'] || req.headers['x-idempotency-key'];
  if (providedKey) return providedKey;
  
  // Generate from request fingerprint
  return generateRequestFingerprint(req, body);
}

/**
 * Resolve the authenticated user scope for idempotency key namespacing.
 * Falls back to a stable anonymous scope when no user identity is present.
 * @param {Object} req - Node.js request object
 * @returns {string} - User scope identifier
 */
function resolveUserId(req) {
  const candidate =
    req.user?.id ??
    req.auth?.userId ??
    req.userId ??
    req.user?.userId ??
    req.auth?.id;

  if (candidate !== undefined && candidate !== null && String(candidate).length > 0) {
    return String(candidate);
  }

  return 'anonymous';
}

/**
 * Create request deduplication middleware.
 * @param {Object} redisClient - Redis client
 * @param {Object} options - Configuration options
 * @param {number} options.ttlSeconds - TTL for deduplication window (default: 300 = 5 minutes)
 * @returns {Function} - Middleware function
 */
export function createDeduplicationMiddleware(redisClient, options = {}) {
  const ttlSeconds = options.ttlSeconds || 300; // 5 minutes default
  const prefix = 'dedup:';
  
  return async (req, res, next) => {
    // Only deduplicate POST/PATCH/PUT requests (state-changing operations)
    if (!['POST', 'PATCH', 'PUT'].includes(req.method)) {
      return next();
    }
    
    // Store original response methods
    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);
    let responseBody = null;
    let responseStatus = 200;
    
    // Capture response
    res.json = function(body) {
      responseBody = body;
      return originalJson.call(this, body);
    };
    
    res.send = function(body) {
      responseBody = body;
      return originalSend.call(this, body);
    };
    
    // Store original status method
    const originalStatus = res.status.bind(res);
    res.status = function(code) {
      responseStatus = code;
      return originalStatus.call(this, code);
    };
    
    // Attach idempotency key to request for downstream use
    req.idempotencyKey = null;
    req.isCachedResponse = false;
    
    try {
      if (!redisClient) {
        return next();
      }
      
      // Read and capture request body
      let body = '';
      req.on('data', chunk => {
        body += chunk.toString();
      });
      
      req.on('end', async () => {
        try {
          const idempotencyKey = generateIdempotencyKey(req, Buffer.from(body));
          const userId = resolveUserId(req);
          const cacheKey = `${prefix}${userId}:${idempotencyKey}`;
          
          req.idempotencyKey = idempotencyKey;
          
          // Check for existing response
          const cached = await redisClient.get(cacheKey);
          
          if (cached) {
            // Parse and return cached response
            const cachedData = JSON.parse(cached);
            req.isCachedResponse = true;
            
            // Set response headers
            res.setHeader('X-Idempotency-Key', idempotencyKey);
            res.setHeader('X-Deduped', 'true');
            
            // Log deduplication
            logger.debug({
              msg: 'Returning cached response for idempotent request',
              idempotencyKey,
              method: req.method,
              url: req.url,
            });
            
            // Increment deduplication metric
            if (req.metrics) {
              req.metrics.inc('dedup_cache_hit_total', {
                method: req.method,
                endpoint: req.url,
              });
            }
            
            return res.status(cachedData.status).json(cachedData.body);
          }
          
          // Hook into response to cache successful requests
          const originalEnd = res.end.bind(res);
          res.end = function(...args) {
            // Only cache successful responses (2xx)
            if (responseStatus >= 200 && responseStatus < 300 && responseBody) {
              try {
                const cacheData = JSON.stringify({
                  status: responseStatus,
                  body: responseBody,
                  timestamp: Date.now(),
                });
                
                // Store with TTL
                redisClient.setex(cacheKey, ttlSeconds, cacheData)
                  .catch(err => {
                    logger.warn({
                      msg: 'Failed to cache idempotent response',
                      error: err.message,
                      idempotencyKey,
                    });
                  });
              } catch (err) {
                logger.warn({
                  msg: 'Error serializing response for deduplication cache',
                  error: err.message,
                });
              }
            }
            
            // Set deduplication headers
            res.setHeader('X-Idempotency-Key', idempotencyKey);
            res.setHeader('X-Deduped', 'false');
            
            return originalEnd.call(this, ...args);
          };
          
          // Increment request count metric
          if (req.metrics) {
            req.metrics.inc('dedup_request_total', {
              method: req.method,
              endpoint: req.url,
            });
          }
          
          return next();
        } catch (err) {
          logger.error({
            msg: 'Error in deduplication middleware',
            error: err.message,
            stack: err.stack,
          });
          return next();
        }
      });
    } catch (err) {
      logger.error({
        msg: 'Unexpected error in deduplication middleware',
        error: err.message,
        stack: err.stack,
      });
      return next();
    }
  };
}

/**
 * Clear deduplication cache for a specific idempotency key.
 * @param {Object} redisClient - Redis client
 * @param {string} idempotencyKey - The idempotency key to clear
 * @param {string} [userId] - Optional user scope; defaults to the anonymous scope
 * @returns {Promise<boolean>}
 */
export async function clearDeduplicationCache(redisClient, idempotencyKey, userId) {
  if (!redisClient) return false;
  
  try {
    const scope = userId !== undefined && userId !== null && String(userId).length > 0
      ? String(userId)
      : 'anonymous';
    const cacheKey = `dedup:${scope}:${idempotencyKey}`;
    const result = await redisClient.del(cacheKey);
    return result > 0;
  } catch (err) {
    logger.error({
      msg: 'Failed to clear deduplication cache',
      error: err.message,
      idempotencyKey,
    });
    return false;
  }
}

/**
 * Get deduplication cache stats.
 * @param {Object} redisClient - Redis client
 * @returns {Promise<Object>}
 */
export async function getDeduplicationStats(redisClient) {
  if (!redisClient) return null;
  
  try {
    // Get count of deduplication entries
    const keys = await redisClient.keys('dedup:*');
    return {
      cacheEntries: keys.length,
      timestamp: Date.now(),
    };
  } catch (err) {
    logger.error({
      msg: 'Failed to get deduplication stats',
      error: err.message,
    });
    return null;
  }
}

/**
 * Idempotency-Key middleware (#1567 / BE-69)
 *
 * Supports the `Idempotency-Key` request header on state-changing POST endpoints
 * so clients can safely retry without triggering duplicate on-chain submissions.
 *
 * - Key must be a UUID v4 (invalid format -> 400)
 * - Keys are scoped per authenticated user
 * - Responses (status code + body) are cached in Redis for 24 hours
 * - Duplicate requests replay the cached response without invoking the handler
 * - Missing key: request proceeds normally with a warning header
 */

const IDEMPOTENCY_PREFIX = 'idem:';
const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60; // exactly 24 hours
const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Validate that a value is a UUID v4.
 * @param {string} value
 * @returns {boolean}
 */
export function isValidUuidV4(value) {
  return typeof value === 'string' && UUID_V4_REGEX.test(value.trim());
}

/**
 * Resolve the authenticated user id for scoping idempotency keys.
 * @param {Object} req - Node.js request object
 * @returns {string}
 */
function resolveUserId(req) {
  const user = req.user || req.auth || {};
  const id = user.id || user.userId || user.sub || req.userId || req.authUserId;
  return id ? String(id) : 'anonymous';
}

/**
 * Build the scoped Redis key for an idempotency key.
 * @param {string} userId
 * @param {string} idempotencyKey
 * @returns {string}
 */
export function buildIdempotencyRedisKey(userId, idempotencyKey) {
  return `${IDEMPOTENCY_PREFIX}${userId}:${idempotencyKey}`;
}

/**
 * Create the Idempotency-Key middleware.
 * @param {Object} redisClient - Redis client
 * @param {Object} options - Configuration options
 * @param {number} [options.ttlSeconds] - TTL for cached responses (default: 24h)
 * @returns {Function} - Express middleware
 */
export function createIdempotencyMiddleware(redisClient, options = {}) {
  const ttlSeconds = options.ttlSeconds || IDEMPOTENCY_TTL_SECONDS;

  return async (req, res, next) => {
    // Only applies to POST endpoints
    if (req.method !== 'POST') {
      return next();
    }

    const rawKey = req.headers['idempotency-key'];
    const providedKey = Array.isArray(rawKey) ? rawKey[0] : rawKey;

    // Missing key: proceed normally, attach a warning header (not an error)
    if (providedKey === undefined || providedKey === null || String(providedKey).trim() === '') {
      res.setHeader('X-Idempotency-Warning', 'Idempotency-Key header missing; retries may duplicate requests');
      req.idempotencyKey = null;
      req.isCachedResponse = false;
      return next();
    }

    // Invalid format: reject with 400
    if (!isValidUuidV4(providedKey)) {
      return res.status(400).json({
        error: 'Invalid Idempotency-Key',
        message: 'Idempotency-Key must be a valid UUID v4',
      });
    }

    const idempotencyKey = String(providedKey).trim();
    const userId = resolveUserId(req);
    const cacheKey = buildIdempotencyRedisKey(userId, idempotencyKey);

    req.idempotencyKey = idempotencyKey;
    req.isCachedResponse = false;
    res.setHeader('X-Idempotency-Key', idempotencyKey);

    // If Redis is unavailable, proceed without deduplication
    if (!redisClient) {
      return next();
    }

    try {
      // Atomically claim the key with SET NX to prevent concurrent duplicate execution.
      // The stored value is a placeholder until the handler completes.
      const claim = await redisClient.set(cacheKey, JSON.stringify({ pending: true }), {
        NX: true,
        EX: ttlSeconds,
      });

      if (claim === null || claim === undefined) {
        // Key already exists: either a completed response or an in-flight request
        const cached = await redisClient.get(cacheKey);

        if (cached) {
          let cachedData;
          try {
            cachedData = JSON.parse(cached);
          } catch {
            cachedData = null;
          }

          if (cachedData && !cachedData.pending) {
            req.isCachedResponse = true;
            res.setHeader('X-Deduped', 'true');

            logger.debug({
              msg: 'Returning cached response for idempotent request',
              idempotencyKey,
              userId,
              method: req.method,
              url: req.url,
            });

            if (req.metrics) {
              req.metrics.inc('idempotency_cache_hit_total', {
                method: req.method,
                endpoint: req.url,
              });
            }

            return res.status(cachedData.statusCode).json(cachedData.body);
          }

          // In-flight duplicate: reject without invoking the handler
          res.setHeader('X-Deduped', 'true');
          return res.status(409).json({
            error: 'Request in progress',
            message: 'A request with this Idempotency-Key is currently being processed',
          });
        }

        // Key existed but expired between SET NX and GET; fall through and process
        return next();
      }

      // First execution path: capture the response and cache it on completion
      let responseBody = null;
      let responseStatus = 200;

      const originalJson = res.json.bind(res);
      const originalSend = res.send.bind(res);
      const originalStatus = res.status.bind(res);
      const originalEnd = res.end.bind(res);

      res.status = function (code) {
        responseStatus = code;
        return originalStatus.call(this, code);
      };

      res.json = function (body) {
        responseBody = body;
        return originalJson.call(this, body);
      };

      res.send = function (body) {
        if (responseBody === null) {
          responseBody = body;
        }
        return originalSend.call(this, body);
      };

      let finalized = false;
      const finalize = () => {
        if (finalized) return;
        finalized = true;

        try {
          const payload = JSON.stringify({
            statusCode: responseStatus,
            body: responseBody,
            timestamp: Date.now(),
          });

          // Store the completed response with the full 24h TTL
          redisClient.setex(cacheKey, ttlSeconds, payload).catch((err) => {
            logger.warn({
              msg: 'Failed to cache idempotent response',
              error: err.message,
              idempotencyKey,
            });
          });
        } catch (err) {
          logger.warn({
            msg: 'Error serializing response for idempotency cache',
            error: err.message,
          });
        }
      };

      res.end = function (...args) {
        finalize();
        return originalEnd.call(this, ...args);
      };

      res.setHeader('X-Deduped', 'false');

      if (req.metrics) {
        req.metrics.inc('idempotency_request_total', {
          method: req.method,
          endpoint: req.url,
        });
      }

      return next();
    } catch (err) {
      logger.error({
        msg: 'Error in idempotency middleware',
        error: err.message,
        stack: err.stack,
      });
      return next();
    }
  };
}

/**
 * Clear a cached idempotency response for a specific user and key.
 * @param {Object} redisClient - Redis client
 * @param {string} userId - Authenticated user id
 * @param {string} idempotencyKey - The idempotency key to clear
 * @returns {Promise<boolean>}
 */
export async function clearIdempotencyCache(redisClient, userId, idempotencyKey) {
  if (!redisClient) return false;

  try {
    const cacheKey = buildIdempotencyRedisKey(userId, idempotencyKey);
    const result = await redisClient.del(cacheKey);
    return result > 0;
  } catch (err) {
    logger.error({
      msg: 'Failed to clear idempotency cache',
      error: err.message,
      idempotencyKey,
    });
    return false;
  }
}
