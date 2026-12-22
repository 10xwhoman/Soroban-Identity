// contracts/identity-registry/src/did_resolver.rs
//
// Minimal, `no_std`-safe DID string resolver. The previous implementation
// relied on `format!`/`to_string` (std-only) and did not compile for the
// contract target, which broke every fuzz target depending on this crate.

use soroban_sdk::{contracttype, Address, Bytes, Env, String, Symbol, Vec};

use crate::{ContractError, DidDocument, IdentityRegistry};

const METHODS: Symbol = soroban_sdk::symbol_short!("DIDMETHS");
const MAX_DID_LEN: u32 = 256;

/// A DID method known to the resolver, e.g. `stellar`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DidMethod {
    pub name: String,
}

/// Result of resolving a DID string.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedDid {
    pub did: String,
    pub method: String,
    pub document: DidDocument,
    pub resolved_at: u64,
}

fn stellar(env: &Env) -> DidMethod {
    DidMethod { name: String::from_str(env, "stellar") }
}

pub fn get_methods(env: &Env) -> Vec<DidMethod> {
    let mut methods: Vec<DidMethod> = env
        .storage()
        .instance()
        .get(&METHODS)
        .unwrap_or_else(|| Vec::new(env));
    if !methods.contains(stellar(env)) {
        methods.push_front(stellar(env));
    }
    methods
}

pub fn register_method(env: &Env, method: &DidMethod) -> Result<(), ContractError> {
    if method.name.len() == 0 || method.name.len() > 32 {
        return Err(ContractError::InvalidDid);
    }
    let methods = get_methods(env);
    if methods.contains(method.clone()) {
        return Err(ContractError::DidMethodAlreadyRegistered);
    }
    let mut stored = methods;
    stored.push_back(method.clone());
    env.storage().instance().set(&METHODS, &stored);
    Ok(())
}

/// Resolve a `did:<method>:<id>` string. Only `did:stellar:<address>` can be
/// resolved on-chain; other registered methods return `UnsupportedDidMethod`.
pub fn resolve(env: &Env, did: &String) -> Result<ResolvedDid, ContractError> {
    let len = did.len();
    if len == 0 || len > MAX_DID_LEN {
        return Err(ContractError::InvalidDid);
    }
    let mut buf = [0u8; MAX_DID_LEN as usize];
    let raw = &mut buf[..len as usize];
    did.copy_into_slice(raw);

    if !raw.starts_with(b"did:") {
        return Err(ContractError::InvalidDid);
    }
    let rest = &raw[4..];
    let sep = rest.iter().position(|b| *b == b':').ok_or(ContractError::InvalidDid)?;
    let (method_bytes, id_bytes) = (&rest[..sep], &rest[sep + 1..]);
    if method_bytes.is_empty() || id_bytes.is_empty() {
        return Err(ContractError::InvalidDid);
    }
    let method_str = core::str::from_utf8(method_bytes).map_err(|_| ContractError::InvalidDid)?;
    let method = DidMethod { name: String::from_str(env, method_str) };
    if !get_methods(env).contains(method.clone()) {
        return Err(ContractError::UnknownDidMethod);
    }
    if method_bytes != b"stellar" {
        return Err(ContractError::UnsupportedDidMethod);
    }
    // Stellar strkeys are 56 chars starting with G (account) or C (contract).
    if id_bytes.len() != 56 || !(id_bytes[0] == b'G' || id_bytes[0] == b'C') {
        return Err(ContractError::InvalidDid);
    }
    let controller = Address::from_string_bytes(&Bytes::from_slice(env, id_bytes));
    let document = IdentityRegistry::resolve_did(env.clone(), controller)?;
    Ok(ResolvedDid { did: did.clone(), method: method.name, document })
}
