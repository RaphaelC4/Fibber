#![no_std]

//! Fibber account (Spike 0) — a Soroban custom account whose `__check_auth`
//! runs a **risk gate** on every payment context by calling the *separate*
//! Fibber-risk scorer contract, and vetoes at/above the threshold.
//!
//! Fail-closed: any scorer failure (missing, panicking, erroring) or an
//! unparseable payment amount refuses the payment.
//!
//! Spike 0 proves the cross-contract scorer call works from inside
//! `__check_auth` (SPEC §4, F1 fallback = inline scoring module if not).
//! Owner ed25519 verification, CAP-71 delegation, budget and allowlist
//! policy arrive Dec 15–17 (SPEC §11).

use soroban_sdk::{
    auth::{ContractContext, Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash, symbol_short, Address, Env, IntoVal, Symbol, TryIntoVal, Vec,
};

#[contracterror]
#[derive(Debug, Copy, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// Scorer could not be reached or errored — fail-closed refusal.
    ScorerUnavailable = 1,
    /// Scorer verdict >= threshold.
    RiskVetoed = 2,
    /// Payment context without a parseable amount — fail-closed refusal.
    MalformedPayment = 3,
}

/// SPIKE: fixed risk threshold. Moves into the owner-set `Policy` (SPEC §5).
const RISK_THRESHOLD: u32 = 70;

#[contracttype]
enum DataKey {
    Scorer,
}

#[contract]
pub struct FibberAccount;

#[contractimpl]
impl FibberAccount {
    /// `scorer`: address of the Fibber-risk scoring contract.
    pub fn __constructor(env: Env, scorer: Address) {
        env.storage().instance().set(&DataKey::Scorer, &scorer);
    }
}

#[contractimpl(contracttrait)]
impl CustomAccountInterface for FibberAccount {
    type Signature = ();
    type Error = Error;

    fn __check_auth(
        env: Env,
        _signature_payload: Hash<32>,
        _signatures: (),
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        let scorer: Address = env
            .storage()
            .instance()
            .get(&DataKey::Scorer)
            .ok_or(Error::ScorerUnavailable)?;

        for context in auth_contexts.iter() {
            let ctx: &ContractContext = match &context {
                Context::Contract(c) => c,
                // Spike: non-payment contexts pass; role scoping (agent vs
                // owner) arrives Dec 15 (SPEC §4 step 4).
                _ => continue,
            };
            if !is_payment(&ctx.fn_name) {
                continue;
            }

            let amount = payment_amount(&env, ctx)?;

            // THE SPIKE: cross-contract call to the scorer from inside
            // `__check_auth`. Any failure => refuse (fail-closed).
            let score: u32 = match env.try_invoke_contract::<u32, Error>(
                &scorer,
                &symbol_short!("score"),
                Vec::from_array(&env, [amount.into_val(&env)]),
            ) {
                Ok(Ok(score)) => score,
                _ => return Err(Error::ScorerUnavailable),
            };

            if score >= RISK_THRESHOLD {
                return Err(Error::RiskVetoed);
            }
        }
        Ok(())
    }
}

fn is_payment(fn_name: &Symbol) -> bool {
    *fn_name == symbol_short!("transfer")
        || *fn_name == symbol_short!("approve")
        || *fn_name == symbol_short!("burn")
}

fn payment_amount(env: &Env, ctx: &ContractContext) -> Result<i128, Error> {
    ctx.args
        .get(2)
        .ok_or(Error::MalformedPayment)?
        .try_into_val(env)
        .map_err(|_| Error::MalformedPayment)
}

mod test;
