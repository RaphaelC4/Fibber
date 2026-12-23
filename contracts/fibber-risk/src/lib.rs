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
//!   transaction, another contract) is refused by the host. Recorded state
//!   can therefore only change inside a payment transaction — and a vetoed
//!   or failed transaction rolls every write back, so there is no phantom
//!   velocity (SPEC §4).
//! - **Who may read:** [`FibberRisk::preview`] runs the identical
//!   computation with no writes and no auth — it is what the UI's verdict
//!   card shows before a payment is attempted.
//! - **Who may configure:** the scorer's `admin` (owner key) tunes the
//!   signal weights and pauses/unpauses. The veto *threshold* lives in
//!   the account's policy, not here (SPEC §5).
//!
//! # Bounded state
//!
//! - **Seen recipients** — one persistent entry per distinct recipient
//!   (`SeenRecipient(Address)`), written only by a successful payment to
//!   that recipient. Its TTL is refreshed on write to
//!   [`SEEN_TTL_EXTEND_TO`] ledgers (7 days, the testnet cap) whenever it
//!   falls below [`SEEN_TTL_THRESHOLD`], so a merchant paid during judging
//!   stays remembered. The set grows with distinct recipients, never with
//!   payment count; if an entry is ever archived after long inactivity the
//!   recipient is treated as first-time again (S1 is conservative: it
//!   raises the score, never lowers it).
//! - **Recent payments** — at most [`MAX_RECENT_PAYMENTS`] (64) latest
//!   timestamps in a FIFO ring in instance storage. S3 and
//!   `payments_in_window` count only entries inside the requested window,
//!   so storage stays bounded no matter how many payments settle and
//!   `payments_in_window` returns at most 64.
//!
//! # The computation (shown to judges verbatim)
//!
//! ```text
//! S1  recipient never seen by the scorer        +w.s1   (40)
//! S2  amount > 50% of remaining daily budget    +w.s2   (30)
//! S3  this payment is the 3rd+ in the window    +w.s3   (30)
//! S4  amount >= 90% of remaining daily budget   +w.s4   (20)
//! score = min(100, sum of fired weights); the account vetoes at >= its
//! policy.risk_threshold (demo policy: 50, so any two signals veto).
//! ```

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, Env, Symbol, Vec,
};

/// Recent-payment timestamp ring cap. S3 only needs to know whether there
/// were at least two prior payments in the window; 64 is ample headroom.
pub const MAX_RECENT_PAYMENTS: u32 = 64;

/// Refresh a recipient entry's TTL when it falls below this many ledgers
/// (about one day at 5 s per ledger).
pub const SEEN_TTL_THRESHOLD: u32 = 17_280;

/// Extend a recipient entry to this many ledgers from the current ledger on
/// write (7 days = testnet's maximum entry TTL).
pub const SEEN_TTL_EXTEND_TO: u32 = 120_960;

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

#[contracttype]
enum DataKey {
    Admin,
    Account,
    Weights,
    SeenRecipient(Address),
    RecentPayments,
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
    /// other caller is refused before any state changes. The writes commit
    /// only if the whole payment transaction succeeds.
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

        // Record AFTER computing: this payment is part of the
        // velocity/first-time state for subsequent evaluations. Both writes
        // live or die with the enclosing transaction.
        if let Some(address) = recipient {
            remember_recipient(&env, &address);
        }
        remember_timestamp(&env, env.ledger().timestamp());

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
    /// Capped at [`MAX_RECENT_PAYMENTS`] by construction.
    pub fn payments_in_window(env: Env, window_secs: u32) -> u32 {
        let recent: Vec<u64> = env
            .storage()
            .instance()
            .get(&DataKey::RecentPayments)
            .unwrap_or_else(|| Vec::new(&env));
        let cutoff = env.ledger().timestamp().saturating_sub(window_secs as u64);
        u32::try_from(recent.iter().filter(|t| *t >= cutoff).count()).unwrap_or(u32::MAX)
    }

    /// Whether the scorer remembers a payment to `recipient`
    /// (S1's input).
    pub fn was_seen(env: Env, recipient: Address) -> bool {
        is_seen(&env, &recipient)
    }
}

fn is_seen(env: &Env, recipient: &Address) -> bool {
    env.storage()
        .persistent()
        .has(&DataKey::SeenRecipient(recipient.clone()))
}

/// Marks `recipient` as seen in its own persistent entry and refreshes that
/// entry's TTL when it has fallen below [`SEEN_TTL_THRESHOLD`].
fn remember_recipient(env: &Env, recipient: &Address) {
    let key = DataKey::SeenRecipient(recipient.clone());
    let store = env.storage().persistent();
    if !store.has(&key) {
        store.set(&key, &true);
    }
    store.extend_ttl(&key, SEEN_TTL_THRESHOLD, SEEN_TTL_EXTEND_TO);
}

/// Appends `timestamp` to the FIFO recent-payment ring, preserving the cap.
fn remember_timestamp(env: &Env, timestamp: u64) {
    let mut recent: Vec<u64> = env
        .storage()
        .instance()
        .get(&DataKey::RecentPayments)
        .unwrap_or_else(|| Vec::new(env));
    recent.push_back(timestamp);
    if recent.len() > MAX_RECENT_PAYMENTS {
        recent.remove(0);
    }
    env.storage().instance().set(&DataKey::RecentPayments, &recent);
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
    let recent: Vec<u64> = env
        .storage()
        .instance()
        .get(&DataKey::RecentPayments)
        .unwrap_or_else(|| Vec::new(env));
    let cutoff = env.ledger().timestamp().saturating_sub(window_secs as u64);

    let mut score: u32 = 0;
    let mut reasons: Vec<Symbol> = Vec::new(env);

    // S1 — first-time recipient: no persistent seen entry yet.
    // A context without a recipient (burn) has nothing to compare.
    let first_time = match &recipient {
        Some(r) => !is_seen(env, r),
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
    let prior_in_window = recent.iter().filter(|t| *t >= cutoff).count();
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
