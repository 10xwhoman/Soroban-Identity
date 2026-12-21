//! Off-chain data oracles (#1124).
//!
//! The admin registers oracle nodes and data feed schemas. A requester opens a
//! request against a feed; the feed's primary node (the first active node in
//! the fallback list, or any active registered node when no list is set) or a
//! configured fallback fulfils it via `oracle_callback`. Responses older than
//! the feed's `max_staleness` are reported as stale.
//!
//! Auth and admin checks live in the contract wrappers in `lib.rs`.

use soroban_sdk::{contracttype, xdr::ToXdr, Address, Bytes, BytesN, Env, String, Symbol, Vec};

use crate::ContractError;

const TTL_LEDGERS: u32 = 6_307_200;

#[contracttype]
#[derive(Clone)]
enum OracleKey {
    Node(Address),
    Schema(Symbol),
    Fee(Symbol),
    Fallbacks(Symbol),
    Request(BytesN<32>),
    Response(BytesN<32>),
    Seq,
}

/// Configuration for a registered oracle node.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleConfig {
    pub node: Address,
    /// Where the node serves data (informational; not called on-chain).
    pub endpoint: String,
    pub active: bool,
}

/// A registered oracle node entry.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleNode {
    pub config: OracleConfig,
    pub registered_at: u64,
}

/// Schema describing an off-chain data feed.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DataFeedSchema {
    pub feed_id: Symbol,
    pub version: u32,
    /// Maximum age in seconds before a response is stale; `0` never expires.
    pub max_staleness: u64,
    /// Expected payload length in bytes; `0` accepts any length.
    pub expected_len: u32,
}

/// An open or fulfilled request for off-chain data.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleRequest {
    pub request_id: BytesN<32>,
    pub feed_id: Symbol,
    pub requester: Address,
    pub payload: Bytes,
    pub fee: i128,
    pub created_at: u64,
    pub fulfilled: bool,
}

/// A response delivered by an oracle node.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleResponse {
    pub request_id: BytesN<32>,
    pub node: Address,
    pub data: Bytes,
    pub observed_at: u64,
}

fn persist<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &OracleKey, value: &V) {
    env.storage().persistent().set(key, value);
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_LEDGERS, TTL_LEDGERS);
}

pub fn register_oracle(env: &Env, node: &Address, endpoint: String, active: bool) {
    let registered_at = get_oracle(env, node)
        .map(|n| n.registered_at)
        .unwrap_or_else(|| env.ledger().timestamp());
    let entry = OracleNode {
        config: OracleConfig {
            node: node.clone(),
            endpoint,
            active,
        },
        registered_at,
    };
    persist(env, &OracleKey::Node(node.clone()), &entry);
}

pub fn set_feed_schema(env: &Env, feed_id: &Symbol, schema: DataFeedSchema) {
    persist(env, &OracleKey::Schema(feed_id.clone()), &schema);
}

pub fn set_oracle_fee(env: &Env, feed_id: &Symbol, fee: i128) {
    persist(env, &OracleKey::Fee(feed_id.clone()), &fee);
}

pub fn set_fallback_oracles(env: &Env, feed_id: &Symbol, fallbacks: Vec<Address>) {
    persist(env, &OracleKey::Fallbacks(feed_id.clone()), &fallbacks);
}

pub fn get_oracle(env: &Env, node: &Address) -> Option<OracleNode> {
    env.storage()
        .persistent()
        .get(&OracleKey::Node(node.clone()))
}

pub fn get_feed_schema(env: &Env, feed_id: &Symbol) -> Option<DataFeedSchema> {
    env.storage()
        .persistent()
        .get(&OracleKey::Schema(feed_id.clone()))
}

/// Opens a request against a registered feed and returns its id.
pub fn request_offchain_data(
    env: &Env,
    requester: &Address,
    feed_id: &Symbol,
    payload: Bytes,
) -> Result<BytesN<32>, ContractError> {
    if get_feed_schema(env, feed_id).is_none() {
        return Err(ContractError::FeedSchemaNotFound);
    }
    let seq: u64 = env.storage().instance().get(&OracleKey::Seq).unwrap_or(0);
    let next = seq.saturating_add(1);
    env.storage().instance().set(&OracleKey::Seq, &next);

    let mut preimage = Bytes::new(env);
    preimage.append(&requester.clone().to_xdr(env));
    preimage.append(&feed_id.clone().to_xdr(env));
    preimage.extend_from_array(&next.to_be_bytes());
    let request_id: BytesN<32> = env.crypto().sha256(&preimage).to_bytes();

    let fee: i128 = env
        .storage()
        .persistent()
        .get(&OracleKey::Fee(feed_id.clone()))
        .unwrap_or(0);
    let request = OracleRequest {
        request_id: request_id.clone(),
        feed_id: feed_id.clone(),
        requester: requester.clone(),
        payload,
        fee,
        created_at: env.ledger().timestamp(),
        fulfilled: false,
    };
    persist(env, &OracleKey::Request(request_id.clone()), &request);
    Ok(request_id)
}

/// Whether `node` may answer requests on `feed_id`: it must be registered and
/// active, and in the feed's fallback list when one is configured.
fn authorized_for(env: &Env, node: &Address, feed_id: &Symbol) -> bool {
    let active = get_oracle(env, node)
        .map(|n| n.config.active)
        .unwrap_or(false);
    if !active {
        return false;
    }
    match env
        .storage()
        .persistent()
        .get::<_, Vec<Address>>(&OracleKey::Fallbacks(feed_id.clone()))
    {
        Some(list) if !list.is_empty() => list.contains(node),
        _ => true,
    }
}

/// Records `node`'s answer to a pending request.
pub fn oracle_callback(
    env: &Env,
    node: &Address,
    request_id: &BytesN<32>,
    data: Bytes,
) -> Result<(), ContractError> {
    let key = OracleKey::Request(request_id.clone());
    let mut request: OracleRequest = env
        .storage()
        .persistent()
        .get(&key)
        .ok_or(ContractError::OracleRequestNotFound)?;
    if request.fulfilled {
        return Err(ContractError::OracleRequestAlreadyFulfilled);
    }
    if get_oracle(env, node).is_none() {
        return Err(ContractError::OracleNotFound);
    }
    if !authorized_for(env, node, &request.feed_id) {
        return Err(ContractError::UnauthorizedOracle);
    }
    let schema = get_feed_schema(env, &request.feed_id).ok_or(ContractError::FeedSchemaNotFound)?;
    if schema.expected_len != 0 && data.len() != schema.expected_len {
        return Err(ContractError::InvalidInput);
    }

    request.fulfilled = true;
    persist(env, &key, &request);
    let response = OracleResponse {
        request_id: request_id.clone(),
        node: node.clone(),
        data,
        observed_at: env.ledger().timestamp(),
    };
    persist(env, &OracleKey::Response(request_id.clone()), &response);
    Ok(())
}

/// Whether a response exists for `request_id` and is within its feed's
/// staleness window.
pub fn is_response_fresh(env: &Env, request_id: &BytesN<32>) -> bool {
    let Some(response) = env
        .storage()
        .persistent()
        .get::<_, OracleResponse>(&OracleKey::Response(request_id.clone()))
    else {
        return false;
    };
    let Some(request) = env
        .storage()
        .persistent()
        .get::<_, OracleRequest>(&OracleKey::Request(request_id.clone()))
    else {
        return false;
    };
    let Some(schema) = get_feed_schema(env, &request.feed_id) else {
        return false;
    };
    schema.max_staleness == 0
        || env.ledger().timestamp().saturating_sub(response.observed_at) <= schema.max_staleness
}
