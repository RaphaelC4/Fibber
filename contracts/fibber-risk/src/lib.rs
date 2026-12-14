#![no_std]

//! Fibber risk scorer — Spike 0 skeleton.
//!
//! A *separate* contract from the account: the account's `__check_auth`
//! calls `score` on this contract for every payment and vetoes at/above its
//! threshold. If this contract cannot be reached, the account refuses the
//! payment (fail-closed).
//!
//! SPIKE: the verdict is a fixed value set at construction so the
//! cross-contract gate can be proven end-to-end. Replaced by the rule-based
//! signals S1–S4 (SPEC §5) in the scoring milestone; the `score` entry
//! point stays stable. Honest label: rule-based heuristics, **not ML**.

use soroban_sdk::{contract, contractimpl, contracttype, Env};

#[contracttype]
enum DataKey {
    Score,
}

#[contract]
pub struct FibberRisk;

#[contractimpl]
impl FibberRisk {
    /// SPIKE ONLY: fixes the verdict every payment receives.
    pub fn __constructor(env: Env, score: u32) {
        env.storage().instance().set(&DataKey::Score, &score);
    }

    /// Score a proposed payment: 0..=100. The account vetoes at >= its
    /// threshold. `amount` is the payment amount in token units; later
    /// signals (recipient history, velocity) extend this signature.
    pub fn score(env: Env, _amount: i128) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::Score)
            .unwrap_or(0)
    }
}
