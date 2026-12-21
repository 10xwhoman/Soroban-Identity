//! Credential escrow (#1057).
//!
//! A credential holder deposits a credential for a beneficiary under a set of
//! conditions. The depositor can release it once every condition is met, or
//! take it back (refund) once any condition has definitively failed. Either
//! party can dispute an active escrow; the admin then resolves it.
//!
//! Storage, auth and events live in the contract (`lib.rs`); this module only
//! defines the types and evaluates conditions.

use soroban_sdk::{contracttype, Address, BytesN, Env, String, Vec};

use crate::{ContractError, Credential, CredentialManager};

/// A condition attached to an escrow.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EscrowCondition {
    /// Met once the ledger timestamp reaches the given time.
    ReleaseAfter(u64),
    /// Fails once the ledger timestamp reaches the given time (escrow lapses).
    ExpiresAt(u64),
    /// Met while the escrowed credential is unrevoked; fails once revoked.
    CredentialValid,
}

/// Lifecycle state of an escrow.
#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EscrowStatus {
    Active,
    Disputed,
    Released,
    Refunded,
}

/// A stored escrow.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct EscrowRecord {
    pub escrow_id: u64,
    pub depositor: Address,
    pub beneficiary: Address,
    pub credential_id: BytesN<32>,
    pub conditions: Vec<EscrowCondition>,
    pub status: EscrowStatus,
    pub created_at: u64,
    /// `0` until the escrow is released or refunded.
    pub resolved_at: u64,
    pub disputed_by: Option<Address>,
    pub dispute_reason: Option<String>,
}

/// Rejects conditions that are already decided at deposit time.
pub fn validate_condition(env: &Env, condition: &EscrowCondition) -> Result<(), ContractError> {
    let now = env.ledger().timestamp();
    match condition {
        EscrowCondition::ReleaseAfter(at) | EscrowCondition::ExpiresAt(at) if *at <= now => {
            Err(ContractError::InvalidReleaseCondition)
        }
        _ => Ok(()),
    }
}

pub fn build_record(
    _env: &Env,
    escrow_id: u64,
    depositor: Address,
    beneficiary: Address,
    credential_id: BytesN<32>,
    conditions: Vec<EscrowCondition>,
    now: u64,
) -> EscrowRecord {
    EscrowRecord {
        escrow_id,
        depositor,
        beneficiary,
        credential_id,
        conditions,
        status: EscrowStatus::Active,
        created_at: now,
        resolved_at: 0,
        disputed_by: None,
        dispute_reason: None,
    }
}

fn credential_valid(env: &Env, credential_id: &BytesN<32>) -> bool {
    env.storage()
        .persistent()
        .get::<_, Credential>(&CredentialManager::cred_key(credential_id))
        .map(|c| !c.revoked)
        .unwrap_or(false)
}

/// True when every condition is met (and none has failed).
pub fn conditions_satisfied(env: &Env, record: &EscrowRecord) -> bool {
    let now = env.ledger().timestamp();
    record.conditions.iter().all(|c| match c {
        EscrowCondition::ReleaseAfter(at) => now >= at,
        EscrowCondition::ExpiresAt(at) => now < at,
        EscrowCondition::CredentialValid => credential_valid(env, &record.credential_id),
    })
}

/// True when some condition can no longer be met.
pub fn conditions_failed(env: &Env, record: &EscrowRecord) -> bool {
    let now = env.ledger().timestamp();
    record.conditions.iter().any(|c| match c {
        EscrowCondition::ReleaseAfter(_) => false,
        EscrowCondition::ExpiresAt(at) => now >= at,
        EscrowCondition::CredentialValid => !credential_valid(env, &record.credential_id),
    })
}
