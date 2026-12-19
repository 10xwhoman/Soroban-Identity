/**
 * Machine-readable SDK error codes exposed as a const object so callers can
 * reference codes without hard-coding strings.
 *
 * - `NOT_FOUND` — DID, credential, or reporter record does not exist
 * - `UNAUTHORIZED` — caller is not authorised for the requested operation
 * - `ALREADY_EXISTS` — creation conflicts with an existing record
 * - `INVALID_INPUT` — caller-provided data failed schema/shape validation
 * - `INVALID_ADDRESS` — address fails Stellar ed25519 format validation
 * - `INVALID_PROOF` — presentation proof.jws signature is invalid
 * - `INVALID_ARGUMENT` — a required argument is missing or malformed
 * - `NETWORK_ERROR` — generic transport or connection failure
 * - `NETWORK_TIMEOUT` — network call timed out before a response arrived
 * - `RPC_ERROR` — the RPC node returned an unexpected non-contract error
 * - `CONTRACT_ERROR` — contract returned a non-zero error code or simulation failed
 * - `CONTRACT_PANIC` — contract execution panicked (host environment error)
 * - `INSUFFICIENT_FEE` — transaction fee below network minimum
 * - `LEDGER_CLOSED` — ledger closed before the transaction was included
 * - `RATE_LIMITED` — request rate limit exhausted
 * - `TIMEOUT` — polling or overall operation timed out
 * - `BATCH_TOO_LARGE` — more than 50 credential IDs passed to revokeBatch
 * - `VALIDATION_ERROR` — retained for backwards-compatibility
 * - `UNKNOWN` — fallback when no other code fits
 *
 * Stability guarantee: these codes are part of the public API surface. They
 * must not be renamed or removed without a deprecation cycle (keep the old
 * code emitting for at least one release and document the replacement).
 */
export const SorobanErrorCodes = {
  NOT_FOUND: "NOT_FOUND",
  UNAUTHORIZED: "UNAUTHORIZED",
  ALREADY_EXISTS: "ALREADY_EXISTS",
  INVALID_INPUT: "INVALID_INPUT",
  INVALID_ADDRESS: "INVALID_ADDRESS",
  INVALID_PROOF: "INVALID_PROOF",
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  NETWORK_ERROR: "NETWORK_ERROR",
  NETWORK_TIMEOUT: "NETWORK_TIMEOUT",
  RPC_ERROR: "RPC_ERROR",
  CONTRACT_ERROR: "CONTRACT_ERROR",
  CONTRACT_PANIC: "CONTRACT_PANIC",
  INSUFFICIENT_FEE: "INSUFFICIENT_FEE",
  LEDGER_CLOSED: "LEDGER_CLOSED",
  RATE_LIMITED: "RATE_LIMITED",
  TIMEOUT: "TIMEOUT",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  BATCH_TOO_LARGE: "BATCH_TOO_LARGE",
  UNKNOWN: "UNKNOWN",
} as const;

export const IDENTITY_REGISTRY_ERRORS: Record<number, string> = {
  1: 'DID not found',
  2: 'DID is deactivated',
  3: 'Metadata key or value exceeds maximum length',
  4: 'Contract already initialized',
  5: 'Empty metadata not allowed',
  6: 'Unauthorized: caller is not the admin/controller',
  7: 'DID already exists for this address',
  39: 'Bulk identity resolution accepts at most 20 controllers',
};

export const CREDENTIAL_MANAGER_ERRORS: Record<number, string> = {
  1: 'Contract already initialized',
  2: 'Unauthorized issuer',
  3: 'Credential not found',
  4: 'Credential already revoked',
  5: 'Credential already exists',
  6: 'Contract not initialized',
  7: 'Unauthorized: caller is not the admin',
  8: 'Maximum number of issuers reached',
  9: 'Credential is expired',
  15: 'Batch size exceeds maximum of 50',
  // #731: time-locked activation error codes
  21: 'Activation time must be strictly in the future',
  22: 'Credential has not reached its activation time yet',
  23: 'Activation is already effective or credential was never time-locked',
  24: 'Activation has already been cancelled',
};

export const REPUTATION_ERRORS: Record<number, string> = {
  1: 'Contract already initialized',
  2: 'Reporter not registered',
  3: 'Rate limit exceeded for this reporter',
  4: 'Reason text exceeds maximum length',
  5: 'Contract not initialized',
  6: 'Unauthorized: caller is not the admin',
};

/**
 * Server-side structured error codes returned in the `error_code` field of
 * every 4xx/5xx API response.
 *
 * - `BAD_REQUEST` — request body or query parameters are malformed
 * - `INVALID_DID` — DID string does not match the expected did:stellar format
 * - `DID_NOT_FOUND` — no identity record exists for the requested DID
 * - `DID_DEACTIVATED` — the DID exists but has been deactivated
 * - `ATTESTATION_NOT_FOUND` — no attestation exists for the given identifier
 * - `ATTESTATION_EXPIRED` — the attestation exists but is past its expiry
 * - `CREDENTIAL_NOT_FOUND` — no credential exists for the given identifier
 * - `CREDENTIAL_REVOKED` — the credential exists but has been revoked
 * - `PAYLOAD_ENCRYPTION_ERROR` — payload could not be encrypted or decrypted
 * - `RPC_UNAVAILABLE` — upstream Stellar RPC node could not be reached
 * - `INTERNAL_SERVER_ERROR` — unexpected server-side failure
 *
 * Stability guarantee: codes are stable across releases. Do not rename or
 * remove a code without a deprecation cycle; add new codes instead.
 */
export const ApiErrorCodes = {
  BAD_REQUEST: "BAD_REQUEST",
  INVALID_DID: "INVALID_DID",
  DID_NOT_FOUND: "DID_NOT_FOUND",
  DID_DEACTIVATED: "DID_DEACTIVATED",
  ATTESTATION_NOT_FOUND: "ATTESTATION_NOT_FOUND",
  ATTESTATION_EXPIRED: "ATTESTATION_EXPIRED",
  CREDENTIAL_NOT_FOUND: "CREDENTIAL_NOT_FOUND",
  CREDENTIAL_REVOKED: "CREDENTIAL_REVOKED",
  PAYLOAD_ENCRYPTION_ERROR: "PAYLOAD_ENCRYPTION_ERROR",
  RPC_UNAVAILABLE: "RPC_UNAVAILABLE",
  INTERNAL_SERVER_ERROR: "INTERNAL_SERVER_ERROR",
} as const;

export type ApiErrorCode = (typeof ApiErrorCodes)[keyof typeof ApiErrorCodes];

/**
 * User-friendly messages for known API error codes, for use by frontend
 * error handlers. Unknown codes should fall back to the server-provided
 * `message` field.
 */
export const API_ERROR_MESSAGES: Record<string, string> = {
  [ApiErrorCodes.BAD_REQUEST]: "The request was malformed. Please check your input and try again.",
  [ApiErrorCodes.INVALID_DID]: "That DID is not in a valid format.",
  [ApiErrorCodes.DID_NOT_FOUND]: "We couldn't find an identity for that DID.",
  [ApiErrorCodes.DID_DEACTIVATED]: "This identity has been deactivated.",
  [ApiErrorCodes.ATTESTATION_NOT_FOUND]: "We couldn't find that attestation.",
  [ApiErrorCodes.ATTESTATION_EXPIRED]: "This attestation has expired.",
  [ApiErrorCodes.CREDENTIAL_NOT_FOUND]: "We couldn't find that credential.",
  [ApiErrorCodes.CREDENTIAL_REVOKED]: "This credential has been revoked.",
  [ApiErrorCodes.PAYLOAD_ENCRYPTION_ERROR]: "We couldn't process the encrypted payload. Please try again.",
  [ApiErrorCodes.RPC_UNAVAILABLE]: "The network is temporarily unavailable. Please try again shortly.",
  [ApiErrorCodes.INTERNAL_SERVER_ERROR]: "Something went wrong on our end. Please try again later.",
  [SorobanErrorCodes.UNAUTHORIZED]: "You are not authorized to perform this action.",
  [SorobanErrorCodes.RATE_LIMITED]: "Too many requests. Please slow down and try again.",
  [SorobanErrorCodes.NETWORK_TIMEOUT]: "The request timed out. Please try again.",
  [SorobanErrorCodes.UNKNOWN]: "An unexpected error occurred.",
};

/**
 * Resolve a user-friendly message for an API error code, falling back to the
 * provided server message (or a generic message) when the code is unknown.
 */
export function getApiErrorMessage(errorCode: string | undefined, fallback?: string): string {
  if (errorCode && errorCode in API_ERROR_MESSAGES) {
    return API_ERROR_MESSAGES[errorCode];
  }
  return fallback ?? API_ERROR_MESSAGES[SorobanErrorCodes.UNKNOWN];
}
