#![cfg(test)]
//! Unit tests for the rule-based scorer (SPEC §8: every gate proves
//! refusal). `preview` carries the pure math (S1–S4 boundaries, cap);
//! `score` tests prove the recording path demands the configured
//! account's authorization — the host refuses everyone else before any
//! state changes. The wallet-as-invoker happy path is proven end-to-end
//! in fibber-account's integration tests (the real pair together).
extern crate std;

use std::rc::Rc;

use ed25519_dalek::{Keypair, Signer as _};
use rand::{rngs::StdRng, SeedableRng};
use soroban_sdk::xdr::{
    AccountEntry, AccountEntryExt, AccountId, Hash as XdrHash, HashIdPreimage,
    HashIdPreimageSorobanAuthorizationWithAddress, InvokeContractArgs, LedgerEntry,
    LedgerEntryData, LedgerEntryExt, LedgerKey, LedgerKeyAccount, Limits, Limited, PublicKey,
    ScAddress, ScVal, SequenceNumber, Signer as XdrSigner, SignerKey, SorobanAddressCredentials,
    SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
    SorobanCredentials, StringM, Thresholds, Uint256, VecM, WriteXdr,
};
use soroban_sdk::{
    contracttype,
    testutils::{Address as _, Ledger as _},
    vec, Address, Bytes, BytesN, Env, IntoVal, TryFromVal, Val,
};

use crate::{Error, FibberRisk, FibberRiskClient, Weights};

const WINDOW: u32 = 86_400;
/// Signature expiry (ledgers) used by every test entry.
const EXP: u32 = 1000;

/// The `{public_key, signature}` shape the host parses for an account
/// signer's signature.
#[contracttype]
struct AccountSig {
    public_key: BytesN<32>,
    signature: BytesN<64>,
}

fn keypair(seed: u64) -> Keypair {
    Keypair::generate(&mut StdRng::seed_from_u64(seed))
}

/// `T -> ScVal` via the host's `Val` representation.
fn to_scval<T: IntoVal<Env, Val>>(e: &Env, v: T) -> ScVal {
    ScVal::try_from_val(e, &v.into_val(e)).unwrap()
}

/// Registers a Stellar account (G-address) with `key` as its only signer
/// — the host checks admin signatures against this entry.
fn register_stellar_account(e: &Env, key: &Keypair) -> Address {
    let raw = Uint256(key.public.to_bytes());
    let pk = PublicKey::PublicKeyTypeEd25519(raw.clone());
    let account_id = AccountId(pk.clone());
    let addr = Address::try_from_val(e, &ScAddress::Account(account_id.clone())).unwrap();

    let entry = Rc::new(LedgerEntry {
        data: LedgerEntryData::Account(AccountEntry {
            account_id: account_id.clone(),
            balance: 100_0000000,
            flags: 0,
            home_domain: Default::default(),
            inflation_dest: None,
            num_sub_entries: 0,
            seq_num: SequenceNumber(0),
            thresholds: Thresholds([1, 1, 1, 1]),
            signers: std::vec![XdrSigner {
                key: SignerKey::Ed25519(raw),
                weight: 1,
            }]
            .try_into()
            .unwrap(),
            ext: AccountEntryExt::V0,
        }),
        last_modified_ledger_seq: 0,
        ext: LedgerEntryExt::V0,
    });
    let key_entry = Rc::new(LedgerKey::Account(LedgerKeyAccount { account_id }));
    e.host().add_ledger_entry(&key_entry, &entry, None).unwrap();
    addr
}

/// The canonical payload a plain (non-delegated) account signs:
/// preimage-with-address, SHA-256 hashed — the exact bytes the host
/// verifies against.
fn auth_payload(
    e: &Env,
    account: &Address,
    nonce: i64,
    invocation: &SorobanAuthorizedInvocation,
) -> BytesN<32> {
    let preimage = HashIdPreimage::SorobanAuthorizationWithAddress(
        HashIdPreimageSorobanAuthorizationWithAddress {
            network_id: XdrHash(e.ledger().network_id().to_array()),
            address: account.clone().try_into().unwrap(),
            nonce,
            signature_expiration_ledger: EXP,
            invocation: invocation.clone(),
        },
    );
    let mut buf = std::vec::Vec::new();
    preimage
        .write_xdr(&mut Limited::new(&mut buf, Limits::none()))
        .unwrap();
    e.crypto().sha256(&Bytes::from_slice(e, &buf)).to_bytes()
}

/// An auth entry whose credentials are the plain account `signer` (the
/// scorer's admin) over `invocation`.
fn plain_signed_entry(
    e: &Env,
    signer: &Keypair,
    account: &Address,
    nonce: i64,
    invocation: SorobanAuthorizedInvocation,
) -> SorobanAuthorizationEntry {
    let payload = auth_payload(e, account, nonce, &invocation);
    let signature = signer.sign(&payload.to_array()).to_bytes();
    let sig_val = to_scval(
        e,
        vec![
            e,
            AccountSig {
                public_key: BytesN::from_array(e, &signer.public.to_bytes()),
                signature: BytesN::from_array(e, &signature),
            }
        ],
    );
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressV2(SorobanAddressCredentials {
            address: account.clone().try_into().unwrap(),
            nonce,
            signature_expiration_ledger: EXP,
            signature: sig_val,
        }),
        root_invocation: invocation,
    }
}

fn invocation(
    _e: &Env,
    contract: &Address,
    fn_name: &str,
    args: std::vec::Vec<ScVal>,
) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract.clone().try_into().unwrap(),
            function_name: StringM::try_from(fn_name).unwrap().into(),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: VecM::default(),
    }
}

fn score_invocation(
    e: &Env,
    risk: &Address,
    amount: i128,
    recipient: Option<Address>,
    remaining: i128,
    window: u32,
) -> SorobanAuthorizedInvocation {
    invocation(
        e,
        risk,
        "score",
        std::vec![
            to_scval(e, amount),
            to_scval(e, recipient),
            to_scval(e, remaining),
            to_scval(e, window),
        ],
    )
}

struct Fix<'a> {
    admin_key: Keypair,
    admin: Address,
    risk: Address,
    client: FibberRiskClient<'a>,
}

fn setup(e: &Env) -> Fix<'_> {
    let admin_key = keypair(7);
    let admin = register_stellar_account(e, &admin_key);
    // admin == account for unit tests: `score`'s require_auth then works
    // through a plain auth entry. The real contract-invoker path (the
    // wallet calling `score` from `__check_auth`) is covered by the
    // integration tests in fibber-account.
    let risk = e.register(FibberRisk, (admin.clone(), admin.clone()));
    let client = FibberRiskClient::new(e, &risk);
    Fix {
        admin_key,
        admin,
        risk,
        client,
    }
}

// ---------------------------------------------------------------------------
// preview — the pure computation (S1–S4, SPEC §5)
// ---------------------------------------------------------------------------

#[test]
fn preview_first_time_near_limit_scores_90() {
    let e = Env::default();
    let f = setup(&e);
    let recipient = Address::generate(&e);

    // First-time (S1 +40) + >50% of remaining (S2 +30) + >=90% (S4 +20).
    let v = f
        .client
        .try_preview(&950, &Some(recipient.clone()), &1000, &WINDOW)
        .unwrap()
        .unwrap();
    assert_eq!(v.score, 90);
    assert_eq!(v.reasons.len(), 3);
    assert_eq!(v.reasons.get(0).unwrap(), soroban_sdk::symbol_short!("S1"));
    assert_eq!(v.reasons.get(1).unwrap(), soroban_sdk::symbol_short!("S2"));
    assert_eq!(v.reasons.get(2).unwrap(), soroban_sdk::symbol_short!("S4"));
}

#[test]
fn preview_signal_boundaries() {
    let e = Env::default();
    let f = setup(&e);
    // recipient = None isolates S2/S4 (S1 needs a recipient to compare).

    // Exactly 50% of remaining: S2 is strictly-greater — does NOT fire.
    let v = f
        .client
        .try_preview(&500, &None, &1000, &WINDOW)
        .unwrap()
        .unwrap();
    assert_eq!(v.score, 0);
    assert_eq!(v.reasons.len(), 0);

    // One unit over half: S2 fires.
    let v = f.client.try_preview(&501, &None, &1000, &WINDOW).unwrap().unwrap();
    assert_eq!(v.score, 30);
    assert_eq!(v.reasons.get(0).unwrap(), soroban_sdk::symbol_short!("S2"));

    // Exactly 90% of remaining: S4 is >= — fires (plus S2).
    let v = f.client.try_preview(&900, &None, &1000, &WINDOW).unwrap().unwrap();
    assert_eq!(v.score, 50); // S2 + S4
    assert_eq!(v.reasons.len(), 2);

    // Just under 90%: S4 does not fire (S2 still does).
    let v = f.client.try_preview(&899, &None, &1000, &WINDOW).unwrap().unwrap();
    assert_eq!(v.score, 30);
    assert_eq!(v.reasons.len(), 1);
}

#[test]
fn preview_caps_at_100_after_weight_tuning() {
    let e = Env::default();
    let f = setup(&e);
    let recipient = Address::generate(&e);

    // Admin tunes every weight to 60 (S1+S2+S4 = 180 with no velocity).
    let weights = Weights {
        s1: 60,
        s2: 60,
        s3: 60,
        s4: 60,
    };
    let inv = invocation(
        &e,
        &f.risk,
        "set_weights",
        std::vec![to_scval(&e, weights.clone())],
    );
    e.set_auths(&[plain_signed_entry(
        &e,
        &f.admin_key,
        &f.admin,
        1,
        inv,
    )]);
    f.client.try_set_weights(&weights).unwrap().unwrap();
    assert_eq!(f.client.get_weights().s1, 60);

    let v = f
        .client
        .try_preview(&950, &Some(recipient), &1000, &WINDOW)
        .unwrap()
        .unwrap();
    assert_eq!(v.score, 100); // min(100, 60+60+60)
}

// ---------------------------------------------------------------------------
// score — authorization + recording
// ---------------------------------------------------------------------------

#[test]
fn score_without_account_authorization_is_refused() {
    let e = Env::default();
    let f = setup(&e);
    let recipient = Address::generate(&e);
    // No auth entry: the host refuses the recording call outright — an
    // unauthenticated caller can never touch the scorer's history.
    let res = f.client.try_score(&100, &Some(recipient), &1000, &WINDOW);
    assert!(res.is_err(), "score must require the account's authorization");
    assert_eq!(f.client.payments_in_window(&WINDOW), 0);
}

#[test]
fn score_records_history_and_preview_reflects_it() {
    let e = Env::default();
    e.ledger().set_timestamp(1_000_000);
    let f = setup(&e);
    let recipient = Address::generate(&e);

    // Preview never writes.
    let v = f
        .client
        .try_preview(&100, &Some(recipient.clone()), &1000, &WINDOW)
        .unwrap()
        .unwrap();
    assert_eq!(v.score, 40); // S1 only
    assert!(!f.client.was_seen(&recipient));
    assert_eq!(f.client.payments_in_window(&WINDOW), 0);

    // Authorized score records the payment.
    let inv = score_invocation(&e, &f.risk, 100, Some(recipient.clone()), 1000, WINDOW);
    e.set_auths(&[plain_signed_entry(&e, &f.admin_key, &f.admin, 1, inv)]);
    let v = f
        .client
        .try_score(&100, &Some(recipient.clone()), &1000, &WINDOW)
        .unwrap()
        .unwrap();
    assert_eq!(v.score, 40);
    assert!(f.client.was_seen(&recipient));
    assert_eq!(f.client.payments_in_window(&WINDOW), 1);

    // Second payment to the same recipient: S1 is gone (seen), velocity
    // is 1 prior + this = 2 — S3 needs 3.
    let v = f
        .client
        .try_preview(&100, &Some(recipient.clone()), &900, &WINDOW)
        .unwrap()
        .unwrap();
    assert_eq!(v.score, 0);

    let inv = score_invocation(&e, &f.risk, 100, Some(recipient.clone()), 900, WINDOW);
    e.set_auths(&[plain_signed_entry(&e, &f.admin_key, &f.admin, 2, inv)]);
    let v = f
        .client
        .try_score(&100, &Some(recipient.clone()), &900, &WINDOW)
        .unwrap()
        .unwrap();
    assert_eq!(v.score, 0);
    assert_eq!(f.client.payments_in_window(&WINDOW), 2);

    // Third: velocity reaches 3 — S3 fires.
    let inv = score_invocation(&e, &f.risk, 100, Some(recipient.clone()), 800, WINDOW);
    e.set_auths(&[plain_signed_entry(&e, &f.admin_key, &f.admin, 3, inv)]);
    let v = f
        .client
        .try_score(&100, &Some(recipient.clone()), &800, &WINDOW)
        .unwrap()
        .unwrap();
    assert_eq!(v.score, 30); // S3 only
    assert_eq!(v.reasons.get(0).unwrap(), soroban_sdk::symbol_short!("S3"));
    assert_eq!(f.client.payments_in_window(&WINDOW), 3);
}

// ---------------------------------------------------------------------------
// Pause — scorer unavailable must refuse verdicts (SPEC §8 test 10)
// ---------------------------------------------------------------------------

#[test]
fn paused_scorer_refuses_score_and_preview() {
    let e = Env::default();
    let f = setup(&e);
    let recipient = Address::generate(&e);

    let pause_inv = invocation(&e, &f.risk, "pause", std::vec![]);
    e.set_auths(&[plain_signed_entry(&e, &f.admin_key, &f.admin, 1, pause_inv)]);
    f.client.try_pause().unwrap().unwrap();
    assert!(f.client.is_paused());

    // Both entry points fail closed while paused — and `score` still
    // demands authorization before it even reports the pause.
    let inv = score_invocation(&e, &f.risk, 100, Some(recipient.clone()), 1000, WINDOW);
    e.set_auths(&[plain_signed_entry(&e, &f.admin_key, &f.admin, 2, inv)]);
    assert!(matches!(
        f.client.try_score(&100, &Some(recipient.clone()), &1000, &WINDOW),
        Err(Ok(Error::Paused))
    ));
    assert!(matches!(
        f.client.try_preview(&100, &Some(recipient.clone()), &1000, &WINDOW),
        Err(Ok(Error::Paused))
    ));
    assert_eq!(f.client.payments_in_window(&WINDOW), 0);

    // Unpause restores verdicts.
    let unpause_inv = invocation(&e, &f.risk, "unpause", std::vec![]);
    e.set_auths(&[plain_signed_entry(&e, &f.admin_key, &f.admin, 3, unpause_inv)]);
    f.client.try_unpause().unwrap().unwrap();
    assert!(!f.client.is_paused());

    let inv = score_invocation(&e, &f.risk, 100, Some(recipient.clone()), 1000, WINDOW);
    e.set_auths(&[plain_signed_entry(&e, &f.admin_key, &f.admin, 4, inv)]);
    let v = f
        .client
        .try_score(&100, &Some(recipient), &1000, &WINDOW)
        .unwrap()
        .unwrap();
    assert_eq!(v.score, 40);
}

// ---------------------------------------------------------------------------
// Administration requires the admin's signature
// ---------------------------------------------------------------------------

#[test]
fn set_weights_requires_admin_signature() {
    let e = Env::default();
    let f = setup(&e);
    let weights = Weights {
        s1: 1,
        s2: 2,
        s3: 3,
        s4: 4,
    };
    let inv = invocation(
        &e,
        &f.risk,
        "set_weights",
        std::vec![to_scval(&e, weights.clone())],
    );

    // A correctly-signed entry from a key that is NOT the admin: refused.
    let stranger_key = keypair(99);
    let stranger = register_stellar_account(&e, &stranger_key);
    e.set_auths(&[plain_signed_entry(&e, &stranger_key, &stranger, 1, inv.clone())]);
    assert!(
        f.client.try_set_weights(&weights).is_err(),
        "only the scorer admin may tune weights"
    );
    assert_eq!(f.client.get_weights().s1, 40); // defaults untouched

    // The admin's own signature goes through.
    e.set_auths(&[plain_signed_entry(&e, &f.admin_key, &f.admin, 2, inv)]);
    f.client.try_set_weights(&weights).unwrap().unwrap();
    assert_eq!(f.client.get_weights().s1, 1);
}
