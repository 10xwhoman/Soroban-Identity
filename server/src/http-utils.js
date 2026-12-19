import crypto from 'node:crypto';
import { logger, requestContextStore } from './logger.js';
import { decryptRequestJson, encryptSensitiveFields } from './payload-encryption.js';
import { getClientAddress, isAdminIpAllowed } from './ip-whitelist.js';
import { isJwtToken, verifyJwt } from './jwt-auth.js';

/**
 * Central registry of machine-readable API error codes (#1569).
 *
 * Codes are part of the public API contract: they must remain stable across
 * releases. Never rename or remove a code without a documented deprecation
 * period — add a new code alongside the old one instead.
 */
export const ErrorCodes = Object.freeze({
  // 400
  BAD_REQUEST: 'BAD_REQUEST',
  INVALID_DID: 'INVALID_DID',
  INVALID_JSON: 'INVALID_JSON',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  // 401
  UNAUTHORIZED: 'UNAUTHORIZED',
  INVALID_API_KEY: 'INVALID_API_KEY',
  JWT_INVALID: 'JWT_INVALID',
  JWT_EXPIRED: 'JWT_EXPIRED',
  JWT_NOT_CONFIGURED: 'JWT_NOT_CONFIGURED',
  // 403
  FORBIDDEN: 'FORBIDDEN',
  INSUFFICIENT_SCOPE: 'INSUFFICIENT_SCOPE',
  ADMIN_IP_NOT_ALLOWED: 'ADMIN_IP_NOT_ALLOWED',
  // 404
  NOT_FOUND: 'NOT_FOUND',
  DID_NOT_FOUND: 'DID_NOT_FOUND',
  // 406
  NOT_ACCEPTABLE: 'NOT_ACCEPTABLE',
  // 409
  CONFLICT: 'CONFLICT',
  ATTESTATION_EXPIRED: 'ATTESTATION_EXPIRED',
  // 413
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  // 415
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  // 429
  RATE_LIMITED: 'RATE_LIMITED',
  // 5xx
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  ADMIN_IP_ALLOWLIST_NOT_CONFIGURED: 'ADMIN_IP_ALLOWLIST_NOT_CONFIGURED',
});

/**
 * Resolve the correlation/trace ID for a request.
 *
 * Prefers the ID stored in the async request context (the same value the
 * logger stamps onto every log line), then falls back to an explicit
 * `req.id`, the inbound `x-request-id` header, and finally a fresh UUID.
 *
 * @param {object|null} req
 * @returns {string}
 */
export function getRequestId(req) {
  const fromContext = requestContextStore?.getStore?.()?.requestId;
  if (fromContext) return String(fromContext);
  if (req?.id) return String(req.id);
  const headerId = req?.headers?.['x-request-id'];
  if (headerId) return String(Array.isArray(headerId) ? headerId[0] : headerId);
  return crypto.randomUUID();
}

/**
 * Build the standard error response envelope:
 * `{ error_code, message, details?, request_id }`.
 *
 * Legacy `error` / `code` aliases are included for backwards compatibility
 * with existing clients; new consumers should read `error_code`.
 *
 * @param {number} status - HTTP status code
 * @param {string} errorCode - Stable machine-readable code from ErrorCodes
 * @param {string} message - Human-readable description
 * @param {object} [details] - Optional structured details
 * @param {object|null} [req] - HTTP request (for request_id resolution)
 * @returns {object}
 */
export function buildErrorBody(status, errorCode, message, details, req = null) {
  const code = errorCode || defaultErrorCodeForStatus(status);
  const body = {
    error_code: code,
    message: message || defaultMessageForStatus(status),
    request_id: getRequestId(req),
    // Backwards-compatible aliases (deprecated).
    error: code.toLowerCase(),
    code,
  };
  if (details !== undefined && details !== null) {
    body.details = details;
  }
  return body;
}

function defaultErrorCodeForStatus(status) {
  switch (status) {
    case 400: return ErrorCodes.BAD_REQUEST;
    case 401: return ErrorCodes.UNAUTHORIZED;
    case 403: return ErrorCodes.FORBIDDEN;
    case 404: return ErrorCodes.NOT_FOUND;
    case 406: return ErrorCodes.NOT_ACCEPTABLE;
    case 409: return ErrorCodes.CONFLICT;
    case 413: return ErrorCodes.PAYLOAD_TOO_LARGE;
    case 415: return ErrorCodes.UNSUPPORTED_MEDIA_TYPE;
    case 429: return ErrorCodes.RATE_LIMITED;
    case 503: return ErrorCodes.SERVICE_UNAVAILABLE;
    default: return status >= 500 ? ErrorCodes.INTERNAL_ERROR : ErrorCodes.BAD_REQUEST;
  }
}

function defaultMessageForStatus(status) {
  switch (status) {
    case 400: return 'Bad request';
    case 401: return 'Unauthorized';
    case 403: return 'Forbidden';
    case 404: return 'Not found';
    case 406: return 'Not acceptable';
    case 409: return 'Conflict';
    case 413: return 'Payload too large';
    case 415: return 'Unsupported media type';
    case 429: return 'Too many requests';
    case 503: return 'Service unavailable';
    default: return status >= 500 ? 'Internal server error' : 'Request failed';
  }
}

/**
 * Constant-time string comparison using crypto.timingSafeEqual.
 *
 * Always runs in O(n) time relative to the expected value's length,
 * regardless of whether the supplied value matches or where it first
 * differs — preventing character-by-character timing oracle attacks.
 *
 * @param {string} supplied  - Value provided by the caller
 * @param {string} expected  - Trusted reference value
 * @returns {boolean}
 */
function timingSafeCompare(supplied, expected) {
  const expectedBuf = Buffer.from(expected, 'utf8');
  // Always allocate a buffer of the correct length and run the comparison
  // so the timing does not reveal whether lengths matched.
  const suppliedBuf = Buffer.alloc(expectedBuf.length);
  Buffer.from(supplied, 'utf8').copy(suppliedBuf);
  // Length mismatch means they cannot be equal, but we still run the
  // constant-time comparison to avoid leaking the expected length via timing.
  const lengthMatch = Buffer.from(supplied, 'utf8').length === expectedBuf.length;
  return crypto.timingSafeEqual(suppliedBuf, expectedBuf) && lengthMatch;
}

/**
 * Returns true and sends 415 when the request is a non-GET/DELETE method
 * and the Content-Type is not application/json.
 */
export function validateContentType(req, res) {
  if (req.method === "GET" || req.method === "DELETE" || req.method === "OPTIONS") return false;
  const ct = req.headers["content-type"] ?? "";
  if (ct.toLowerCase().startsWith("application/json")) return false;
  sendFormatted(
    req,
    res,
    415,
    buildErrorBody(415, ErrorCodes.UNSUPPORTED_MEDIA_TYPE, "Content-Type must be application/json", undefined, req),
  );
  return true;
}

/**
 * Buffer the request body once, enforcing the configured size limit.
 *
 * The result is memoised on the request because the body has to be read
 * twice: HMAC verification needs the exact bytes the client signed, and the
 * route handler still needs to parse them as JSON. A request stream can only
 * be consumed once, so the second reader would otherwise see an empty body.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {object} config
 * @returns {Promise<{tooLarge: boolean, buffer: Buffer}>}
 */
export async function readRawBody(req, config) {
  if (req.__rawBody !== undefined) return req.__rawBody;

  const remoteIp = () =>
    req.headers["x-forwarded-for"]?.split(",")[0] ||
    req.socket?.remoteAddress ||
    "unknown";

  // Check Content-Length header first
  const contentLength = req.headers["content-length"];
  if (contentLength !== undefined) {
    const length = Number.parseInt(contentLength, 10);
    if (length > config.maxBodyBytes) {
      logger.warn({
        remoteIp: remoteIp(),
        contentLength: length,
        limit: config.maxBodyBytes
      }, 'Payload too large (Content-Length check)');
      req.__rawBody = { tooLarge: true, buffer: Buffer.alloc(0) };
      return req.__rawBody;
    }
  }

  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > config.maxBodyBytes) {
      logger.warn({
        remoteIp: remoteIp(),
        totalBytes,
        limit: config.maxBodyBytes
      }, 'Payload too large (streaming check)');
      req.__rawBody = { tooLarge: true, buffer: Buffer.alloc(0) };
      return req.__rawBody;
    }
    chunks.push(chunk);
  }

  req.__rawBody = { tooLarge: false, buffer: Buffer.concat(chunks) };
  return req.__rawBody;
}

export async function readJson(req, config) {
  const { tooLarge, buffer } = await readRawBody(req, config);
  if (tooLarge) return { __payloadTooLarge: true };

  if (req.payloadEncryption) {
    const parsed = await decryptRequestJson(
      req,
      req.payloadEncryption.sessionStore,
      req.payloadEncryption.sessionId,
      req.payloadEncryption.ownerId,
      buffer,
    );
    req.loggedBody = { encrypted: true };
    return parsed;
  }
  if (buffer.length === 0) return {};
  const raw = buffer.toString("utf8");
  if (!raw.trim()) return {};
  const wellFormed =
    typeof raw.toWellFormed === "function"
      ? raw.toWellFormed()
      : raw.replace(
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
          "\uFFFD",
        );
  let parsed;
  try {
    parsed = JSON.parse(wellFormed);
  } catch {
    // Replace unescaped C0 control characters (excluding \t, \n, \r) that crash JSON.parse (#1067)
    // eslint-disable-next-line no-control-regex
    const escaped = wellFormed.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, (ch) =>
      `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    parsed = JSON.parse(escaped);
  }
  // Stashed for the access log, which runs on response finish and would
  // otherwise have no way to see a body that was already consumed here.
  req.loggedBody = parsed;
  return parsed;
}

export function sendJson(res, statusCode, body, headers = {}) {
  const encryption = res.payloadEncryption;
  const responseBody = encryption
    ? encryptSensitiveFields(body, {
        ...encryption,
        method: encryption.method,
        path: encryption.path,
        statusCode,
      })
    : body;
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    ...(encryption ? { "cache-control": "no-store" } : {}),
    ...headers,
  });
  res.end(JSON.stringify(responseBody));
}

export function sendText(res, statusCode, body, headers = {}) {
  res.writeHead(statusCode, {
    "content-type": "text/plain; version=0.0.4; charset=utf-8",
    ...headers,
  });
  res.end(body);
}

export const SUPPORTED_MEDIA_TYPES = [
  "application/json",
  "application/xml",
  "text/xml",
  "application/yaml",
  "application/x-yaml",
  "text/yaml",
  "text/x-yaml",
];

/**
 * Escape XML special characters.
 */
export function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Format a JavaScript object / value into an XML document string.
 */
export function toXml(data, rootElement = "response") {
  function serializeNode(value, tagName) {
    const tag = /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(tagName) ? tagName : "item";
    if (value === null || value === undefined) {
      return `<${tag}/>`;
    }
    if (typeof value === "boolean" || typeof value === "number") {
      return `<${tag}>${value}</${tag}>`;
    }
    if (typeof value === "string") {
      return `<${tag}>${escapeXml(value)}</${tag}>`;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return `<${tag}/>`;
      }
      const itemTagName = tag.endsWith("s") && tag.length > 1 ? tag.slice(0, -1) : "item";
      const elements = value.map((item) => serializeNode(item, itemTagName)).join("");
      return `<${tag}>${elements}</${tag}>`;
    }
    if (typeof value === "object") {
      const keys = Object.keys(value);
      if (keys.length === 0) {
        return `<${tag}/>`;
      }
      const elements = keys.map((key) => serializeNode(value[key], key)).join("");
      return `<${tag}>${elements}</${tag}>`;
    }
    return `<${tag}>${escapeXml(String(value))}</${tag}>`;
  }

  let body = "";
  if (data === null || data === undefined) {
    body = `<${rootElement}/>`;
  } else if (Array.isArray(data)) {
    const elements = data.map((item) => serializeNode(item, "item")).join("");
    body = `<${rootElement}>${elements}</${rootElement}>`;
  } else if (typeof data === "object") {
    const keys = Object.keys(data);
    const elements = keys.map((key) => serializeNode(data[key], key)).join("");
    body = `<${rootElement}>${elements}</${rootElement}>`;
  } else {
    body = `<${rootElement}>${escapeXml(String(data))}</${rootElement}>`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n${body}`;
}

/**
 * Format a JavaScript object / value into a YAML document string.
 */
export function toYaml(data, indent = 0) {
  const spaces = "  ".repeat(indent);

  if (data === null || data === undefined) {
    return "null";
  }
  if (typeof data === "boolean" || typeof data === "number") {
    return String(data);
  }
  if (typeof data === "string") {
    if (
      data === "" ||
      /[\n\r:#{}[\],&*!|>'%@`\\]/.test(data) ||
      /^(true|false|null|yes|no|on|off)$/i.test(data) ||
      /^[-+]?[0-9]+(\.[0-9]+)?$/.test(data)
    ) {
      return JSON.stringify(data);
    }
    return data;
  }
  if (Array.isArray(data)) {
    if (data.length === 0) return "[]";
    return data
      .map((item) => {
        if (typeof item === "object" && item !== null) {
          const itemYaml = toYaml(item, indent + 1);
          const trimmed = itemYaml.trimStart();
          return `${spaces}- ${trimmed}`;
        }
        return `${spaces}- ${toYaml(item, indent + 1)}`;
      })
      .join("\n");
  }
  if (typeof data === "object") {
    const entries = Object.entries(data);
    if (entries.length === 0) return "{}";
    return entries
      .map(([key, val]) => {
        const formattedKey = /^[a-zA-Z0-9_-]+$/.test(key)
          ? key
          : JSON.stringify(key);
        if (
          typeof val === "object" &&
          val !== null &&
          (Array.isArray(val) ? val.length > 0 : Object.keys(val).length > 0)
        ) {
          return `${spaces}${formattedKey}:\n${toYaml(val, indent + 1)}`;
        }
        return `${spaces}${formattedKey}: ${toYaml(val, indent + 1)}`;
      })
      .join("\n");
  }
  return String(data);
}

/**
 * Negotiate response content-type based on Accept header.
 * Returns standard media type string ("application/json", "application/xml", "application/yaml"),
 * or null if no acceptable media type is matched.
 */
export function negotiateContentType(acceptHeader) {
  if (!acceptHeader || acceptHeader.trim() === "") {
    return "application/json";
  }

  const parts = acceptHeader.split(",");
  const preferences = [];

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [mediaTypePart, ...params] = trimmed.split(";");
    const mediaType = mediaTypePart.trim().toLowerCase();
    let q = 1.0;
    for (const param of params) {
      const [k, v] = param.trim().split("=");
      if (k && k.trim() === "q" && v) {
        const parsedQ = parseFloat(v.trim());
        if (!isNaN(parsedQ)) q = parsedQ;
      }
    }
    if (q > 0) {
      preferences.push({ mediaType, q });
    }
  }

  // Sort by q factor descending
  preferences.sort((a, b) => b.q - a.q);

  for (const { mediaType } of preferences) {
    if (
      mediaType === "*/*" ||
      mediaType === "application/*" ||
      mediaType === "application/json"
    ) {
      return "application/json";
    }
    if (mediaType === "application/xml" || mediaType === "text/xml") {
      return "application/xml";
    }
    if (
      mediaType === "application/yaml" ||
      mediaType === "application/x-yaml" ||
      mediaType === "text/yaml" ||
      mediaType === "text/x-yaml"
    ) {
      return "application/yaml";
    }
    if (mediaType === "text/*") {
      return "text/xml";
    }
  }

  return null;
}

/**
 * Send a formatted response respecting content negotiation (JSON, XML, YAML).
 * Returns 406 Not Acceptable if client requested an unsupported format.
 */
export function sendFormatted(req, res, statusCode, body, headers = {}) {
  if (res.payloadEncryption) {
    return sendJson(res, statusCode, body, headers);
  }
  const accept = req?.headers ? req.headers["accept"] : undefined;
  const matchedFormat = negotiateContentType(accept);

  if (!matchedFormat) {
    res.writeHead(406, {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    });
    res.end(
      JSON.stringify(
        buildErrorBody(
          406,
          ErrorCodes.NOT_ACCEPTABLE,
          "Unsupported format requested in Accept header. Supported formats: application/json, application/xml, text/xml, application/yaml, text/yaml",
          {
            supportedFormats: [
              "application/json",
              "application/xml",
              "text/xml",
              "application/yaml",
              "text/yaml",
            ],
          },
          req,
        ),
      ),
    );
    return;
  }

  if (matchedFormat === "application/xml" || matchedFormat === "text/xml") {
    res.writeHead(statusCode, {
      "content-type": "application/xml; charset=utf-8",
      ...headers,
    });
    res.end(toXml(body));
    return;
  }

  if (
    matchedFormat === "application/yaml" ||
    matchedFormat === "application/x-yaml" ||
    matchedFormat === "text/yaml" ||
    matchedFormat === "text/x-yaml"
  ) {
    res.writeHead(statusCode, {
      "content-type": "application/yaml; charset=utf-8",
      ...headers,
    });
    res.end(toYaml(body));
    return;
  }

  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

export function notFound(res, req = null) {
  const body = buildErrorBody(404, ErrorCodes.NOT_FOUND, "Resource not found", undefined, req);
  if (req) {
    return sendFormatted(req, res, 404, body);
  }
  sendJson(res, 404, body);
}

/**
 * Send a 400 Bad Request response with a descriptive error code and message.
 *
 * Route handlers use this to turn malformed client input into a consistent
 * client error instead of letting an exception bubble up as a 500.
 *
 * @param {object} req - HTTP request object (for content negotiation)
 * @param {object} res - HTTP response object
 * @param {string} message - Human-readable description of the problem
 * @param {string} [code="BAD_REQUEST"] - Machine-readable error code
 * @param {object} [extra={}] - Additional fields to include in the body
 */
export function badRequest(req, res, message, code = ErrorCodes.BAD_REQUEST, extra = {}) {
  const body = buildErrorBody(400, code, message, extra, req);
  if (req) {
    return sendFormatted(req, res, 400, body);
  }
  sendJson(res, 400, body);
}

/**
 * Send a 400 response describing a malformed DID input.
 *
 * @param {object} req - HTTP request object (for content negotiation)
 * @param {object} res - HTTP response object
 * @param {*} did - The offending DID value supplied by the client
 * @param {string} [detail] - Optional extra detail about why it is invalid
 */
export function badDid(req, res, did, detail) {
  const message = detail
    ? `Invalid DID: ${detail}`
    : "Invalid DID: expected a string in the form did:<method>:<identifier>";
  return badRequest(req, res, message, ErrorCodes.INVALID_DID, {
    did: typeof did === "string" ? did : undefined,
  });
}

/**
 * Authenticate and authorize a request with optional scope requirements.
 * 
 * @param {object} req - HTTP request object
 * @param {object} res - HTTP response object
 * @param {object} config - Server configuration
 * @param {string[]} requiredScopes - Array of required scopes (e.g., ['credentials:write'])
 * @returns {boolean} True if authenticated and authorized, false otherwise
 */
export async function requireAuth(req, res, config, requiredScopes = []) {
  let pathname = "";
  try {
    pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    pathname = "";
  }
  const isAdminRequest =
    pathname === "/admin" || pathname.startsWith("/admin/") ||
    requiredScopes.some((scope) => scope.startsWith("admin:"));
  if (isAdminRequest && !isAdminIpAllowed(req, config)) {
    const allowlist = config.adminIpAllowlist ?? [];
    if (allowlist.length === 0 && config.adminIpAllowlistRequired === true) {
      sendFormatted(
        req,
        res,
        503,
        buildErrorBody(
          503,
          ErrorCodes.ADMIN_IP_ALLOWLIST_NOT_CONFIGURED,
          "Admin access is disabled until ADMIN_IP_ALLOWLIST is configured",
          undefined,
          req,
        ),
      );
    } else {
      sendFormatted(
        req,
        res,
        403,
        buildErrorBody(
          403,
          ErrorCodes.ADMIN_IP_NOT_ALLOWED,
          "This client address is not permitted to access admin endpoints",
          undefined,
          req,
        ),
      );
    }
    logger.warn(
      { clientIp: getClientAddress(req, config.trustProxy === true), pathname },
      "Blocked admin request from a non-allowlisted IP address",
    );
    return false;
  }

  const token =
    req.headers["x-api-key"] ||
    req.headers.authorization?.replace(/^Bearer\s+/i, "");
    
  if (!token) {
    sendFormatted(
      req,
      res,
      401,
      buildErrorBody(401, ErrorCodes.UNAUTHORIZED, "Missing API key", undefined, req),
    );
    return false;
  }

  // Signed JWTs are issuer credentials. Bind the Stellar public-key subject to
  // the request so handlers and rate limiting never trust client headers.
  if (isJwtToken(token)) {
    const verdict = verifyJwt(token, {
      secret: config.jwtSecret,
      publicKey: config.jwtPublicKey,
      algorithms: config.jwtAlgorithms,
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      clockSkewSeconds: config.jwtClockSkewSeconds ?? 30,
    });
    if (!verdict.ok) {
      const status = verdict.code === 'JWT_NOT_CONFIGURED' ? 503 : 401;
      sendJson(res, status, buildErrorBody(status, verdict.code, verdict.message, undefined, req));
      return false;
    }
    req.userId = verdict.auth.subject;
    req.issuer = verdict.auth.subject;
    req.apiKeyScopes = verdict.auth.scopes.length > 0 ? verdict.auth.scopes : ['*'];
    req.userTier = 'issuer';
    req.auth = { jwt: verdict.auth, claims: verdict.claims };
    if (requiredScopes.length > 0) {
      const hasWildcard = req.apiKeyScopes.includes('*');
      const hasAllScopes = requiredScopes.every((required) => hasWildcard || req.apiKeyScopes.includes(required));
      if (!hasAllScopes) {
        const missingScopes = requiredScopes.filter((scope) => !req.apiKeyScopes.includes(scope));
        sendJson(
          res,
          403,
          buildErrorBody(
            403,
            ErrorCodes.INSUFFICIENT_SCOPE,
            "API key does not have required permissions",
            { requiredScopes, missingScopes },
            req,
          ),
        );
        return false;
      }
    }
    return true;
  }

  // 1. Try validating with ApiKeyService if available
  if (config.apiKeyService) {
    const keyRecord = await config.apiKeyService.validateKey(token);
    if (keyRecord) {
      req.apiKeyId = keyRecord.id;
      req.apiKeyScopes = keyRecord.scopes || ['*'];
      req.userTier = keyRecord.tier || 'free';
      req.auth = { apiKey: keyRecord };

      if (requiredScopes.length > 0) {
        const hasWildcard = req.apiKeyScopes.includes('*');
        const hasAllScopes = requiredScopes.every(required => 
          hasWildcard || req.apiKeyScopes.includes(required)
        );
        
        if (!hasAllScopes) {
          const missingScopes = requiredScopes.filter(s => !req.apiKeyScopes.includes(s));
          sendJson(
            res,
            403,
            buildErrorBody(
              403,
              ErrorCodes.INSUFFICIENT_SCOPE,
              "API key does not have required permissions",
              { requiredScopes, missingScopes },
              req,
            ),
          );
          return false;
        }
      }
      return true;
    }
  }

  // 2. Fall back to an OAuth 2.0 access token (#744), issued via
  // /oauth/token. Checked after API keys so an operator can migrate a
  // deployment to OAuth without breaking existing API-key clients.
  if (config.oauthService) {
    const grant = await config.oauthService.validateAccessToken(token);
    if (grant) {
      req.apiKeyId = grant.id;
      req.apiKeyScopes = grant.scopes.length > 0 ? grant.scopes : ['*'];
      req.userTier = grant.tier;
      req.auth = { oauth: grant };

      if (requiredScopes.length > 0) {
        const hasWildcard = req.apiKeyScopes.includes('*');
        const hasAllScopes = requiredScopes.every((required) =>
          hasWildcard || req.apiKeyScopes.includes(required)
        );

        if (!hasAllScopes) {
          const missingScopes = requiredScopes.filter((s) => !req.apiKeyScopes.includes(s));
          sendJson(
            res,
            403,
            buildErrorBody(
              403,
              ErrorCodes.INSUFFICIENT_SCOPE,
              "OAuth token does not have required permissions",
              { requiredScopes, missingScopes },
              req,
            ),
          );
          return false;
        }
      }
      return true;
    }
  }

  if (!config.adminApiKey) {
    sendJson(
      res,
      503,
      buildErrorBody(
        503,
        ErrorCodes.SERVICE_UNAVAILABLE,
        "API key authentication is not configured",
        undefined,
        req,
      ),
    );
    return false;
  }
  
  // Parse API key record if it contains scope and/or tier information
  // Format: apiKey:scope1,scope2 or apiKey:tier:scope1,scope2 or just apiKey
  const parts = token.split(':');
  const keyPart = parts[0];
  let keyScopes = [];
  let userTier = req.headers['x-user-tier']?.toLowerCase() || 'free';

  if (parts.length === 2) {
    if (['free', 'pro', 'enterprise'].includes(parts[1].toLowerCase())) {
      userTier = parts[1].toLowerCase();
    } else {
      keyScopes = parts[1].split(',');
    }
  } else if (parts.length >= 3) {
    userTier = parts[1].toLowerCase();
    keyScopes = parts[2].split(',');
  }

  req.userTier = userTier;
  
  // Constant-time API key comparison to prevent timing side-channel attacks.
  if (!timingSafeCompare(keyPart, config.adminApiKey)) {
    sendFormatted(
      req,
      res,
      401,
      buildErrorBody(401, ErrorCodes.UNAUTHORIZED, "Invalid API key", undefined, req),
    );
    return false;
  }
  
  // If this is the admin key without scopes, grant full access
  if (parts.length === 1 || (parts.length === 2 && ['free', 'pro', 'enterprise'].includes(parts[1].toLowerCase()))) {
    req.apiKeyScopes = ['*'];
    return true;
  }
  
  // Check if required scopes are present
  if (requiredScopes.length > 0) {
    const hasWildcard = keyScopes.includes('*');
    const hasAllScopes = requiredScopes.every(required => 
      hasWildcard || keyScopes.includes(required)
    );
    
    if (!hasAllScopes) {
      const missingScopes = requiredScopes.filter(s => !keyScopes.includes(s));
      sendFormatted(
        req,
        res,
        403,
        buildErrorBody(
          403,
          ErrorCodes.INSUFFICIENT_SCOPE,
          "API key does not have required permissions",
          { requiredScopes, missingScopes },
          req,
        ),
      );
      return false;
    }
  }
  
  req.apiKeyScopes = keyScopes;
  return true;
}

/**
 * Legacy admin check - maintains backward compatibility
 */
export function requireAdmin(req, res, config) {
  return requireAuth(req, res, config, []);
}

/**
 * Determine the value for Access-Control-Allow-Origin.
 *
 * Returns `null` when the request must not receive CORS headers at all —
 * either nothing is allowed, or the request's origin is not on the list.
 *
 * @param {string|undefined} requestOrigin  - The request's Origin header
 * @param {string[]} allowedOrigins         - config.corsAllowedOrigins
 * @param {boolean} [credentials=false]     - config.corsCredentials
 * @returns {string|null}
 */
export function getAllowedOrigin(requestOrigin, allowedOrigins, credentials = false) {
  if (!allowedOrigins || allowedOrigins.length === 0) {
    return null;
  }
  if (allowedOrigins.includes("*")) {
    // With credentials enabled a wildcard is rejected by every browser, so the
    // request's own origin is reflected instead. Without credentials the
    // wildcard is returned as-is so responses stay cacheable across origins.
    if (!credentials) return "*";
    return requestOrigin ?? null;
  }
  if (requestOrigin && allowedOrigins.includes(requestOrigin)) {
    return requestOrigin;
  }
  return null;
}

/**
 * Set CORS headers on the response and detect preflight requests.
 *
 * Every value is driven by configuration: allowed origins, whether credentials
 * are permitted, the allowed methods and request headers, the headers exposed
 * to the client, and how long a browser may cache the preflight result.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {object} config
 * @returns {boolean} True when this is a preflight the caller should answer
 *   with 204.
 */
export function setCorsHeaders(req, res, config) {
  const requestOrigin = req.headers.origin;
  const credentials = config.corsCredentials === true;
  const allowedOrigin = getAllowedOrigin(
    requestOrigin,
    config.corsAllowedOrigins,
    credentials,
  );

  if (allowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    // Per the CORS spec, credentials cannot be used with a wildcard origin.
    // Only send the header when a specific (non-wildcard) origin is reflected.
    if (credentials && allowedOrigin !== "*") {
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
  }

  // Any response whose Allow-Origin depends on the request's Origin must not
  // be served from a shared cache to a different origin.
  if (!config.corsAllowedOrigins?.includes("*") || credentials) {
    res.setHeader("Vary", "Origin");
  }

  const exposedHeaders = config.corsExposedHeaders ?? [
    "X-Request-ID",
    "X-Correlation-ID",
    "Content-Type",
  ];
  if (exposedHeaders.length > 0) {
    res.setHeader("Access-Control-Expose-Headers", exposedHeaders.join(", "));
  }

  // Handle preflight OPTIONS
  if (req.method === "OPTIONS") {
    const methods = config.corsMethods ?? [
      "GET",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
    ];
    const allowedHeaders = config.corsAllowedHeaders ?? [
      "Content-Type",
      "Authorization",
      "X-API-Key",
      "X-Request-ID",
      "X-Correlation-ID",
      "X-Actor",
    ];
    res.setHeader("Access-Control-Allow-Methods", methods.join(", "));
    res.setHeader("Access-Control-Allow-Headers", allowedHeaders.join(", "));
    res.setHeader(
      "Access-Control-Max-Age",
      String(config.corsMaxAge ?? 86400),
    );
    return true; // Handled, respond with 204
  }

  return false; // Not a preflight, continue with actual request
}
