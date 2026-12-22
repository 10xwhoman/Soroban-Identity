//! Issue #1056: Merkle trees over batches of credential ids.
use soroban_sdk::{contracttype, Address, Bytes, BytesN, Env, Vec};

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

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct MerkleProof {
    pub leaf: BytesN<32>,
    pub siblings: Vec<BytesN<32>>,
    pub sibling_on_left: Vec<bool>,
}

fn hash_pair(env: &Env, left: &BytesN<32>, right: &BytesN<32>) -> BytesN<32> {
    let mut buf = Bytes::from_array(env, &left.to_array());
    buf.append(&Bytes::from_array(env, &right.to_array()));
    env.crypto().sha256(&buf).into()
}

fn next_level(env: &Env, level: &Vec<BytesN<32>>) -> Vec<BytesN<32>> {
    let mut out = Vec::new(env);
    let mut i = 0;
    while i < level.len() {
        let l = level.get_unchecked(i);
        // Odd node out is paired with itself.
        let r = if i + 1 < level.len() { level.get_unchecked(i + 1) } else { l.clone() };
        out.push_back(hash_pair(env, &l, &r));
        i += 2;
    }
    out
}

pub fn build_root(env: &Env, leaves: &Vec<BytesN<32>>) -> BytesN<32> {
    if leaves.is_empty() {
        return BytesN::from_array(env, &[0u8; 32]);
    }
    let mut level = leaves.clone();
    while level.len() > 1 {
        level = next_level(env, &level);
    }
    level.get_unchecked(0)
}

pub fn build_proof(env: &Env, leaves: &Vec<BytesN<32>>, leaf: &BytesN<32>) -> Option<MerkleProof> {
    let mut idx = leaves.first_index_of(leaf)?;
    let mut siblings = Vec::new(env);
    let mut sibling_on_left = Vec::new(env);
    let mut level = leaves.clone();
    while level.len() > 1 {
        let is_right = idx % 2 == 1;
        let sib = if is_right {
            idx - 1
        } else if idx + 1 < level.len() {
            idx + 1
        } else {
            idx
        };
        siblings.push_back(level.get_unchecked(sib));
        sibling_on_left.push_back(is_right);
        level = next_level(env, &level);
        idx /= 2;
    }
    Some(MerkleProof { leaf: leaf.clone(), siblings, sibling_on_left })
}

pub fn verify_proof(env: &Env, root: &BytesN<32>, proof: &MerkleProof) -> bool {
    if proof.siblings.len() != proof.sibling_on_left.len() || proof.siblings.len() > 32 {
        return false;
    }
    let mut cur = proof.leaf.clone();
    for i in 0..proof.siblings.len() {
        let sib = proof.siblings.get_unchecked(i);
        cur = if proof.sibling_on_left.get_unchecked(i) {
            hash_pair(env, &sib, &cur)
        } else {
            hash_pair(env, &cur, &sib)
        };
    }
    &cur == root
}
