#![no_std]

//! Fibber account — the smart wallet that *holds* the funds and gates every
//! payment.
//!
//! # Identity model (why the agent never has "the wallet's key")
//!
//! The wallet is a Soroban contract, so it has no secret key at all — there
//! is nothing for an agent (or an attacker) to steal. The two roles are
//! ordinary Stellar accounts registered in storage:
//!
//! - **owner** (G-address): configures policy, may invoke anything
//!   (its payments still pass the risk gate),
//! - **agent** (G-address): may *only* invoke allowlisted `transfer`s.
//!
//! Every action travels as a Soroban authorization entry whose root address
//! is this contract. The acting key signs the canonical authorization
//! payload — network id + this contract's address + nonce + expiry ledger +
//! the exact invocation tree — and is attached as a CAP-71 delegated signer.
//! `__check_auth` matches the attached delegates against the registry to
//! pick the role, then hands verification to `delegate_auth`, where the
//! **host** checks the ed25519 signature, the signer's weight on its own
//! Stellar account, the nonce, and the expiry. The contract itself never
//! sees a private key.
//!
//! # Fail-closed gate (accepted != paid)
//!
//! Refusals carry stable error codes (visible in diagnostic events):
//! no/unknown delegate, agent scope violation, token/recipient not
//! allowlisted, agent over the rolling-window budget, wallet paused — and
//! *always* when the separate risk scorer cannot be reached or scores at or
//! above the policy threshold. Without this approval the host never lets a
//! payment's `require_auth` succeed, so a vetoed payment cannot execute.
//!
//! The scorer is a **separate contract** (fibber-risk): rule-based signals,
//! honestly labeled — not ML (SPEC §5).

use soroban_sdk::{
    auth::{ContractContext, Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, Address, Env, IntoVal, Symbol, TryIntoVal, Vec,
};

#[contracterror]
#[derive(Debug, Copy, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The separate risk scorer could not be reached or errored — fail-closed.
    ScorerUnavailable = 1,
    /// Scorer verdict >= the policy threshold.
    RiskVetoed = 2,
    /// A payment context without a parseable, sane amount — fail-closed.
    MalformedPayment = 3,
    /// The auth entry attached no delegated signers, so nothing authenticates.
    InsufficientDelegates = 4,
    /// An attached delegate is neither the registered owner nor agent.
    UnknownDelegate = 5,
    /// The agent attempted anything other than an allowlisted transfer.
    AgentScopeExceeded = 6,
    /// Agent payments inside the rolling window exceed the budget.
    DailyBudgetExceeded = 7,
    /// The payment token is not in the policy allowlist.
    TokenNotAllowlisted = 8,
    /// The payment recipient is not in the policy allowlist.
    RecipientNotAllowlisted = 9,
    /// The wallet is paused: payments are refused (administration survives).
    Paused = 10,
    /// A zero window or negative budget would silently disable the budget.
    InvalidPolicy = 11,
}

/// Owner-set spending policy (SPEC §5).
#[contracttype]
#[derive(Clone)]
pub struct Policy {
    /// Max total units the agent may move within `window_secs`.
    pub daily_budget: i128,
    /// Rolling window length in seconds; must be > 0.
    pub window_secs: u32,
    /// Tokens the agent may pay from.
    pub token_allowlist: Vec<Address>,
    /// Recipients the agent may pay.
    pub recipient_allowlist: Vec<Address>,
    /// A scorer verdict >= this vetoes the payment.
    pub risk_threshold: u32,
}

/// One recorded payment inside the rolling budget window.
#[contracttype]
#[derive(Clone)]
pub struct SpendEntry {
    pub timestamp: u64,
    pub amount: i128,
}

/// A parsed payment context carried into the risk gate. Local to
/// `__check_auth` — never stored (the wallet records only the budget sum).
#[contracttype]
#[derive(Clone)]
pub struct PaymentCtx {
    pub amount: i128,
    pub recipient: Option<Address>,
}

/// The scorer's verdict (mirrors `fibber_risk::Verdict` field-for-field —
/// the account only reads `score` and `reasons`).
#[contracttype]
#[derive(Clone)]
pub struct Verdict {
    pub score: u32,
    pub reasons: Vec<Symbol>,
}

#[contracttype]
enum DataKey {
    Owner,
    Agent,
    Scorer,
    Policy,
    Paused,
    Spend,
}

#[contract]
pub struct FibberAccount;

#[contractimpl]
impl FibberAccount {
    /// `owner` / `agent`: Stellar accounts (G-addresses) whose keys act for
    /// this wallet as CAP-71 delegated signers. `scorer`: the separate
    /// Fibber-risk scoring contract.
    pub fn __constructor(
        env: Env,
        owner: Address,
        agent: Address,
        scorer: Address,
        policy: Policy,
    ) {
        validate_policy(&policy).unwrap();
        env.storage().instance().set(&DataKey::Owner, &owner);
        env.storage().instance().set(&DataKey::Agent, &agent);
        env.storage().instance().set(&DataKey::Scorer, &scorer);
        env.storage().instance().set(&DataKey::Policy, &policy);
    }

    // ------------------------------------------------------------------
    // Owner-only administration.
    //
    // Each is guarded by `require_auth` of this contract itself: the auth
    // entry's root address is the wallet, so `__check_auth` runs and only
    // the owner role passes — the agent is scoped to transfers, and an entry
    // with no registered delegate is refused outright.
    // ------------------------------------------------------------------

    pub fn set_policy(env: Env, policy: Policy) {
        env.current_contract_address().require_auth();
        validate_policy(&policy).unwrap();
        env.storage().instance().set(&DataKey::Policy, &policy);
    }

    pub fn set_scorer(env: Env, scorer: Address) {
        env.current_contract_address().require_auth();
        env.storage().instance().set(&DataKey::Scorer, &scorer);
    }

    /// Re-registers the agent key. The previous agent becomes an
    /// `UnknownDelegate` from then on.
    pub fn set_agent(env: Env, agent: Address) {
        env.current_contract_address().require_auth();
        env.storage().instance().set(&DataKey::Agent, &agent);
    }

    pub fn set_owner(env: Env, owner: Address) {
        env.current_contract_address().require_auth();
        env.storage().instance().set(&DataKey::Owner, &owner);
    }

    /// Stops all payments, both roles. Administration survives so the owner
    /// can `unpause` or tighten policy — a pause must not be a trap door.
    pub fn pause(env: Env) {
        env.current_contract_address().require_auth();
        env.storage().instance().set(&DataKey::Paused, &true);
    }

    pub fn unpause(env: Env) {
        env.current_contract_address().require_auth();
        env.storage().instance().remove(&DataKey::Paused);
    }

    // ------------------------------------------------------------------
    // Views (no auth): for the UI verdict card and ops.
    // ------------------------------------------------------------------

    pub fn get_owner(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Owner).unwrap()
    }

    pub fn get_agent(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Agent).unwrap()
    }

    pub fn get_scorer(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Scorer).unwrap()
    }

    pub fn get_policy(env: Env) -> Policy {
        env.storage().instance().get(&DataKey::Policy).unwrap()
    }

    pub fn is_paused(env: Env) -> bool {
        env.storage().instance().has(&DataKey::Paused)
    }

    /// Units the agent has spent inside the current rolling window (expired
    /// entries excluded). Read-only: nothing is pruned or written here.
    pub fn spent_in_window(env: Env) -> i128 {
        let policy: Policy = env.storage().instance().get(&DataKey::Policy).unwrap();
        let (_, sum) = live_spend(&env, policy.window_secs);
        sum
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
        // ---- 1. Role: which registered key is attached? -----------------
        let delegates = env.custom_account().get_delegated_signers();
        if delegates.is_empty() {
            // No delegate = nothing authenticates this wallet.
            return Err(Error::InsufficientDelegates);
        }

        let owner: Address = env.storage().instance().get(&DataKey::Owner).unwrap();
        let agent: Address = env.storage().instance().get(&DataKey::Agent).unwrap();

        for delegate in delegates.iter() {
            if delegate != owner && delegate != agent {
                return Err(Error::UnknownDelegate);
            }
        }
        // Owner outranks agent if both keys are attached to one entry.
        let is_owner = delegates.iter().any(|d| d == owner);
        let role = if is_owner { owner } else { agent };

        // ---- 2. The HOST verifies the role key's ed25519 signature over
        // the authorization payload, plus signer weight, nonce and expiry.
        // It panics on failure — the payment is refused. (The contract
        // never handles a private key itself.) ----
        env.custom_account().delegate_auth(&role);

        // ---- 3. Pause: refuse payments, keep administration alive. ------
        if env.storage().instance().has(&DataKey::Paused) {
            for context in auth_contexts.iter() {
                if let Context::Contract(ctx) = &context {
                    if is_payment(&ctx.fn_name) {
                        return Err(Error::Paused);
                    }
                }
            }
        }

        let policy: Policy = env.storage().instance().get(&DataKey::Policy).unwrap();

        // ---- 4. Scope + policy extraction per context --------------------
        let mut payments: Vec<PaymentCtx> = Vec::new(&env);
        let mut agent_total: i128 = 0;

        for context in auth_contexts.iter() {
            let ctx = match &context {
                Context::Contract(c) => c,
                // The agent acts only through contract payment calls.
                _ => {
                    if !is_owner {
                        return Err(Error::AgentScopeExceeded);
                    }
                    continue;
                }
            };

            if !is_payment(&ctx.fn_name) {
                // Admin (or any other) invocation: owner only.
                if !is_owner {
                    return Err(Error::AgentScopeExceeded);
                }
                continue;
            }

            // Agent scope: plain transfers only — no approve/burn games.
            if !is_owner && ctx.fn_name != symbol_short!("transfer") {
                return Err(Error::AgentScopeExceeded);
            }

            let (amount, recipient) = payment_args(&env, ctx)?;

            if !is_owner {
                if !policy.token_allowlist.contains(&ctx.contract) {
                    return Err(Error::TokenNotAllowlisted);
                }
                let recipient = recipient.clone().ok_or(Error::AgentScopeExceeded)?;
                if !policy.recipient_allowlist.contains(&recipient) {
                    return Err(Error::RecipientNotAllowlisted);
                }
                agent_total = agent_total.saturating_add(amount);
            }

            payments.push_back(PaymentCtx { amount, recipient });
        }

        // ---- 5. Budget (agent only): cheap local rule first, computed
        // once — the risk gate below reuses it as the scorer's `remaining`.
        let (_, live_sum) = live_spend(&env, policy.window_secs);
        if !is_owner && agent_total > 0
            && live_sum.saturating_add(agent_total) > policy.daily_budget
        {
            return Err(Error::DailyBudgetExceeded);
        }

        // ---- 6. Risk gate: EVERY payment context, both roles, via the
        // *separate* scorer contract. Unreachable/paused scorer => refuse
        // (fail-closed). `remaining` shrinks per payment so a multi-transfer
        // entry is scored against what is actually left after each part.
        let scorer: Address = env.storage().instance().get(&DataKey::Scorer).unwrap();
        let mut remaining = policy.daily_budget.saturating_sub(live_sum);
        for payment in payments.iter() {
            let verdict: Verdict = match env.try_invoke_contract::<Verdict, Error>(
                &scorer,
                &symbol_short!("score"),
                Vec::from_array(&env, [
                    payment.amount.into_val(&env),
                    payment.recipient.clone().into_val(&env),
                    remaining.into_val(&env),
                    policy.window_secs.into_val(&env),
                ]),
            ) {
                Ok(Ok(verdict)) => verdict,
                // Unreachable, errored, or paused scorer: fail closed.
                _ => return Err(Error::ScorerUnavailable),
            };
            if verdict.score >= policy.risk_threshold {
                return Err(Error::RiskVetoed);
            }
            remaining = remaining.saturating_sub(payment.amount);
        }

        // ---- 7. Record the spend (agent only), last, so a refused or
        // vetoed payment never consumes budget. ----
        if !is_owner && agent_total > 0 {
            record_spend(&env, agent_total, &policy)?;
        }

        Ok(())
    }
}

/// Payment entry points (SEP-41). Everything else requires the owner role.
fn is_payment(fn_name: &Symbol) -> bool {
    *fn_name == symbol_short!("transfer")
        || *fn_name == symbol_short!("approve")
        || *fn_name == symbol_short!("burn")
}

/// `(amount, recipient)` of a payment context, by SEP-41 shape:
/// `transfer(from, to, amount)`, `approve(from, spender, amount, _)`,
/// `burn(from, amount)`. Anything unparseable or negative refuses.
fn payment_args(env: &Env, ctx: &ContractContext) -> Result<(i128, Option<Address>), Error> {
    let (amount_idx, recipient_idx): (u32, Option<u32>) = if ctx.fn_name == symbol_short!("transfer")
    {
        (2, Some(1))
    } else if ctx.fn_name == symbol_short!("approve") {
        (2, Some(1))
    } else {
        (1, None) // burn(from, amount)
    };

    let amount: i128 = ctx
        .args
        .get(amount_idx)
        .ok_or(Error::MalformedPayment)?
        .try_into_val(env)
        .map_err(|_| Error::MalformedPayment)?;
    if amount < 0 {
        return Err(Error::MalformedPayment);
    }

    let recipient = match recipient_idx {
        Some(idx) => Some(
            ctx.args
                .get(idx)
                .ok_or(Error::MalformedPayment)?
                .try_into_val(env)
                .map_err(|_| Error::MalformedPayment)?,
        ),
        None => None,
    };
    Ok((amount, recipient))
}

/// A zero window or negative budget would silently disable the agent budget
/// — refuse such a policy at configuration time instead.
fn validate_policy(policy: &Policy) -> Result<(), Error> {
    if policy.window_secs == 0 || policy.daily_budget < 0 {
        return Err(Error::InvalidPolicy);
    }
    Ok(())
}

/// In-window spend entries and their sum. Expired entries are dropped from
/// the returned vector; only `record_spend` persists the pruned list.
fn live_spend(env: &Env, window_secs: u32) -> (Vec<SpendEntry>, i128) {
    let now = env.ledger().timestamp();
    let cutoff = now.saturating_sub(window_secs as u64);
    let stored: Vec<SpendEntry> = env
        .storage()
        .instance()
        .get(&DataKey::Spend)
        .unwrap_or_else(|| Vec::new(env));
    let mut live = Vec::new(env);
    let mut sum: i128 = 0;
    for entry in stored.iter() {
        if entry.timestamp >= cutoff {
            sum = sum.saturating_add(entry.amount);
            live.push_back(entry.clone());
        }
    }
    (live, sum)
}

/// Persist the spend, pruned to the live window. Re-checks the budget so
/// the write itself can never push the window over.
fn record_spend(env: &Env, total: i128, policy: &Policy) -> Result<(), Error> {
    let (mut live, sum) = live_spend(env, policy.window_secs);
    if sum.saturating_add(total) > policy.daily_budget {
        return Err(Error::DailyBudgetExceeded);
    }
    live.push_back(SpendEntry {
        timestamp: env.ledger().timestamp(),
        amount: total,
    });
    env.storage().instance().set(&DataKey::Spend, &live);
    Ok(())
}

mod test;
