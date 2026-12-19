/**
 * Central registry of machine-readable API error codes.
 *
 * Stability policy:
 *   Error codes are part of the public API contract. They are STABLE across
 *   releases and MUST NOT be renamed or removed without a deprecation period
 *   (at minimum one minor release where the old code is still emitted or
 *   accepted, plus documentation in the OpenAPI spec and changelog). New codes
 *   may be added at any time. Consumers (including the frontend error handler)
 *   should treat unknown codes as generic errors.
 *
 * Every 4xx/5xx response should be built with `buildErrorEnvelope` so that the
 * response shape stays consistent:
 *   { error_code, message, details?, request_id }
 */

'use strict';

/**
 * @typedef {Object} ErrorCodeDefinition
 * @property {string} code        Machine-readable code (stable identifier).
 * @property {number} status     Default HTTP status code.
 * @property {string} message    Default human-readable message.
 */

/** @type {Readonly<Record<string, ErrorCodeDefinition>>} */
const ERROR_CODES = Object.freeze({
  // ---- Generic / HTTP-level ----
  BAD_REQUEST: {
    code: 'BAD_REQUEST',
    status: 400,
    message: 'The request is malformed or contains invalid parameters.',
  },
  UNAUTHORIZED: {
    code: 'UNAUTHORIZED',
    status: 401,
    message: 'Authentication is required to access this resource.',
  },
  FORBIDDEN: {
    code: 'FORBIDDEN',
    status: 403,
    message: 'You do not have permission to perform this action.',
  },
  NOT_FOUND: {
    code: 'NOT_FOUND',
    status: 404,
    message: 'The requested resource was not found.',
  },
  METHOD_NOT_ALLOWED: {
    code: 'METHOD_NOT_ALLOWED',
    status: 405,
    message: 'The HTTP method is not allowed for this endpoint.',
  },
  CONFLICT: {
    code: 'CONFLICT',
    status: 409,
    message: 'The request conflicts with the current state of the resource.',
  },
  PAYLOAD_TOO_LARGE: {
    code: 'PAYLOAD_TOO_LARGE',
    status: 413,
    message: 'The request payload exceeds the maximum allowed size.',
  },
  UNSUPPORTED_MEDIA_TYPE: {
    code: 'UNSUPPORTED_MEDIA_TYPE',
    status: 415,
    message: 'The request media type is not supported.',
  },
  VALIDATION_ERROR: {
    code: 'VALIDATION_ERROR',
    status: 422,
    message: 'The request failed validation.',
  },
  RATE_LIMITED: {
    code: 'RATE_LIMITED',
    status: 429,
    message: 'Too many requests. Please try again later.',
  },

  // ---- DID / identity domain ----
  INVALID_DID: {
    code: 'INVALID_DID',
    status: 400,
    message: 'The provided DID is not valid.',
  },
  DID_NOT_FOUND: {
    code: 'DID_NOT_FOUND',
    status: 404,
    message: 'The requested DID could not be found.',
  },
  DID_ALREADY_EXISTS: {
    code: 'DID_ALREADY_EXISTS',
    status: 409,
    message: 'A DID with this identifier already exists.',
  },

  // ---- Attestation domain ----
  ATTESTATION_NOT_FOUND: {
    code: 'ATTESTATION_NOT_FOUND',
    status: 404,
    message: 'The requested attestation could not be found.',
  },
  ATTESTATION_EXPIRED: {
    code: 'ATTESTATION_EXPIRED',
    status: 410,
    message: 'The attestation has expired.',
  },
  ATTESTATION_REVOKED: {
    code: 'ATTESTATION_REVOKED',
    status: 410,
    message: 'The attestation has been revoked.',
  },
  INVALID_ATTESTATION: {
    code: 'INVALID_ATTESTATION',
    status: 400,
    message: 'The provided attestation is invalid.',
  },

  // ---- Crypto / payload domain ----
  PAYLOAD_ENCRYPTION_ERROR: {
    code: 'PAYLOAD_ENCRYPTION_ERROR',
    status: 500,
    message: 'Failed to encrypt the payload.',
  },
  PAYLOAD_DECRYPTION_ERROR: {
    code: 'PAYLOAD_DECRYPTION_ERROR',
    status: 400,
    message: 'Failed to decrypt the payload.',
  },

  // ---- Infrastructure / upstream ----
  RPC_UNAVAILABLE: {
    code: 'RPC_UNAVAILABLE',
    status: 503,
    message: 'The upstream RPC service is currently unavailable.',
  },
  UPSTREAM_TIMEOUT: {
    code: 'UPSTREAM_TIMEOUT',
    status: 504,
    message: 'The upstream service timed out.',
  },
  INTERNAL_SERVER_ERROR: {
    code: 'INTERNAL_SERVER_ERROR',
    status: 500,
    message: 'An unexpected internal server error occurred.',
  },
  SERVICE_UNAVAILABLE: {
    code: 'SERVICE_UNAVAILABLE',
    status: 503,
    message: 'The service is temporarily unavailable.',
  },
});

/**
 * Flat map of code string -> code string, for convenient access
 * (e.g. `ErrorCodes.DID_NOT_FOUND`).
 *
 * @type {Readonly<Record<string, string>>}
 */
const ErrorCodes = Object.freeze(
  Object.keys(ERROR_CODES).reduce((acc, key) => {
    acc[key] = ERROR_CODES[key].code;
    return acc;
  }, {})
);

/**
 * Look up the definition for an error code.
 *
 * @param {string} code
 * @returns {ErrorCodeDefinition | undefined}
 */
function getErrorCodeDefinition(code) {
  if (typeof code !== 'string') return undefined;
  return ERROR_CODES[code];
}

/**
 * Resolve the HTTP status for a code, falling back to 500 for unknown codes.
 *
 * @param {string} code
 * @returns {number}
 */
function getErrorStatus(code) {
  const def = getErrorCodeDefinition(code);
  return def ? def.status : 500;
}

/**
 * Resolve the default human-readable message for a code.
 *
 * @param {string} code
 * @returns {string}
 */
function getErrorMessage(code) {
  const def = getErrorCodeDefinition(code);
  return def ? def.message : ERROR_CODES.INTERNAL_SERVER_ERROR.message;
}

/**
 * Build the standard error envelope.
 *
 * Shape: { error_code, message, details?, request_id }
 *
 * @param {string} code - One of the codes in ERROR_CODES.
 * @param {Object} [options]
 * @param {string} [options.message]   - Override the default message.
 * @param {*}      [options.details]   - Optional structured details (omitted when undefined).
 * @param {string} [options.request_id] - Correlation ID matching the server log trace ID.
 * @returns {{ error_code: string, message: string, details?: *, request_id: string }}
 */
function buildErrorEnvelope(code, options = {}) {
  const { message, details, request_id } = options;

  const envelope = {
    error_code: typeof code === 'string' && code.length > 0 ? code : ErrorCodes.INTERNAL_SERVER_ERROR,
    message: typeof message === 'string' && message.length > 0 ? message : getErrorMessage(code),
    request_id: typeof request_id === 'string' && request_id.length > 0 ? request_id : '',
  };

  if (details !== undefined) {
    envelope.details = details;
  }

  return envelope;
}

/**
 * List of all known error codes, useful for OpenAPI schema generation.
 *
 * @returns {string[]}
 */
function listErrorCodes() {
  return Object.keys(ERROR_CODES);
}

module.exports = {
  ERROR_CODES,
  ErrorCodes,
  getErrorCodeDefinition,
  getErrorStatus,
  getErrorMessage,
  buildErrorEnvelope,
  listErrorCodes,
};