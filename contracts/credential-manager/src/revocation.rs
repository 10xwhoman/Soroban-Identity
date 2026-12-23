//! Per-issuer bitmap revocation list (#1199).
//!
//! Every credential an issuer revokes is assigned a stable slot in that
//! issuer's bitmap the first time it is seen. Slot `n` lives in word `n / 64`
//! at bit `n % 64`. A proof carries the word containing the credential's bit;
//! it verifies when that word still matches the stored one, so a proof taken
//! before a later change to the same word is reported as stale (`false`).
//!
//! All functions return `Result` / `Option` instead of panicking so malformed
//! state surfaces as a `ContractError` the fuzz targets can observe.

use soroban_sdk::{contracttype, Address, BytesN, Env, Map};

use crate::ContractError;

/// Bits per bitmap word.
pub const BITS_PER_WORD: u32 = 64;

/// TTL for bitmap entries (~1 year of ledgers at 5s).
const TTL_LEDGERS: u32 = 6_307_200;

#[contracttype]
#[derive(Clone)]
enum RevBitKey {
    /// Slot assigned to a credential in an issuer's bitmap.
    Slot(Address, BytesN<32>),
    /// Next free slot for an issuer.
    NextSlot(Address),
    /// Bitmap word `index` for an issuer.
    Word(Address, u32),
    /// Revocation reason recorded for a credential.
    Reason(Address, BytesN<32>),
    /// Aggregate counters for an issuer.
    Stats(Address),
}

/// Proof that a credential's bit is (or is not) set in an issuer's bitmap.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct RevocationProof {
    pub credential_id: BytesN<32>,
    /// Slot index assigned to the credential.
    pub index: u32,
    /// Index of the bitmap word containing the credential's bit.
    pub word_index: u32,
    /// Bit position (0..63) within `word`.
    pub bit_index: u32,
    /// The bitmap word at the time the proof was generated.
    pub word: u64,
    /// Whether the bit is set (credential revoked).
    pub revoked: bool,
    /// Reason code recorded for the revocation, `0` when not revoked.
    pub reason: u32,
}

/// Aggregate revocation statistics for an issuer.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct RevocationStats {
    pub issuer: Address,
    /// Number of credentials currently revoked in the bitmap.
    pub total_revoked: u32,
    /// Number of bitmap words currently allocated.
    pub word_count: u32,
    /// Revocation counts keyed by reason code.
    pub by_reason: Map<u32, u32>,
}

/// Low-level bitmap page statistics for an issuer.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct RevocationBitmapStats {
    pub issuer: Address,
    /// Slots assigned so far.
    pub tracked: u32,
    /// Words allocated (`ceil(tracked / 64)`).
    pub word_count: u32,
    /// Bits currently set across all words.
    pub set_bits: u32,
    /// Slots the allocated words could hold.
    pub capacity: u32,
}

/// Revocation status of a single credential.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct RevocationStatus {
    pub credential_id: BytesN<32>,
    pub revoked: bool,
    pub reason_code: u32,
}

fn bump<K: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &K) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_LEDGERS, TTL_LEDGERS);
}

fn load_stats(env: &Env, issuer: &Address) -> RevocationStats {
    env.storage()
        .persistent()
        .get(&RevBitKey::Stats(issuer.clone()))
        .unwrap_or(RevocationStats {
            issuer: issuer.clone(),
            total_revoked: 0,
            word_count: 0,
            by_reason: Map::new(env),
        })
}

fn slot_of(env: &Env, issuer: &Address, credential_id: &BytesN<32>) -> Option<u32> {
    env.storage()
        .persistent()
        .get(&RevBitKey::Slot(issuer.clone(), credential_id.clone()))
}

fn word_at(env: &Env, issuer: &Address, word_index: u32) -> u64 {
    env.storage()
        .persistent()
        .get(&RevBitKey::Word(issuer.clone(), word_index))
        .unwrap_or(0)
}

/// Sets the credential's bit in the issuer's bitmap, assigning a slot on first
/// use. Idempotent: revoking an already-set bit leaves counters unchanged.
pub fn mark_revoked(
    env: &Env,
    issuer: &Address,
    credential_id: &BytesN<32>,
    reason: u32,
) -> Result<(), ContractError> {
    let slot = match slot_of(env, issuer, credential_id) {
        Some(s) => s,
        None => {
            let next_key = RevBitKey::NextSlot(issuer.clone());
            let next: u32 = env.storage().persistent().get(&next_key).unwrap_or(0);
            let following = next.checked_add(1).ok_or(ContractError::InvalidInput)?;
            env.storage().persistent().set(&next_key, &following);
            bump(env, &next_key);
            let slot_key = RevBitKey::Slot(issuer.clone(), credential_id.clone());
            env.storage().persistent().set(&slot_key, &next);
            bump(env, &slot_key);
            next
        }
    };

    let word_index = slot / BITS_PER_WORD;
    let mask = 1u64 << (slot % BITS_PER_WORD);
    let word = word_at(env, issuer, word_index);
    if word & mask != 0 {
        return Ok(());
    }

    let word_key = RevBitKey::Word(issuer.clone(), word_index);
    env.storage().persistent().set(&word_key, &(word | mask));
    bump(env, &word_key);

    let reason_key = RevBitKey::Reason(issuer.clone(), credential_id.clone());
    env.storage().persistent().set(&reason_key, &reason);
    bump(env, &reason_key);

    let mut stats = load_stats(env, issuer);
    stats.total_revoked = stats.total_revoked.saturating_add(1);
    stats.word_count = stats.word_count.max(word_index.saturating_add(1));
    let count = stats.by_reason.get(reason).unwrap_or(0);
    stats.by_reason.set(reason, count.saturating_add(1));
    let stats_key = RevBitKey::Stats(issuer.clone());
    env.storage().persistent().set(&stats_key, &stats);
    bump(env, &stats_key);
    Ok(())
}

/// Whether the credential's bit is set. Unknown credentials are not revoked.
pub fn is_revoked(
    env: &Env,
    issuer: &Address,
    credential_id: &BytesN<32>,
) -> Result<bool, ContractError> {
    Ok(match slot_of(env, issuer, credential_id) {
        Some(slot) => {
            word_at(env, issuer, slot / BITS_PER_WORD) & (1u64 << (slot % BITS_PER_WORD)) != 0
        }
        None => false,
    })
}

/// Builds a proof for a credential that has a slot; `None` when the issuer's
/// bitmap has never tracked it.
pub fn build_proof(
    env: &Env,
    issuer: &Address,
    credential_id: &BytesN<32>,
) -> Result<Option<RevocationProof>, ContractError> {
    let Some(slot) = slot_of(env, issuer, credential_id) else {
        return Ok(None);
    };
    let word_index = slot / BITS_PER_WORD;
    let bit_index = slot % BITS_PER_WORD;
    let word = word_at(env, issuer, word_index);
    let revoked = word & (1u64 << bit_index) != 0;
    let reason = if revoked {
        env.storage()
            .persistent()
            .get(&RevBitKey::Reason(issuer.clone(), credential_id.clone()))
            .unwrap_or(0)
    } else {
        0
    };
    Ok(Some(RevocationProof {
        credential_id: credential_id.clone(),
        index: slot,
        word_index,
        bit_index,
        word,
        revoked,
        reason,
    }))
}

/// Checks a proof against the issuer's current bitmap. Rejects proofs whose
/// slot, coordinates or word no longer match, or that are internally
/// inconsistent (claimed `revoked` disagrees with the bit in `word`).
pub fn verify_proof(
    env: &Env,
    issuer: &Address,
    proof: &RevocationProof,
) -> Result<bool, ContractError> {
    if proof.bit_index >= BITS_PER_WORD {
        return Ok(false);
    }
    let Some(slot) = slot_of(env, issuer, &proof.credential_id) else {
        return Ok(false);
    };
    if slot != proof.index
        || proof.word_index != slot / BITS_PER_WORD
        || proof.bit_index != slot % BITS_PER_WORD
    {
        return Ok(false);
    }
    let bit_set = proof.word & (1u64 << proof.bit_index) != 0;
    if bit_set != proof.revoked {
        return Ok(false);
    }
    Ok(word_at(env, issuer, proof.word_index) == proof.word)
}

/// Aggregate statistics for an issuer.
pub fn stats(env: &Env, issuer: &Address) -> RevocationStats {
    load_stats(env, issuer)
}

/// Bitmap occupancy for an issuer.
pub fn bitmap_stats(env: &Env, issuer: &Address) -> RevocationBitmapStats {
    let tracked: u32 = env
        .storage()
        .persistent()
        .get(&RevBitKey::NextSlot(issuer.clone()))
        .unwrap_or(0);
    let word_count = tracked.div_ceil(BITS_PER_WORD);
    let mut set_bits = 0u32;
    for i in 0..word_count {
        set_bits = set_bits.saturating_add(word_at(env, issuer, i).count_ones());
    }
    RevocationBitmapStats {
        issuer: issuer.clone(),
        tracked,
        word_count,
        set_bits,
        capacity: word_count.saturating_mul(BITS_PER_WORD),
    }
}
