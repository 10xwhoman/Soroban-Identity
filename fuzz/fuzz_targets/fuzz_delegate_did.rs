//! Fuzz temporary DID delegation grants, scope boundaries, expiry, and revocation.
#![no_main]

use arbitrary::Arbitrary;
use identity_registry::{IdentityRegistry, IdentityRegistryClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    Address, Env, Map, String,
};

#[derive(Arbitrary, Debug)]
struct DelegationInput {
    scope: Vec<u8>,
    expiry_offset: u32,
    advance_after_grant: u32,
    revoke: bool,
}

/// About one year of 5-second ledgers.
const MAX_LEDGER_ADVANCE: u32 = 6_307_200;

libfuzzer_sys::fuzz_target!(|input: DelegationInput| {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|ledger| {
        ledger.sequence_number = 1;
        ledger.timestamp = 1_000;
    });
    let contract = env.register_contract(None, IdentityRegistry);
    let client = IdentityRegistryClient::new(&env, &contract);
    let admin = Address::generate(&env);
    let controller = Address::generate(&env);
    let delegate = Address::generate(&env);
    if client.try_initialize(&admin).is_err()
        || client.try_create_did(&controller, &Map::new(&env)).is_err()
    {
        return;
    }
    let bounded: Vec<u8> = input.scope.into_iter().take(128).collect();
    let scope = String::from_bytes(&env, &bounded);
    let expiry = env.ledger().sequence().saturating_add(input.expiry_offset);
    let _ = client.try_delegate(&controller, &delegate, &scope, &expiry);
    let _ = client.try_is_delegated(&controller, &delegate, &scope);
    env.ledger().with_mut(|ledger| {
        ledger.sequence_number = ledger
            .sequence_number
            // Cap the jump at ~1 year of ledgers: a sequence near u32::MAX
            // makes the host reject every TTL extension as a mis-configured
            // ledger, which no real network can reach (#1536).
            .saturating_add(input.advance_after_grant % MAX_LEDGER_ADVANCE)
    });
    let _ = client.try_is_delegated(&controller, &delegate, &scope);
    if input.revoke {
        let _ = client.try_revoke_delegation(&controller, &delegate);
    }
});
