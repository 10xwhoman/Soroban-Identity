/**
 * On-chain attestation for linked GitHub accounts (#1548).
 *
 * When a wallet links a GitHub account, the server issues an attestation with claim
 * type `social.github` and the verified login as its value. Unlinking revokes that
 * attestation. The server issues and revokes with its own issuer identity
 * (SOROBAN_GITHUB_ATTESTATION_ISSUER). The issuer must be an authorised attestation issuer.
 */

export const GITHUB_CLAIM_TYPE = 'social.github';

export class GithubAttestationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GithubAttestationError';
    this.code = code;
  }
}

function succeeded(submission) {
  const status = String(submission?.status ?? '').toLowerCase();
  return (status === 'success' || status === 'confirmed') && !submission?.error;
}

/**
 * @param {object} deps
 * @param {object} deps.soroban - SorobanClient with buildAndSubmitAttestation,
 *   buildAndSubmitRevocation and getAttestationsForAccount.
 * @param {string} deps.issuer - Issuer address the server submits as.
 */
export function createGithubAttestationService({ soroban, issuer }) {
  if (!soroban || !issuer) {
    throw new GithubAttestationError('not_configured', 'GitHub attestations need a Soroban client and an issuer address.');
  }

  return {
    /**
     * Issue the attestation and return its on-chain ID.
     * The ID is not in the submission result, so it is looked up from the subject's attestations.
     */
    async issue(subject, login) {
      const submission = await soroban.buildAndSubmitAttestation(issuer, {
        subject,
        data: { [GITHUB_CLAIM_TYPE]: login },
      });
      if (!succeeded(submission)) {
        throw new GithubAttestationError('issue_failed', 'The GitHub attestation could not be recorded on chain.');
      }
      const records = await soroban.getAttestationsForAccount(subject);
      const match = records
        .filter((r) => !r.revoked && r.issuer === issuer && r.claims?.[GITHUB_CLAIM_TYPE] === login && r.id)
        .at(-1);
      if (!match) {
        throw new GithubAttestationError('id_not_found', 'The GitHub attestation was submitted but could not be found.');
      }
      return match.id;
    },

    /** Revoke a previously issued attestation. Throws if the revocation is not confirmed. */
    async revoke(attestationId) {
      const submission = await soroban.buildAndSubmitRevocation(attestationId, issuer);
      if (!succeeded(submission)) {
        throw new GithubAttestationError('revoke_failed', 'The GitHub attestation could not be revoked on chain.');
      }
      return true;
    },
  };
}
