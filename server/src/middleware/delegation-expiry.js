import { sendJson } from "../http-utils.js";

export const DELEGATE_ADDRESS_HEADER = "x-delegate-address";
export const DELEGATION_SUBJECT_HEADER = "x-delegation-subject";
export const CREDENTIAL_ID_HEADER = "x-credential-id";

function headerValue(req, name) {
  const raw = req?.headers?.[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Server-side delegation expiry enforcement (#1495).
 *
 * A request that claims to act through a delegation identifies itself with
 * `x-delegate-address` and `x-delegation-subject` (plus an optional
 * `x-credential-id` when the grant is scoped to one credential). Before this
 * check existed, expiry was only enforced inside the contract, so the API
 * accepted requests from expired/revoked delegate keys on every route that
 * did not itself invoke the contract. This middleware asks the contract —
 * via `soroban.isDelegateAuthorized`, which wraps `is_delegate_authorized`
 * and therefore applies the contract's revoked/expired/scoping rules — and
 * rejects the request before any routing when the grant is not active.
 *
 * Requests carrying neither delegate header are not delegation requests and
 * pass through untouched, so ordinary API-key/JWT traffic is unaffected.
 * A request carrying only one of the two headers is malformed as a
 * delegation claim and is rejected rather than silently downgraded.
 *
 * Fail-closed: if the delegation cannot be verified (no verifier wired, or
 * the contract call throws / returns something unparseable), the request is
 * rejected with 503 instead of being let through unverified.
 *
 * Caveat: these headers identify the claimed delegation; they do not by
 * themselves prove control of the delegate key. This check complements the
 * existing authentication (API key / JWT / request signing) — it ensures an
 * expired or revoked grant cannot be used, it does not replace proving who
 * the caller is.
 *
 * Returns true when the request was rejected (response already sent), false
 * when it may continue to routing.
 */
export function createDelegationExpiryMiddleware({
  soroban = null,
  verifyDelegate = null,
  verifier = null,
  logger = null,
} = {}) {
  const verify =
    verifyDelegate ??
    verifier ??
    (typeof soroban?.isDelegateAuthorized === "function"
      ? (subject, delegate, credentialId) =>
          soroban.isDelegateAuthorized(subject, delegate, credentialId)
      : null);

  return async function delegationExpiryMiddleware(req, res) {
    const delegate = headerValue(req, DELEGATE_ADDRESS_HEADER);
    const subject = headerValue(req, DELEGATION_SUBJECT_HEADER);
    const credentialId = headerValue(req, CREDENTIAL_ID_HEADER) ?? undefined;

    if (!delegate && !subject) return false;

    if (!delegate || !subject) {
      sendJson(res, 403, {
        error: "forbidden",
        code: "DELEGATION_EXPIRED_OR_UNAUTHORIZED",
        message:
          "Delegated requests must provide both x-delegate-address and x-delegation-subject.",
      });
      return true;
    }

    if (!verify) {
      logger?.warn?.(
        { subject, delegate },
        "Delegation verification unavailable; rejecting delegated request",
      );
      sendJson(res, 503, {
        error: "service_unavailable",
        code: "DELEGATION_VERIFICATION_UNAVAILABLE",
        message: "Delegation could not be verified. Try again later.",
      });
      return true;
    }

    let authorized;
    try {
      authorized = await verify(subject, delegate, credentialId);
    } catch (error) {
      logger?.warn?.(
        { subject, delegate, error: error?.message ?? String(error) },
        "Delegation verification failed; rejecting delegated request",
      );
      sendJson(res, 503, {
        error: "service_unavailable",
        code: "DELEGATION_VERIFICATION_UNAVAILABLE",
        message: "Delegation could not be verified. Try again later.",
      });
      return true;
    }

    if (authorized !== true) {
      sendJson(res, 403, {
        error: "forbidden",
        code: "DELEGATION_EXPIRED_OR_UNAUTHORIZED",
        message:
          "The delegation for this delegate is expired, revoked, or does not cover this credential.",
      });
      return true;
    }

    return false;
  };
}
