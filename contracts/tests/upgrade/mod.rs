//! Contract upgrade testing framework.
//!
//! This module provides helpers and scenarios for testing contract upgrades
//! without data loss. It covers:
//!
//! - Deploying a contract at a given version (WASM hash)
//! - Seeding representative state (DIDs, credentials, issuers)
//! - Performing an upgrade to a new WASM hash
//! - Running migration procedures
//! - Asserting post-upgrade data integrity
//! - Exercising rollback procedures
//!
//! See `README.md` in this directory for the upgrade testing process.

#![allow(dead_code)]

use soroban_sdk::{Address, BytesN, Env, String, Vec};

/// A versioned contract artifact used during upgrade tests.
#[derive(Clone)]
pub struct ContractVersion {
    /// Human readable version label (e.g. "v1", "v2").
    pub label: String,
    /// WASM hash of the contract artifact.
    pub wasm_hash: BytesN<32>,
}

impl ContractVersion {
    pub fn new(env: &Env, label: &str, wasm_hash: BytesN<32>) -> Self {
        Self {
            label: String::from_str(env, label),
            wasm_hash,
        }
    }
}

/// Representative state seeded before an upgrade.
#[derive(Clone)]
pub struct SeededState {
    pub issuers: Vec<Address>,
    pub dids: Vec<String>,
    pub credentials: Vec<String>,
}

impl SeededState {
    pub fn empty(env: &Env) -> Self {
        Self {
            issuers: Vec::new(env),
            dids: Vec::new(env),
            credentials: Vec::new(env),
        }
    }

    pub fn len(&self) -> u32 {
        self.issuers.len() + self.dids.len() + self.credentials.len()
    }
}

/// Result of an upgrade attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpgradeOutcome {
    /// Upgrade completed and migration ran successfully.
    Success,
    /// Upgrade failed before migration (e.g. invalid hash / auth).
    FailedBeforeMigration,
    /// Upgrade applied but migration failed; rollback expected.
    MigrationFailed,
    /// Upgrade was rolled back to the previous version.
    RolledBack,
}

/// Core helper trait implemented by concrete upgrade test harnesses.
///
/// Implementations bind the framework to a specific contract (e.g. the
/// credential registry) while keeping scenario logic reusable.
pub trait UpgradeHarness {
    /// Deploy the contract at the given version and return its address.
    fn deploy(&self, env: &Env, version: &ContractVersion) -> Address;

    /// Seed representative state into the deployed contract.
    fn seed(&self, env: &Env, contract: &Address) -> SeededState;

    /// Upgrade the contract to `new_version`, running migration if required.
    fn upgrade(
        &self,
        env: &Env,
        contract: &Address,
        new_version: &ContractVersion,
    ) -> UpgradeOutcome;

    /// Roll the contract back to `previous_version`.
    fn rollback(
        &self,
        env: &Env,
        contract: &Address,
        previous_version: &ContractVersion,
    ) -> UpgradeOutcome;

    /// Snapshot the current state for later integrity comparison.
    fn snapshot(&self, env: &Env, contract: &Address) -> SeededState;

    /// Assert that `after` preserves all data present in `before`.
    fn assert_integrity(&self, before: &SeededState, after: &SeededState);
}

/// Compare two seeded states and return `true` when every entry in `before`
/// is still present in `after`.
pub fn state_is_preserved(before: &SeededState, after: &SeededState) -> bool {
    contains_all(&before.issuers, &after.issuers)
        && contains_all(&before.dids, &after.dids)
        && contains_all(&before.credentials, &after.credentials)
}

fn contains_all<T: PartialEq + Clone>(before: &Vec<T>, after: &Vec<T>) -> bool {
    for item in before.iter() {
        if !after.iter().any(|candidate| candidate == item) {
            return false;
        }
    }
    true
}

/// Scenario: a straightforward successful upgrade preserves all state.
pub fn scenario_successful_upgrade<H: UpgradeHarness>(
    env: &Env,
    harness: &H,
    v1: &ContractVersion,
    v2: &ContractVersion,
) {
    let contract = harness.deploy(env, v1);
    let before = harness.seed(env, &contract);

    let outcome = harness.upgrade(env, &contract, v2);
    assert_eq!(outcome, UpgradeOutcome::Success, "upgrade should succeed");

    let after = harness.snapshot(env, &contract);
    harness.assert_integrity(&before, &after);
}

/// Scenario: state migration moves legacy fields into the new layout while
/// preserving all user-visible data.
pub fn scenario_state_migration<H: UpgradeHarness>(
    env: &Env,
    harness: &H,
    v1: &ContractVersion,
    v2: &ContractVersion,
) {
    let contract = harness.deploy(env, v1);
    let before = harness.seed(env, &contract);

    let outcome = harness.upgrade(env, &contract, v2);
    assert_eq!(
        outcome,
        UpgradeOutcome::Success,
        "migration should complete successfully"
    );

    let after = harness.snapshot(env, &contract);
    assert!(
        state_is_preserved(&before, &after),
        "migrated state must retain all pre-upgrade entries"
    );
}

/// Scenario: verify data integrity across every seeded entity type.
pub fn scenario_data_integrity<H: UpgradeHarness>(
    env: &Env,
    harness: &H,
    v1: &ContractVersion,
    v2: &ContractVersion,
) {
    let contract = harness.deploy(env, v1);
    let before = harness.seed(env, &contract);
    assert!(before.len() > 0, "seed must populate representative state");

    let outcome = harness.upgrade(env, &contract, v2);
    assert_eq!(outcome, UpgradeOutcome::Success);

    let after = harness.snapshot(env, &contract);
    assert_eq!(
        before.issuers.len(),
        after.issuers.len(),
        "issuer count must be preserved"
    );
    assert_eq!(
        before.dids.len(),
        after.dids.len(),
        "DID count must be preserved"
    );
    assert_eq!(
        before.credentials.len(),
        after.credentials.len(),
        "credential count must be preserved"
    );
    harness.assert_integrity(&before, &after);
}

/// Scenario: rollback restores the previous version and its state.
pub fn scenario_rollback<H: UpgradeHarness>(
    env: &Env,
    harness: &H,
    v1: &ContractVersion,
    v2: &ContractVersion,
) {
    let contract = harness.deploy(env, v1);
    let before = harness.seed(env, &contract);

    let upgrade_outcome = harness.upgrade(env, &contract, v2);
    assert_eq!(upgrade_outcome, UpgradeOutcome::Success);

    let rollback_outcome = harness.rollback(env, &contract, v1);
    assert_eq!(
        rollback_outcome,
        UpgradeOutcome::RolledBack,
        "rollback should restore previous version"
    );

    let after = harness.snapshot(env, &contract);
    assert!(
        state_is_preserved(&before, &after),
        "rollback must not lose pre-upgrade state"
    );
}

/// Scenario: failure cases (invalid hash, unauthorized caller, migration
/// failure) leave state intact and report the expected outcome.
pub fn scenario_failure_cases<H: UpgradeHarness>(
    env: &Env,
    harness: &H,
    v1: &ContractVersion,
    invalid: &ContractVersion,
) {
    let contract = harness.deploy(env, v1);
    let before = harness.seed(env, &contract);

    let outcome = harness.upgrade(env, &contract, invalid);
    assert_ne!(
        outcome,
        UpgradeOutcome::Success,
        "invalid upgrade must not report success"
    );

    let after = harness.snapshot(env, &contract);
    assert!(
        state_is_preserved(&before, &after),
        "failed upgrade must leave state untouched"
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_preservation_detects_missing_entries() {
        let env = Env::default();
        let mut before = SeededState::empty(&env);
        before.dids.push_back(String::from_str(&env, "did:example:1"));

        let mut after = SeededState::empty(&env);
        after.dids.push_back(String::from_str(&env, "did:example:1"));

        assert!(state_is_preserved(&before, &after));

        after.dids.pop_back();
        assert!(!state_is_preserved(&before, &after));
    }
}