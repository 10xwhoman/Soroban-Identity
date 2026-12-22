//! `update_identity_metadata` acceptance tests (#1566).

use identity_registry::{ContractError, IdentityRegistry, IdentityRegistryClient};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events as _, Ledger as _},
    vec, Address, BytesN, Env, IntoVal, String, Symbol, Val, Vec,
};

const DID: &str = "did:stellar:GOWNEROWNEROWNEROWNEROWNEROWNEROWNEROWNEROWNEROWNEROWNER";
const CID_A: &str = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const CID_B: &str = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

struct Fixture {
    env: Env,
    client: IdentityRegistryClient<'static>,
    owner: Address,
    did: String,
}

impl Fixture {
    /// A registry holding one DID at version 1 with no metadata CID.
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(IdentityRegistry, ());
        let client = IdentityRegistryClient::new(&env, &id);
        client.initialize(&Address::generate(&env));
        let owner = Address::generate(&env);
        let did = String::from_str(&env, DID);
        client.create_identity(&owner, &did, &BytesN::from_array(&env, &[1; 32]));
        Fixture {
            env,
            client,
            owner,
            did,
        }
    }

    fn cid(&self, s: &str) -> String {
        String::from_str(&self.env, s)
    }

    fn update(&self, s: &str) {
        self.client
            .update_identity_metadata(&self.owner, &self.did, &self.cid(s));
    }
}

#[test]
fn stores_cid_and_increments_version_on_every_update() {
    let f = Fixture::new();
    let before = f.client.resolve_identity(&f.did);
    assert_eq!((before.version, before.cid), (1, None));

    f.env.ledger().set_timestamp(500);
    f.update(CID_A);
    let first = f.client.resolve_identity(&f.did);
    assert_eq!((first.version, first.cid), (2, Some(f.cid(CID_A))));
    assert_eq!(first.updated_at, 500);

    f.update(CID_B);
    let second = f.client.resolve_identity(&f.did);
    assert_eq!((second.version, second.cid), (3, Some(f.cid(CID_B))));

    // Everything else on the record is untouched.
    assert_eq!(second.did, before.did);
    assert_eq!(second.owner, before.owner);
    assert_eq!(second.metadata_hash, before.metadata_hash);
    assert_eq!(second.created_at, before.created_at);
}

#[test]
fn event_carries_old_and_new_cid() {
    let f = Fixture::new();
    f.env.ledger().set_timestamp(700);
    let expected =
        |old: Option<String>, new: &str, version: u32| -> Vec<(Address, Vec<Val>, Val)> {
            let topics: (Symbol, Symbol) = (symbol_short!("IDENTITY"), symbol_short!("meta_upd"));
            vec![
                &f.env,
                (
                    f.client.address.clone(),
                    topics.into_val(&f.env),
                    (
                        1u32,
                        f.owner.clone(),
                        f.did.clone(),
                        old,
                        f.cid(new),
                        version,
                        700u64,
                    )
                        .into_val(&f.env),
                ),
            ]
        };

    f.update(CID_A);
    assert_eq!(f.env.events().all(), expected(None, CID_A, 2));
    f.update(CID_B);
    assert_eq!(f.env.events().all(), expected(Some(f.cid(CID_A)), CID_B, 3));
}

#[test]
fn same_cid_is_a_no_op_without_event() {
    let f = Fixture::new();
    f.update(CID_A);
    let before = f.client.resolve_identity(&f.did);

    f.env.ledger().set_timestamp(900);
    f.update(CID_A);
    assert_eq!(f.env.events().all(), vec![&f.env]);
    assert_eq!(f.client.resolve_identity(&f.did), before);
}

#[test]
fn only_the_owner_can_update() {
    let f = Fixture::new();
    f.update(CID_A);

    // Someone else signing for themselves, even with the current CID.
    let attacker = Address::generate(&f.env);
    for cid in [CID_A, CID_B] {
        let result = f
            .client
            .try_update_identity_metadata(&attacker, &f.did, &f.cid(cid));
        assert_eq!(result, Err(Ok(ContractError::Unauthorized)));
    }

    // Someone else naming the owner without the owner's signature.
    f.env.set_auths(&[]);
    assert!(f
        .client
        .try_update_identity_metadata(&f.owner, &f.did, &f.cid(CID_B))
        .is_err());

    let record = f.client.resolve_identity(&f.did);
    assert_eq!((record.version, record.cid), (2, Some(f.cid(CID_A))));
}

#[test]
fn rejects_empty_and_malformed_cids() {
    let f = Fixture::new();
    f.update(CID_A);
    let too_long = "ba".to_owned() + "f" + &"a".repeat(126);
    for bad in [
        "",
        "b",
        "bafy",
        "not-a-cid",
        // CIDv0
        "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
        // Right length: bad character, uppercase, wrong multibase, wrong version
        "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzd!",
        "BAFYBEIGDYRZT5SFP7UDM7HU76UH7Y26NF3EFUYLQABF3OCLGTQY55FBZDI",
        "zafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        "bbfybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        too_long.as_str(),
    ] {
        let result = f
            .client
            .try_update_identity_metadata(&f.owner, &f.did, &f.cid(bad));
        assert_eq!(result, Err(Ok(ContractError::InvalidCid)), "{bad}");
    }
    let record = f.client.resolve_identity(&f.did);
    assert_eq!((record.version, record.cid), (2, Some(f.cid(CID_A))));
}

#[test]
fn rejects_unknown_did_paused_contract_and_frozen_owner() {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(IdentityRegistry, ());
    let client = IdentityRegistryClient::new(&env, &id);
    let admin = Address::generate(&env);
    client.initialize(&admin);
    let owner = Address::generate(&env);
    let did = String::from_str(&env, DID);
    let cid = String::from_str(&env, CID_A);
    let update = || client.try_update_identity_metadata(&owner, &did, &cid);

    assert_eq!(update(), Err(Ok(ContractError::DidNotFound)));
    client.create_identity(&owner, &did, &BytesN::from_array(&env, &[1; 32]));

    client.pause(&admin);
    assert_eq!(update(), Err(Ok(ContractError::ContractPaused)));
    client.unpause(&admin);

    // Freezing applies to the address-keyed DID document.
    client.create_did(&owner, &soroban_sdk::Map::new(&env));
    client.freeze_identity(&owner);
    assert_eq!(update(), Err(Ok(ContractError::Frozen)));
    client.unfreeze_identity(&owner);
    assert_eq!(update(), Ok(Ok(())));
}
