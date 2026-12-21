//! Universal DID resolver (#1120).
//!
//! `did:stellar:` is resolved by the registry itself. Any other method is
//! delegated to a plugin contract registered for the method name; a plugin
//! must expose `resolve(did: String) -> ResolvedDid`. When the primary
//! resolver fails, the configured fallback chain of method names is tried in
//! order. Successful resolutions are validated and cached in temporary
//! storage for [`crate::DEFAULT_RESOLVER_CACHE_TTL`] ledgers.

use soroban_sdk::{
    contracttype, symbol_short, Address, Env, IntoVal, InvokeError, String, Val, Vec,
};

use crate::did_resolver::{self, ParsedDid};
use crate::{ContractError, DEFAULT_RESOLVER_CACHE_TTL, MAX_FALLBACK_CHAIN};

pub use crate::did_resolver::ResolvedDid;

#[contracttype]
#[derive(Clone)]
enum ResolverKey {
    Plugin(String),
    Fallback,
    Cache(String),
}

/// Registers (or replaces) the plugin contract for `method`, e.g. `"key"`.
pub fn register_plugin(env: &Env, method: &String, handler: &Address) -> Result<(), ContractError> {
    if method.len() as usize > 32 {
        return Err(ContractError::ResolverPluginError);
    }
    env.storage()
        .instance()
        .set(&ResolverKey::Plugin(method.clone()), handler);
    Ok(())
}

/// Stores the ordered list of method names to try when resolution fails.
pub fn set_fallback_chain(env: &Env, chain: &Vec<String>) -> Result<(), ContractError> {
    if chain.is_empty() || chain.len() > MAX_FALLBACK_CHAIN {
        return Err(ContractError::InvalidFallbackChain);
    }
    env.storage().instance().set(&ResolverKey::Fallback, chain);
    Ok(())
}

/// The cached resolution for `did`, if present and unexpired.
pub fn get_cached(env: &Env, did: &String) -> Result<ResolvedDid, ContractError> {
    env.storage()
        .temporary()
        .get(&ResolverKey::Cache(did.clone()))
        .ok_or(ContractError::CacheMiss)
}

/// Checks the fields every resolved document must carry.
pub fn validate_document(env: &Env, doc: &ResolvedDid) -> Result<(), ContractError> {
    did_resolver::parse(&doc.did).map_err(|_| ContractError::InvalidDidDocument)?;
    if doc.document.id.is_empty() {
        return Err(ContractError::InvalidDidDocument);
    }
    if doc.resolved_at > env.ledger().timestamp() {
        return Err(ContractError::InvalidDidDocument);
    }
    Ok(())
}

/// Resolves `did` with the resolver for `method` (raw method-name bytes).
fn resolve_with(env: &Env, did: &String, parsed: &ParsedDid, method: &[u8]) -> Result<ResolvedDid, ContractError> {
    if method == b"stellar" {
        return did_resolver::resolve_stellar(env, did, parsed);
    }
    let name = core::str::from_utf8(method).map_err(|_| ContractError::UnknownDidMethod)?;
    let handler: Address = env
        .storage()
        .instance()
        .get(&ResolverKey::Plugin(String::from_str(env, name)))
        .ok_or(ContractError::UnknownDidMethod)?;
    let args: Vec<Val> = Vec::from_array(env, [did.into_val(env)]);
    match env.try_invoke_contract::<ResolvedDid, InvokeError>(&handler, &symbol_short!("resolve"), args) {
        Ok(Ok(doc)) => Ok(doc),
        _ => Err(ContractError::ResolverPluginError),
    }
}

/// Resolves any supported DID, consulting the cache first.
pub fn resolve_universal(env: &Env, did: &String) -> Result<ResolvedDid, ContractError> {
    if let Ok(cached) = get_cached(env, did) {
        return Ok(cached);
    }
    let parsed = did_resolver::parse(did)?;

    let mut result = resolve_with(env, did, &parsed, parsed.method());
    if result.is_err() {
        let chain: Vec<String> = env
            .storage()
            .instance()
            .get(&ResolverKey::Fallback)
            .unwrap_or_else(|| Vec::new(env));
        if !chain.is_empty() {
            result = Err(ContractError::DidNotFound);
            for method in chain.iter() {
                let len = method.len() as usize;
                if len == 0 || len > 32 {
                    continue;
                }
                let mut buf = [0u8; 32];
                method.copy_into_slice(&mut buf[..len]);
                if &buf[..len] == parsed.method() {
                    continue;
                }
                if let Ok(doc) = resolve_with(env, did, &parsed, &buf[..len]) {
                    result = Ok(doc);
                    break;
                }
            }
        }
    }

    let doc = result?;
    validate_document(env, &doc)?;
    let key = ResolverKey::Cache(did.clone());
    env.storage().temporary().set(&key, &doc);
    env.storage()
        .temporary()
        .extend_ttl(&key, DEFAULT_RESOLVER_CACHE_TTL, DEFAULT_RESOLVER_CACHE_TTL);
    Ok(doc)
}
