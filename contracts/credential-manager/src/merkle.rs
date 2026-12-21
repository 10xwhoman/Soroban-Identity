//! Credential batch Merkle trees (#1056).
//!
//! Trees use the same shape and pair hash as [`crate::batch::merkle_root`]:
//! leaves in the given order, SHA-256 over `left || right`, and an odd node at
//! the end of a level carried up unchanged. Proofs list the sibling at each
//! level where one exists, bottom-up, with a flag saying which side it is on.

use soroban_sdk::{contracttype, Address, BytesN, Env, Vec};

use crate::batch::{hash_merkle_pair, merkle_root};

/// A registered batch and its current root.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct MerkleBatch {
    pub batch_id: BytesN<32>,
    pub issuer: Address,
    pub root: BytesN<32>,
    pub leaf_count: u32,
    pub leaves: Vec<BytesN<32>>,
    pub updated_at: u64,
}

/// Inclusion proof for one credential id in a batch.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct MerkleProof {
    /// The credential id being proven.
    pub leaf: BytesN<32>,
    /// Sibling hashes from the leaf level upwards.
    pub siblings: Vec<BytesN<32>>,
    /// `sibling_on_left[i]` is true when `siblings[i]` is the left child.
    pub sibling_on_left: Vec<bool>,
}

/// Root over `leaves`; all-zero for an empty batch.
pub fn build_root(env: &Env, leaves: &Vec<BytesN<32>>) -> BytesN<32> {
    merkle_root(env, leaves)
}

/// Proof for `leaf`, or `None` when it is not in `leaves`.
pub fn build_proof(env: &Env, leaves: &Vec<BytesN<32>>, leaf: &BytesN<32>) -> Option<MerkleProof> {
    let mut index = leaves.first_index_of(leaf)?;
    let mut siblings = Vec::new(env);
    let mut sibling_on_left = Vec::new(env);
    let mut level = leaves.clone();

    while level.len() > 1 {
        let is_right = index % 2 == 1;
        let sibling_index = if is_right { index - 1 } else { index + 1 };
        // The last node of an odd level has no sibling and is carried up.
        if sibling_index < level.len() {
            siblings.push_back(level.get_unchecked(sibling_index));
            sibling_on_left.push_back(is_right);
        }

        let mut next = Vec::new(env);
        let mut i = 0;
        while i < level.len() {
            if i + 1 < level.len() {
                next.push_back(hash_merkle_pair(
                    env,
                    &level.get_unchecked(i),
                    &level.get_unchecked(i + 1),
                ));
            } else {
                next.push_back(level.get_unchecked(i));
            }
            i += 2;
        }
        level = next;
        index /= 2;
    }

    Some(MerkleProof {
        leaf: leaf.clone(),
        siblings,
        sibling_on_left,
    })
}

/// Folds `proof` up to a root and compares it with `root`. Malformed proofs
/// (mismatched vector lengths) are rejected rather than trapping.
pub fn verify_proof(env: &Env, root: &BytesN<32>, proof: &MerkleProof) -> bool {
    if proof.siblings.len() != proof.sibling_on_left.len() {
        return false;
    }
    let mut hash = proof.leaf.clone();
    for (sibling, on_left) in proof.siblings.iter().zip(proof.sibling_on_left.iter()) {
        hash = if on_left {
            hash_merkle_pair(env, &sibling, &hash)
        } else {
            hash_merkle_pair(env, &hash, &sibling)
        };
    }
    hash == *root
}
