//! String-based DID resolution (#1301).
//!
//! Parses `did:<method>:<id>` strings and resolves them against this
//! registry. Only the `stellar` method has on-chain documents; other methods
//! can be registered so callers can tell "unsupported" apart from "not found".
//!
//! Nothing here panics on caller input: malformed DIDs, unknown methods and
//! invalid Stellar addresses all surface as `ContractError`s.

use soroban_sdk::{contracttype, symbol_short, Address, Env, String, Symbol, Vec};

use crate::{ContractError, DidDocument, IdentityRegistry};

const METHODS: Symbol = symbol_short!("DIDMETHS");

/// Longest DID string accepted, in bytes.
pub const MAX_DID_LEN: usize = 256;
/// Longest method name accepted (also the Soroban `Symbol` limit).
const MAX_METHOD_LEN: usize = 32;

/// A DID method known to the resolver. `Soroban` is the `did:stellar:` method.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DidMethod {
    Soroban,
    Web,
    Key,
    Custom(Symbol),
}

/// A resolved DID: the input string, the method that handled it and the
/// registry document it resolved to.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedDid {
    pub did: String,
    pub method: DidMethod,
    pub document: DidDocument,
    pub resolved_at: u64,
}

/// A DID split into its method and method-specific id, held in a fixed buffer.
pub(crate) struct ParsedDid {
    buf: [u8; MAX_DID_LEN],
    method_start: usize,
    method_end: usize,
    len: usize,
}

impl ParsedDid {
    pub(crate) fn method(&self) -> &[u8] {
        &self.buf[self.method_start..self.method_end]
    }

    pub(crate) fn id(&self) -> &[u8] {
        &self.buf[self.method_end + 1..self.len]
    }
}

/// Splits `did:<method>:<id>`; both parts must be non-empty.
pub(crate) fn parse(did: &String) -> Result<ParsedDid, ContractError> {
    let len = did.len() as usize;
    if len == 0 || len > MAX_DID_LEN {
        return Err(ContractError::InvalidDid);
    }
    let mut buf = [0u8; MAX_DID_LEN];
    did.copy_into_slice(&mut buf[..len]);
    if len < 4 || &buf[..4] != b"did:" {
        return Err(ContractError::InvalidDid);
    }
    let method_start = 4;
    let method_end = buf[method_start..len]
        .iter()
        .position(|b| *b == b':')
        .map(|i| method_start + i)
        .ok_or(ContractError::InvalidDid)?;
    if method_end == method_start || method_end + 1 >= len {
        return Err(ContractError::InvalidDid);
    }
    Ok(ParsedDid {
        buf,
        method_start,
        method_end,
        len,
    })
}

/// Maps a method name to a [`DidMethod`]. Names that cannot be a `Symbol`
/// (too long or with characters outside `[A-Za-z0-9_]`) are unsupported.
pub(crate) fn method_from_name(env: &Env, name: &[u8]) -> Result<DidMethod, ContractError> {
    match name {
        b"stellar" | b"soroban" => return Ok(DidMethod::Soroban),
        b"web" => return Ok(DidMethod::Web),
        b"key" => return Ok(DidMethod::Key),
        _ => {}
    }
    if name.len() > MAX_METHOD_LEN
        || !name.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'_')
    {
        return Err(ContractError::UnsupportedDidMethod);
    }
    let name = core::str::from_utf8(name).map_err(|_| ContractError::UnsupportedDidMethod)?;
    Ok(DidMethod::Custom(Symbol::new(env, name)))
}

/// Decodes and checksums a Stellar account (`G…`) or contract (`C…`) strkey,
/// returning the address only when it is well formed. `Address::from_string`
/// traps on bad input, so it is only called after this check passes.
pub(crate) fn stellar_address(env: &Env, id: &[u8]) -> Result<Address, ContractError> {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    if id.len() != 56 {
        return Err(ContractError::InvalidDid);
    }
    let mut raw = [0u8; 35];
    let mut acc: u32 = 0;
    let mut bits = 0u32;
    let mut out = 0usize;
    for c in id {
        let v = ALPHABET
            .iter()
            .position(|a| a == c)
            .ok_or(ContractError::InvalidDid)? as u32;
        acc = (acc << 5) | v;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            raw[out] = (acc >> bits) as u8;
            out += 1;
            acc &= (1 << bits) - 1;
        }
    }
    // Version byte: account ids are 6 << 3, contract ids 2 << 3.
    if raw[0] != 6 << 3 && raw[0] != 2 << 3 {
        return Err(ContractError::InvalidDid);
    }
    let mut crc: u16 = 0;
    for byte in &raw[..33] {
        crc ^= (*byte as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    if raw[33] != (crc & 0xff) as u8 || raw[34] != (crc >> 8) as u8 {
        return Err(ContractError::InvalidDid);
    }
    let text = core::str::from_utf8(id).map_err(|_| ContractError::InvalidDid)?;
    Ok(Address::from_string(&String::from_str(env, text)))
}

/// Methods the resolver accepts; `stellar` is always present.
pub fn get_methods(env: &Env) -> Vec<DidMethod> {
    env.storage()
        .instance()
        .get(&METHODS)
        .unwrap_or_else(|| Vec::from_array(env, [DidMethod::Soroban]))
}

/// Adds `method` to the accepted set.
pub fn register_method(env: &Env, method: &DidMethod) -> Result<(), ContractError> {
    let mut methods = get_methods(env);
    if methods.contains(method) {
        return Err(ContractError::DidMethodAlreadyRegistered);
    }
    methods.push_back(method.clone());
    env.storage().instance().set(&METHODS, &methods);
    Ok(())
}

/// Resolves a `did:stellar:<address>` document from this registry.
pub(crate) fn resolve_stellar(env: &Env, did: &String, parsed: &ParsedDid) -> Result<ResolvedDid, ContractError> {
    let controller = stellar_address(env, parsed.id())?;
    let document = IdentityRegistry::resolve_did(env.clone(), controller)?;
    Ok(ResolvedDid {
        did: did.clone(),
        method: DidMethod::Soroban,
        document,
        resolved_at: env.ledger().timestamp(),
    })
}

/// Resolves `did` using the registered methods. Registered non-`stellar`
/// methods have no on-chain documents, so they resolve to `DidNotFound`.
pub fn resolve(env: &Env, did: &String) -> Result<ResolvedDid, ContractError> {
    let parsed = parse(did)?;
    let method = method_from_name(env, parsed.method())?;
    if !get_methods(env).contains(&method) {
        return Err(ContractError::UnsupportedDidMethod);
    }
    match method {
        DidMethod::Soroban => resolve_stellar(env, did, &parsed),
        _ => Err(ContractError::DidNotFound),
    }
}
