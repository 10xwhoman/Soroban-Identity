use soroban_sdk::{symbol_short, Address, BytesN, Env, Symbol, Vec};
use crate::types::Credential;
use crate::keys::{CRED, cred_key};
use crate::revocation_registry::{
    self, RevocationProof, RevocationStats,
};
use crate::errors::ContractError;

pub fn revoke_credential(
    env: &Env,
    issuer: Address,
    credential_id: BytesN<32>,
) -> Result<(), ContractError> {
    issuer.require_auth();

    let key = cred_key(&credential_id);
    let mut cred: Credential = env
        .storage()
        .persistent()
        .get(&key)
        .ok_or(ContractError::CredentialNotFound)?;

    if cred.issuer != issuer {
        return Err(ContractError::Unauthorized);
    }

    // Idempotent-safe: an already-revoked credential returns an error instead
    // of panicking or silently succeeding.
    if cred.revoked {
        return Err(ContractError::AlreadyRevoked);
    }

    // Persist the revoked flag on the credential record *before* touching the
    // bitmap registry. If the registry call were to fail or panic, the
    // credential would otherwise be left in an inconsistent state where the
    // record claims it is still valid while the bitmap says it is revoked.
    cred.revoked = true;
    env.storage().persistent().set(&key, &cred);

    // Delegate to the bitmap-based revocation registry. The registry allocates
    // (or reuses) a bitmap index for the credential and sets the bit, which is
    // far cheaper than rewriting the full credential record.
    revocation_registry::revoke(env, &issuer, &credential_id, symbol_short!("unspec"));

    env.events().publish((CRED, symbol_short!("revoked")), credential_id);
    Ok(())
}

/// Issue #602: atomically revoke up to 50 credentials in one call.
///
/// Returns an error if `ids` contains more than 50 entries, if any credential
/// is not found, if the caller is not the issuer of every credential, or if
/// any credential is already revoked. No partial revocations are written.
pub fn revoke_credentials_batch(
    env: &Env,
    issuer: Address,
    ids: Vec<BytesN<32>>,
    reason: Symbol,
) -> Result<(), ContractError> {
    issuer.require_auth();
    if ids.len() > 50 {
        return Err(ContractError::BatchTooLarge);
    }

    // Validate the whole batch before writing anything so the operation stays
    // atomic: no partial revocations are persisted on failure.
    for id in ids.iter() {
        let key = cred_key(&id);
        let cred: Credential = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(ContractError::CredentialNotFound)?;
        if cred.issuer != issuer {
            return Err(ContractError::Unauthorized);
        }
        if cred.revoked {
            return Err(ContractError::AlreadyRevoked);
        }
    }

    // Mark every credential record as revoked first so the persistent state
    // and the bitmap registry can never disagree, even if the registry call
    // aborts partway through.
    for id in ids.iter() {
        let key = cred_key(&id);
        let mut cred: Credential = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(ContractError::CredentialNotFound)?;
        cred.revoked = true;
        env.storage().persistent().set(&key, &cred);
    }

    // Bitmap revocation is done in a single batched call for gas efficiency.
    revocation_registry::revoke_batch(env, &issuer, &ids, reason.clone());

    for id in ids.iter() {
        env.events().publish(
            (CRED, symbol_short!("revoked")),
            (id, issuer.clone(), reason.clone()),
        );
    }
    Ok(())
}

/// Returns true if the credential is marked revoked in the bitmap registry.
pub fn is_revoked(env: &Env, issuer: &Address, credential_id: &BytesN<32>) -> bool {
    revocation_registry::is_revoked(env, issuer, credential_id)
}

/// Generates a bitmap-based revocation proof for a credential.
pub fn generate_revocation_proof(
    env: &Env,
    issuer: &Address,
    credential_id: &BytesN<32>,
) -> RevocationProof {
    revocation_registry::generate_proof(env, issuer, credential_id)
}

/// Verifies a revocation proof against the on-chain bitmap state.
pub fn verify_revocation_proof(env: &Env, issuer: &Address, proof: &RevocationProof) -> bool {
    revocation_registry::verify_proof(env, issuer, proof)
}

/// Returns aggregate revocation statistics for an issuer.
pub fn revocation_stats(env: &Env, issuer: &Address) -> RevocationStats {
    revocation_registry::stats(env, issuer)
}

pub fn verify_credential(env: &Env, credential_id: BytesN<32>) -> bool {
    let key = cred_key(&credential_id);
    match env
        .storage()
        .persistent()
        .get::<(Symbol, BytesN<32>), Credential>(&key)
    {
        None => false,
        Some(cred) => {
            if cred.revoked
                || revocation_registry::is_revoked(env, &cred.issuer, &credential_id)
            {
                return false;
            }
            // Expiry edge case: a credential is considered expired once the
            // ledger timestamp reaches `expires_at` (inclusive), so a
            // credential expiring at timestamp T is invalid at T.
            if cred.expires_at > 0 && env.ledger().timestamp() >= cred.expires_at {
                return false;
            }
            true
        }
    }
}

/// Verifies a credential on behalf of a delegate without ever panicking.
///
/// Returns `false` for missing, revoked, or expired credentials and for
/// delegates that are not authorized by the credential's issuer.
pub fn verify_credential_as_delegate(
    env: &Env,
    delegate: Address,
    credential_id: BytesN<32>,
) -> bool {
    let key = cred_key(&credential_id);
    let cred: Credential = match env.storage().persistent().get(&key) {
        Some(c) => c,
        None => return false,
    };

    // Revoked credentials must always fail delegated verification, regardless
    // of whether the delegate is the issuer itself or an authorized delegate.
    if cred.revoked || revocation_registry::is_revoked(env, &cred.issuer, &credential_id) {
        return false;
    }

    if cred.issuer == delegate {
        return verify_credential(env, credential_id);
    }

    if !crate::delegation::is_delegate(env, &cred.issuer, &delegate) {
        return false;
    }

    verify_credential(env, credential_id)
}

/// Verifies a batch of credentials without ever panicking.
///
/// Returns a `Vec<bool>` aligned with `ids`; each entry is `false` for
/// missing, revoked, or expired credentials.
pub fn verify_credentials_batch(env: &Env, ids: Vec<BytesN<32>>) -> Vec<bool> {
    let mut results: Vec<bool> = Vec::new(env);
    for id in ids.iter() {
        results.push_back(verify_credential(env, id));
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::Env;

    fn setup_credential(
        env: &Env,
        issuer: &Address,
        credential_id: &BytesN<32>,
        expires_at: u64,
    ) {
        let cred = Credential {
            issuer: issuer.clone(),
            subject: Address::generate(env),
            revoked: false,
            expires_at,
            issued_at: env.ledger().timestamp(),
        };
        env.storage()
            .persistent()
            .set(&cred_key(credential_id), &cred);
    }

    #[test]
    fn revoked_credential_fails_delegated_verification() {
        let env = Env::default();
        env.mock_all_auths();
        let issuer = Address::generate(&env);
        let delegate = Address::generate(&env);
        let id = BytesN::from_array(&env, &[7u8; 32]);

        setup_credential(&env, &issuer, &id, 0);
        crate::delegation::add_delegate(&env, &issuer, &delegate);

        assert!(verify_credential_as_delegate(&env, delegate.clone(), id.clone()));

        revoke_credential(&env, issuer.clone(), id.clone()).unwrap();

        assert!(!verify_credential_as_delegate(&env, delegate.clone(), id.clone()));
        assert!(!verify_credential_as_delegate(&env, issuer.clone(), id.clone()));
        assert!(!verify_credential(&env, id.clone()));
    }

    #[test]
    fn double_revocation_returns_error_without_panicking() {
        let env = Env::default();
        env.mock_all_auths();
        let issuer = Address::generate(&env);
        let id = BytesN::from_array(&env, &[9u8; 32]);

        setup_credential(&env, &issuer, &id, 0);
        revoke_credential(&env, issuer.clone(), id.clone()).unwrap();
        let err = revoke_credential(&env, issuer.clone(), id.clone()).unwrap_err();
        assert_eq!(err, ContractError::AlreadyRevoked);
    }

    #[test]
    fn missing_credential_returns_error_without_panicking() {
        let env = Env::default();
        env.mock_all_auths();
        let issuer = Address::generate(&env);
        let id = BytesN::from_array(&env, &[3u8; 32]);

        let err = revoke_credential(&env, issuer.clone(), id.clone()).unwrap_err();
        assert_eq!(err, ContractError::CredentialNotFound);
        assert!(!verify_credential(&env, id.clone()));
        assert!(!verify_credential_as_delegate(&env, issuer, id));
    }

    #[test]
    fn expiry_edge_case_is_inclusive() {
        let env = Env::default();
        env.mock_all_auths();
        let issuer = Address::generate(&env);
        let id = BytesN::from_array(&env, &[5u8; 32]);
        let now = env.ledger().timestamp();

        setup_credential(&env, &issuer, &id, now + 10);
        assert!(verify_credential(&env, id.clone()));

        env.ledger().set_timestamp(now + 10);
        assert!(!verify_credential(&env, id));
    }

    #[test]
    fn batch_revocation_is_atomic_on_failure() {
        let env = Env::default();
        env.mock_all_auths();
        let issuer = Address::generate(&env);
        let id1 = BytesN::from_array(&env, &[1u8; 32]);
        let id2 = BytesN::from_array(&env, &[2u8; 32]);

        setup_credential(&env, &issuer, &id1, 0);
        // id2 intentionally missing.

        let mut ids = Vec::new(&env);
        ids.push_back(id1.clone());
        ids.push_back(id2.clone());

        let err = revoke_credentials_batch(&env, issuer.clone(), ids, symbol_short!("test"))
            .unwrap_err();
        assert_eq!(err, ContractError::CredentialNotFound);
        // No partial revocation should have been written.
        assert!(verify_credential(&env, id1));
    }

    #[test]
    fn batch_verification_handles_missing_and_revoked() {
        let env = Env::default();
        env.mock_all_auths();
        let issuer = Address::generate(&env);
        let id1 = BytesN::from_array(&env, &[11u8; 32]);
        let id2 = BytesN::from_array(&env, &[12u8; 32]);
        let missing = BytesN::from_array(&env, &[13u8; 32]);

        setup_credential(&env, &issuer, &id1, 0);
        setup_credential(&env, &issuer, &id2, 0);
        revoke_credential(&env, issuer.clone(), id2.clone()).unwrap();

        let mut ids = Vec::new(&env);
        ids.push_back(id1);
        ids.push_back(id2);
        ids.push_back(missing);

        let results = verify_credentials_batch(&env, ids);
        assert_eq!(results.len(), 3);
        assert!(results.get(0).unwrap());
        assert!(!results.get(1).unwrap());
        assert!(!results.get(2).unwrap());
    }
}
