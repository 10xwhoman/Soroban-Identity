//! Verifiable presentations (#1123).
//!
//! A holder bundles credential ids into a stored presentation, optionally bound
//! to a challenge and an expiry. Verification re-checks every bundled
//! credential through the contract's normal validity path, so a credential
//! revoked or suspended after the presentation was created fails it.

use soroban_sdk::{contracttype, symbol_short, xdr::ToXdr, Address, Bytes, BytesN, Env, String, Symbol, Vec};

use crate::{ContractError, CredentialManager};

const TTL_LEDGERS: u32 = 6_307_200;

#[contracttype]
#[derive(Clone)]
enum PresKey {
    Seq,
    Record(BytesN<32>),
    Template(BytesN<32>),
}

/// Proof format a presentation is created with.
#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PresentationProofFormat {
    Jwt,
    LdProof,
}

/// A server-issued challenge a presentation can be bound to.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PresentationChallenge {
    pub challenge: BytesN<32>,
    pub issued_at: u64,
    pub expires_at: u64,
}

/// A stored presentation.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PresentationRecord {
    pub presentation_id: BytesN<32>,
    pub holder: Address,
    pub credential_ids: Vec<BytesN<32>>,
    pub proof_format: PresentationProofFormat,
    pub challenge: Option<BytesN<32>>,
    pub disclosed_claims: Vec<String>,
    pub created_at: u64,
    /// `0` means the presentation never expires.
    pub expires_at: u64,
}

/// Outcome of [`verify`]. `reason` is `ok`, `expired`, `chal_mism` or
/// `bad_cred`; `failed_credentials` lists bundled ids that did not verify.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PresentationVerificationResult {
    pub presentation_id: BytesN<32>,
    pub valid: bool,
    pub reason: Symbol,
    pub failed_credentials: Vec<BytesN<32>>,
    pub verified_at: u64,
}

/// Reusable template describing which claims a presentation must disclose.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PresentationTemplate {
    pub template_id: BytesN<32>,
    pub holder: Address,
    pub name: String,
    pub proof_format: PresentationProofFormat,
    pub required_claims: Vec<String>,
    pub validity_secs: u64,
    pub created_at: u64,
}

fn persist<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &PresKey, value: &V) {
    env.storage().persistent().set(key, value);
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_LEDGERS, TTL_LEDGERS);
}

/// Stores a new presentation and returns its id, derived from the holder and
/// a contract-wide sequence number so ids never collide.
pub fn create(
    env: &Env,
    holder: &Address,
    credential_ids: &Vec<BytesN<32>>,
    proof_format: PresentationProofFormat,
    challenge: Option<BytesN<32>>,
    expires_at: u64,
    disclosed_claims: Vec<String>,
) -> BytesN<32> {
    let seq: u64 = env.storage().instance().get(&PresKey::Seq).unwrap_or(0);
    let next = seq.saturating_add(1);
    env.storage().instance().set(&PresKey::Seq, &next);

    let mut preimage = Bytes::new(env);
    preimage.append(&holder.clone().to_xdr(env));
    preimage.extend_from_array(&next.to_be_bytes());
    let presentation_id: BytesN<32> = env.crypto().sha256(&preimage).to_bytes();

    let record = PresentationRecord {
        presentation_id: presentation_id.clone(),
        holder: holder.clone(),
        credential_ids: credential_ids.clone(),
        proof_format,
        challenge,
        disclosed_claims,
        created_at: env.ledger().timestamp(),
        expires_at,
    };
    persist(env, &PresKey::Record(presentation_id.clone()), &record);
    presentation_id
}

pub fn get(env: &Env, presentation_id: &BytesN<32>) -> Option<PresentationRecord> {
    env.storage()
        .persistent()
        .get(&PresKey::Record(presentation_id.clone()))
}

/// Verifies a stored presentation. Errors only when it does not exist; every
/// other failure is reported in the result so callers can see why.
pub fn verify(
    env: &Env,
    presentation_id: &BytesN<32>,
    challenge: Option<BytesN<32>>,
) -> Result<PresentationVerificationResult, ContractError> {
    let record = get(env, presentation_id).ok_or(ContractError::PresentationNotFound)?;
    let now = env.ledger().timestamp();
    let mut failed = Vec::new(env);

    let reason = if record.expires_at != 0 && now >= record.expires_at {
        symbol_short!("expired")
    } else if record.challenge.is_some() && record.challenge != challenge {
        symbol_short!("chal_mism")
    } else {
        for id in record.credential_ids.iter() {
            if CredentialManager::verify_credential_checked(env, &id).is_err() {
                failed.push_back(id);
            }
        }
        if failed.is_empty() {
            symbol_short!("ok")
        } else {
            symbol_short!("bad_cred")
        }
    };

    Ok(PresentationVerificationResult {
        presentation_id: presentation_id.clone(),
        valid: reason == symbol_short!("ok"),
        reason,
        failed_credentials: failed,
        verified_at: now,
    })
}

/// Stores (or replaces) a presentation template.
pub fn register_template(
    env: &Env,
    holder: &Address,
    template_id: &BytesN<32>,
    name: String,
    proof_format: PresentationProofFormat,
    required_claims: Vec<String>,
    validity_secs: u64,
) {
    let template = PresentationTemplate {
        template_id: template_id.clone(),
        holder: holder.clone(),
        name,
        proof_format,
        required_claims,
        validity_secs,
        created_at: env.ledger().timestamp(),
    };
    persist(env, &PresKey::Template(template_id.clone()), &template);
}

pub fn get_template(env: &Env, template_id: &BytesN<32>) -> Option<PresentationTemplate> {
    env.storage()
        .persistent()
        .get(&PresKey::Template(template_id.clone()))
}
