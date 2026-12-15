#![no_std]

//! Fibber risk scorer — the *separate* contract that holds veto power.
//!
//! Rule-based signals S1–S4 (SPEC §5), honestly labeled: deterministic
//! heuristics over on-chain state — **not ML**. The wallet's
//! `__check_auth` calls [`FibberRisk::score`] for every payment context
//! and refuses when the verdict reaches the account policy's threshold;
//! if this contract cannot be reached — or is paused — the wallet refuses
//! the payment (fail-closed, `ScorerUnavailable`).
//!
//! # Trust model
//!
//! - **Who may record:** [`FibberRisk::score`] `require_auth`s the
//!   configured wallet (`account`) before touching state. The host grants
//!   `require_auth` to the *direct invoker contract*, so the wallet's
//!   `__check_auth` passes automatically while any other caller (a raw
//!   transaction, another contract) is refused by the host. History can
//!   therefore only grow inside a payment transaction — and a vetoed or
//!   failed transaction rolls every write back, so there is no phantom
//!   velocity (SPEC §4).
//! - **Who may read:** [`FibberRisk::preview`] runs the identical
//!   computation with no writes and no auth — it is what the UI's verdict
//!   card shows before a payment is attempted.
//! - **Who may configure:** the scorer's `admin` (owner key) tunes the
//!   signal weights and pauses/unpauses. The veto *threshold* lives in
//!   the account's policy, not here (SPEC §5).
//!
//! # The computation (shown to judges verbatim)
//!
//! ```text
//! S1  recipient never seen by the scorer        +w.s1   (40)
//! S2  amount > 50% of remaining daily budget    +w.s2   (30)
//! S3  this payment is the 3rd+ in the window    +w.s3   (30)
//! S4  amount >= 90% of remaining daily budget   +w.s4   (20)
//! score = min(100, sum of fired weights); the account vetoes at >= its
//! policy.risk_threshold (default 70).
//! ```

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, Env, Symbol, Vec,
};

/// Host-only marker export. On Windows the cdylib built for tests has no
/// other explicit export, which makes the mingw linker fall back to
/// auto-exporting every static symbol — over the 65535-ordinal limit once
/// testutils is linked in. One real export disables that fallback. Never
/// present on wasm (exports there come from the SDK's `export_name` gate).
#[cfg(not(target_family = "wasm"))]
#[no_mangle]
pub extern "C" fn fibber_risk_host_marker() {}

#[contracterror]
#[derive(Debug, Copy, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// Scorer paused: no verdicts. The wallet maps this to
    /// `ScorerUnavailable` and refuses the payment.
    Paused = 1,
}

/// One verdict: 0..=100 plus the signal symbols that fired (S1..S4).
#[contracttype]
#[derive(Clone)]
pub struct Verdict {
    pub score: u32,
    pub reasons: Vec<Symbol>,
}

/// Per-signal weights. Defaults are the SPEC §5 table (40/30/30/20);
/// the admin may tune them.
#[contracttype]
#[derive(Clone)]
pub struct Weights {
    pub s1: u32,
    pub s2: u32,
    pub s3: u32,
    pub s4: u32,
}

/// A payment the scorer evaluated and recorded.
#[contracttype]
#[derive(Clone)]
pub struct Sighting {
    pub timestamp: u64,
    pub recipient: Option<Address>,
}

#[contracttype]
enum DataKey {
    Admin,
    Account,
    Weights,
    History,
    Paused,
}

#[contract]
pub struct FibberRisk;

#[contractimpl]
impl FibberRisk {
    /// `admin`: owner key that tunes weights and pauses. `account`: the
    /// Fibber wallet contract — the only caller allowed to record.
    ///
    /// Deploy order: wallet first (with a placeholder scorer), then this
    /// contract, then `wallet.set_scorer(...)` — the wallet's constructor
    /// takes the scorer address, so the two reference each other through
    /// that one late binding.
    pub fn __constructor(env: Env, admin: Address, account: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Account, &account);
        env.storage().instance().set(
            &DataKey::Weights,
            &Weights {
                s1: 40,
                s2: 30,
                s3: 30,
                s4: 20,
            },
        );
    }

    // ------------------------------------------------------------------
    // Administration (scorer's own admin key, plain account signature).
    // ------------------------------------------------------------------

    pub fn set_weights(env: Env, weights: Weights) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        env.storage().instance().set(&DataKey::Weights, &weights);
    }

    /// Paused scorer refuses to issue verdicts — the wallet fails closed
    /// (`ScorerUnavailable`) rather than paying unscored.
    pub fn pause(env: Env) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        env.storage().instance().set(&DataKey::Paused, &true);
    }

    pub fn unpause(env: Env) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        env.storage().instance().remove(&DataKey::Paused);
    }

    // ------------------------------------------------------------------
    // Gate entry point — recording (wallet only).
    // ------------------------------------------------------------------

    /// Evaluate a proposed payment and, on success, record it.
    ///
    /// `amount`: payment units. `recipient`: who gets paid (`None` for a
    /// burn — S1 does not apply). `remaining`: the wallet's remaining
    /// daily budget *before* this payment. `window_secs`: the wallet's
    /// policy window (drives S3).
    ///
    /// Only the configured wallet may call this: the `require_auth` below
    /// is granted by the host to the direct invoker contract, so every
    /// other caller is refused before any state changes. The history
    /// write commits only if the whole payment transaction succeeds.
    pub fn score(
        env: Env,
        amount: i128,
        recipient: Option<Address>,
        remaining: i128,
        window_secs: u32,
    ) -> Result<Verdict, Error> {
        let account: Address = env.storage().instance().get(&DataKey::Account).unwrap();
        account.require_auth();

        if env.storage().instance().has(&DataKey::Paused) {
            return Err(Error::Paused);
        }

        let verdict = evaluate(&env, amount, recipient.clone(), remaining, window_secs);

        // Record AFTER computing: this payment is now part of the
        // velocity/first-time state for subsequent evaluations. The write
        // lives or dies with the enclosing transaction.
        let mut history: Vec<Sighting> = env
            .storage()
            .instance()
            .get(&DataKey::History)
            .unwrap_or_else(|| Vec::new(&env));
        history.push_back(Sighting {
            timestamp: env.ledger().timestamp(),
            recipient,
        });
        env.storage().instance().set(&DataKey::History, &history);

        Ok(verdict)
    }

    // ------------------------------------------------------------------
    // Read-only twin (UI verdict card, receipts, judge inspection).
    // ------------------------------------------------------------------

    /// Identical computation to [`FibberRisk::score`], no writes, no
    /// auth. Shows exactly what the gate would decide right now.
    pub fn preview(
        env: Env,
        amount: i128,
        recipient: Option<Address>,
        remaining: i128,
        window_secs: u32,
    ) -> Result<Verdict, Error> {
        if env.storage().instance().has(&DataKey::Paused) {
            return Err(Error::Paused);
        }
        Ok(evaluate(&env, amount, recipient, remaining, window_secs))
    }

    // ------------------------------------------------------------------
    // Views (no auth): for the UI and for showing the computation.
    // ------------------------------------------------------------------

    pub fn get_weights(env: Env) -> Weights {
        env.storage().instance().get(&DataKey::Weights).unwrap()
    }

    pub fn is_paused(env: Env) -> bool {
        env.storage().instance().has(&DataKey::Paused)
    }

    /// Payments recorded within the last `window_secs` (S3's input).
    pub fn payments_in_window(env: Env, window_secs: u32) -> u32 {
        let history: Vec<Sighting> = env
            .storage()
            .instance()
            .get(&DataKey::History)
            .unwrap_or_else(|| Vec::new(&env));
        let cutoff = env.ledger().timestamp().saturating_sub(window_secs as u64);
        u32::try_from(history.iter().filter(|s| s.timestamp >= cutoff).count())
            .unwrap_or(u32::MAX)
    }

    /// Whether the scorer has ever recorded a payment to `recipient`
    /// (S1's input).
    pub fn was_seen(env: Env, recipient: Address) -> bool {
        let history: Vec<Sighting> = env
            .storage()
            .instance()
            .get(&DataKey::History)
            .unwrap_or_else(|| Vec::new(&env));
        history
            .iter()
            .any(|s| s.recipient.as_ref() == Some(&recipient))
    }
}

/// The whole computation (SPEC §5). Pure given current state — `preview`
/// and `score` share it so a preview can never disagree with the gate.
fn evaluate(
    env: &Env,
    amount: i128,
    recipient: Option<Address>,
    remaining: i128,
    window_secs: u32,
) -> Verdict {
    let weights: Weights = env.storage().instance().get(&DataKey::Weights).unwrap();
    let history: Vec<Sighting> = env
        .storage()
        .instance()
        .get(&DataKey::History)
        .unwrap_or_else(|| Vec::new(env));
    let cutoff = env.ledger().timestamp().saturating_sub(window_secs as u64);

    let mut score: u32 = 0;
    let mut reasons: Vec<Symbol> = Vec::new(env);

    // S1 — first-time recipient: the scorer has never recorded a payment
    // to it. A context without a recipient (burn) has nothing to compare.
    let first_time = match &recipient {
        Some(r) => !history.iter().any(|s| s.recipient.as_ref() == Some(r)),
        None => false,
    };
    if first_time {
        score = score.saturating_add(weights.s1);
        reasons.push_back(symbol_short!("S1"));
    }

    // S2 — more than half of what is left of the daily budget.
    if amount > 0 && amount.saturating_mul(2) > remaining {
        score = score.saturating_add(weights.s2);
        reasons.push_back(symbol_short!("S2"));
    }

    // S3 — velocity: this payment would be the 3rd or later recorded
    // within the window.
    let prior_in_window = history.iter().filter(|s| s.timestamp >= cutoff).count();
    if prior_in_window.saturating_add(1) >= 3 {
        score = score.saturating_add(weights.s3);
        reasons.push_back(symbol_short!("S3"));
    }

    // S4 — near-limit probe: at least 90% of what is left.
    if amount > 0 && amount.saturating_mul(10) >= remaining.saturating_mul(9) {
        score = score.saturating_add(weights.s4);
        reasons.push_back(symbol_short!("S4"));
    }

    Verdict {
        score: score.min(100),
        reasons,
    }
}

mod test;
