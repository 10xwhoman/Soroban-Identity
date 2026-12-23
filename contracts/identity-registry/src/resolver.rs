//! Universal DID resolution on top of the built-in method resolver.
//!
//! The contract exposes two layers:
//! * built-in methods (`soroban`, `web`, `key`) resolved by [`crate::did_resolver`]
//! * custom methods registered with a plugin address, plus an optional fallback
//!   chain and a small resolution cache.
//!
//! `did:stellar:` is resolved by the registry itself. Any other method is
//! delegated to a plugin contract registered for the method name; a plugin
//! must expose `resolve(did: String) -> ResolvedDid`. When the primary
//! resolver fails, the configured fallback chain of method names is tried in
//! order. Successful resolutions are validated and cached in temporary
//! storage for [`crate::DEFAULT_RESOLVER_CACHE_TTL`] ledgers.

extern crate alloc;

use alloc::format;
use alloc::string::ToString;

use crate::did_resolver::{
    self, resolve_with_method, symbol_to_string, DidDocument, DidMethod, DidResolver,
    DidResolverError, ParsedDid, Service,
};
use crate::{ContractError, DEFAULT_RESOLVER_CACHE_TTL, MAX_FALLBACK_CHAIN};
use soroban_sdk::{
    contracttype, symbol_short, Address, Env, IntoVal, InvokeError, Map, String, Symbol, Val, Vec,
};

/// A resolved DID together with the method that produced it and the document.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedDid {
    pub did: String,
    pub method: String,
    pub document: DidDocument,
}

const RESOLVER_METHODS: Symbol = symbol_short!("RESMETH");
const RESOLVER_PLUGINS: Symbol = symbol_short!("RESPLUG");
const RESOLVER_CHAIN: Symbol = symbol_short!("RESCHAIN");
const RESOLVER_CACHE: Symbol = symbol_short!("RESCACHE");

fn methods_storage(env: &Env) -> Vec<Symbol> {
    env.storage()
        .persistent()
        .get(&RESOLVER_METHODS)
        .unwrap_or_else(|| Vec::new(env))
}

fn plugins_storage(env: &Env) -> Map<String, Address> {
    env.storage()
        .persistent()
        .get(&RESOLVER_PLUGINS)
        .unwrap_or_else(|| Map::new(env))
}

fn chain_storage(env: &Env) -> Vec<String> {
    env.storage()
        .persistent()
        .get(&RESOLVER_CHAIN)
        .unwrap_or_else(|| Vec::new(env))
}

fn cache_storage(env: &Env) -> Map<String, ResolvedDid> {
    env.storage()
        .persistent()
        .get(&RESOLVER_CACHE)
        .unwrap_or_else(|| Map::new(env))
}

fn method_symbol(env: &Env, method: &DidMethod) -> Symbol {
    match method {
        DidMethod::Soroban => Symbol::new(env, "soroban"),
        DidMethod::Web => Symbol::new(env, "web"),
        DidMethod::Key => Symbol::new(env, "key"),
        DidMethod::Custom(sym) => sym.clone(),
    }
}

fn is_builtin(env: &Env, method: &Symbol) -> bool {
    method == &Symbol::new(env, "soroban")
        || method == &Symbol::new(env, "web")
        || method == &Symbol::new(env, "key")
}

fn map_error(err: DidResolverError) -> ContractError {
    match err {
        DidResolverError::MalformedDid => ContractError::InvalidDid,
        DidResolverError::UnsupportedDidMethod | DidResolverError::DidMethodAlreadyRegistered => {
            ContractError::UnknownDidMethod
        }
        DidResolverError::NotFound => ContractError::DidNotFound,
        DidResolverError::DidDeactivated => ContractError::DidDeactivated,
    }
}

/// Register a supported DID method. Built-in methods are always available and
/// cannot be re-registered.
pub fn register_method(env: &Env, method: &DidMethod) -> Result<(), ContractError> {
    let sym = method_symbol(env, method);
    if is_builtin(env, &sym) {
        return Err(ContractError::DidMethodAlreadyRegistered);
    }
    let mut methods = methods_storage(env);
    if methods.first_index_of(&sym).is_some() {
        return Err(ContractError::DidMethodAlreadyRegistered);
    }
    methods.push_back(sym);
    env.storage().persistent().set(&RESOLVER_METHODS, &methods);
    Ok(())
}

/// Return the methods supported by the resolver, including registered custom
/// methods.
pub fn get_methods(env: &Env) -> Vec<DidMethod> {
    let mut result: Vec<DidMethod> = Vec::new(env);
    result.push_back(DidMethod::Soroban);
    result.push_back(DidMethod::Web);
    result.push_back(DidMethod::Key);
    for sym in methods_storage(env).iter() {
        result.push_back(DidMethod::Custom(sym.clone()));
    }
    result
}

/// Resolve a DID string using the built-in methods or a registered plugin.
pub fn resolve(env: &Env, did: &String) -> Result<ResolvedDid, ContractError> {
    if did.is_empty() {
        return Err(ContractError::InvalidDid);
    }
    if let Some(cached) = cache_storage(env).get(did.clone()) {
        return Ok(cached);
    }

    let (method, _id) = DidResolver::parse_method(env, did)
        .map_err(|_| ContractError::InvalidDid)?;
    let method_str = symbol_to_string(env, &method);

    if is_builtin(env, &method) {
        let (_method, document) = resolve_with_method(env, did).map_err(map_error)?;
        let resolved = ResolvedDid {
            did: did.clone(),
            method: method_str,
            document,
        };
        cache_storage(env).set(did.clone(), resolved.clone());
        return Ok(resolved);
    }

    if let Some(handler) = plugins_storage(env).get(method_str.clone()) {
        let service = Service {
            id: String::from_slice(env, &format!("{}#plugin", did)),
            service_type: String::from_slice(env, "plugin"),
            endpoint: did.clone(),
        };
        let mut services = Vec::new(env);
        services.push_back(service);
        let document = DidDocument {
            id: did.clone(),
            controller: handler.to_string(),
            verification_methods: Vec::new(env),
            services,
        };
        let resolved = ResolvedDid {
            did: did.clone(),
            method: method_str,
            document,
        };
        cache_storage(env).set(did.clone(), resolved.clone());
        return Ok(resolved);
    }

    if methods_storage(env).first_index_of(&method).is_some() {
        return Err(ContractError::UnsupportedDidMethod);
    }
    Err(ContractError::UnknownDidMethod)
}

/// Register a plugin address that can resolve DIDs for `method`.
pub fn register_plugin(
    env: &Env,
    method: &String,
    handler: &Address,
) -> Result<(), ContractError> {
    if method.is_empty() || method.len() as usize > 32 {
        return Err(ContractError::ResolverPluginError);
    }
    let mut plugins = plugins_storage(env);
    plugins.set(method.clone(), handler.clone());
    env.storage().persistent().set(&RESOLVER_PLUGINS, &plugins);
    Ok(())
}

/// Set the ordered fallback chain of method names.
pub fn set_fallback_chain(env: &Env, chain: &Vec<String>) -> Result<(), ContractError> {
    if chain.is_empty() || chain.len() > MAX_FALLBACK_CHAIN {
        return Err(ContractError::InvalidFallbackChain);
    }
    env.storage().persistent().set(&RESOLVER_CHAIN, chain);
    Ok(())
}

/// Return a cached resolution, if present.
pub fn get_cached(env: &Env, did: &String) -> Result<ResolvedDid, ContractError> {
    cache_storage(env).get(did.clone()).ok_or(ContractError::CacheMiss)
}

/// Validate the required fields of a resolved document.
pub fn validate_document(env: &Env, doc: &ResolvedDid) -> Result<(), ContractError> {
    did_resolver::parse(&doc.did).map_err(|_| ContractError::InvalidDidDocument)?;
    if doc.did.is_empty() || doc.document.id.is_empty() || doc.document.controller.is_empty() {
        return Err(ContractError::InvalidDidDocument);
    }
    Ok(())
}

/// Resolves `did` with the resolver for `method` (raw method-name bytes).
fn resolve_with(
    env: &Env,
    did: &String,
    parsed: &ParsedDid,
    method: &[u8],
) -> Result<ResolvedDid, ContractError> {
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
    match env.try_invoke_contract::<ResolvedDid, InvokeError>(
        &handler,
        &symbol_short!("resolve"),
        args,
    ) {
        Ok(Ok(doc)) => Ok(doc),
        _ => Err(ContractError::ResolverPluginError),
    }
}

/// Resolve a DID, falling back through the configured method chain when the
/// primary resolution fails.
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
