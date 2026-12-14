#![cfg(test)]
extern crate std;

// Spike 0 tests — prove the risk gate calls the *separate* scorer contract
// from inside `__check_auth`, enforces its verdict, and fails closed.
//
// Every test here proves a *refusal* or the absence of one — the discipline
// from SPEC §8 starts with the very first test file.

use soroban_sdk::{
    auth::{ContractContext, Context},
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, BytesN as _},
    vec, Address, BytesN, Env, IntoVal, Vec,
};

use crate::{Error, FibberAccount};

#[contracttype]
enum MockData {
    Score,
}

/// Test-only stand-in for the real `fibber-risk` contract (same entry point
/// and constructor-fixed verdict). Contract crates can't be linked into
/// another contract's native test binary on Windows, so the official
/// example pattern (modular_account) defines test contracts in-file; the
/// real pair is exercised together on testnet in the integration milestone.
#[contract]
pub struct MockScorer;

#[contractimpl]
impl MockScorer {
    pub fn __constructor(env: Env, score: u32) {
        env.storage().instance().set(&MockData::Score, &score);
    }

    pub fn score(env: Env, _amount: i128) -> u32 {
        env.storage().instance().get(&MockData::Score).unwrap_or(0)
    }
}

/// A scorer that panics — models "scorer down". The account must refuse
/// the payment rather than let it through (fail-closed).
#[contract]
pub struct BrokenScorer;

#[contractimpl]
impl BrokenScorer {
    pub fn score(_env: Env, _amount: i128) -> u32 {
        panic!("scorer unavailable");
    }
}

fn transfer_context(e: &Env, token: &Address, amount: i128) -> Context {
    Context::Contract(ContractContext {
        contract: token.clone(),
        fn_name: symbol_short!("transfer"),
        args: ((), (), amount).into_val(e),
    })
}

/// `__check_auth` can't be called directly — `try_invoke_contract_check_auth`
/// emulates the Soroban host calling it during `require_auth`.
fn try_check_auth(
    e: &Env,
    account: &Address,
    ctxs: Vec<Context>,
) -> Result<(), Result<Error, soroban_sdk::InvokeError>> {
    e.try_invoke_contract_check_auth::<Error>(
        account,
        &BytesN::random(e),
        ().into_val(e),
        &ctxs,
    )
}

/// Spike proof, positive direction: `__check_auth` CAN call the separate
/// scorer contract — a below-threshold verdict lets the payment through.
#[test]
fn spike_scorer_below_threshold_allows_payment() {
    let env = Env::default();
    let risk = env.register(MockScorer, (50_u32,));
    let account = env.register(FibberAccount, (risk,));
    let token = Address::generate(&env);

    try_check_auth(
        &env,
        &account,
        vec![&env, transfer_context(&env, &token, 100_i128)],
    )
    .unwrap();
}

/// Spike proof, enforcement direction: the verdict actually flows back —
/// score == threshold (70) vetoes the payment (SPEC §8 test 7 boundary).
#[test]
fn spike_scorer_at_threshold_vetoes_payment() {
    let env = Env::default();
    let risk = env.register(MockScorer, (70_u32,));
    let account = env.register(FibberAccount, (risk,));
    let token = Address::generate(&env);

    assert_eq!(
        try_check_auth(
            &env,
            &account,
            vec![&env, transfer_context(&env, &token, 100_i128)],
        )
        .err()
        .unwrap()
        .unwrap(),
        Error::RiskVetoed
    );
}

/// Fail-closed, the money test (SPEC §8 test 9): a panicking scorer means
/// the payment is refused — a broken risk department never pays anyone.
#[test]
fn spike_broken_scorer_fails_closed() {
    let env = Env::default();
    let broken = env.register(BrokenScorer, ());
    let account = env.register(FibberAccount, (broken,));
    let token = Address::generate(&env);

    assert_eq!(
        try_check_auth(
            &env,
            &account,
            vec![&env, transfer_context(&env, &token, 100_i128)],
        )
        .err()
        .unwrap()
        .unwrap(),
        Error::ScorerUnavailable
    );
}
