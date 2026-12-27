#![cfg(test)]
//! Tests drive the REAL authorization path: `env.set_auths` supplies a
//! CAP-71 delegated-signer entry whose payload is genuinely ed25519-signed,
//! the host verifies the signature (signer weight, nonce, expiry), and
//! `__check_auth` runs exactly as it would on-chain. Refusals are asserted
//! by the wallet's own error code via the host's diagnostic events — the
//! caller only ever sees a generic auth failure.
//!
//! Test-only contracts (MockToken, MockScorer, BrokenScorer) are honest
//! stand-ins defined in-file per the official modular_account pattern; the
//! real fibber-risk pair is exercised together on testnet in the
//! integration milestone.
extern crate std;

use std::rc::Rc;

use ed25519_dalek::{Keypair, Signer as _};
use rand::{rngs::StdRng, SeedableRng};
use soroban_sdk::xdr::{
    AccountEntry, AccountEntryExt, AccountId, Hash as XdrHash, HashIdPreimage,
    HashIdPreimageSorobanAuthorizationWithAddress, InvokeContractArgs, LedgerEntry,
    LedgerEntryData, LedgerEntryExt, LedgerKey, LedgerKeyAccount, Limits, Limited, PublicKey,
    ScAddress, ScVal, SequenceNumber, Signer as XdrSigner, SignerKey, SorobanAddressCredentials,
    SorobanAddressCredentialsWithDelegates, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
    SorobanAuthorizedInvocation, SorobanCredentials, SorobanDelegateSignature, StringM, Thresholds,
    Uint256, VecM, WriteXdr,
};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, testutils::Ledger as _, vec, Address,
    Bytes, BytesN, Env, IntoVal, TryFromVal, Val, Vec,
};

use crate::{Error, FibberAccount, FibberAccountClient, Policy};
// The REAL scorer — linked as rlib so these tests prove the wallet and the
// production fibber-risk contract together, not a stand-in.
use fibber_risk::{FibberRisk, FibberRiskClient, Verdict};

const BUDGET: i128 = 1000;
const WINDOW: u32 = 86_400;
const THRESHOLD: u32 = 70;
/// Signature expiry (in ledgers) used by every test entry.
const EXP: u32 = 1000;

// ---------------------------------------------------------------------------
// Test-only contracts
// ---------------------------------------------------------------------------

#[contract]
pub struct MockToken;

#[contractimpl]
impl MockToken {
    /// Test-only stand-in for a SEP-41 token: its ONLY job is
    /// `from.require_auth()` so the wallet's gate is what runs. Not a real
    /// token — the demo uses testnet USDC.
    pub fn transfer(_env: Env, from: Address, _to: Address, _amount: i128) {
        from.require_auth();
    }

    pub fn approve(_env: Env, from: Address, _spender: Address, _amount: i128) {
        from.require_auth();
    }
}

#[contracttype]
enum MockData {
    Score,
}

/// Test-only stand-in for the real fibber-risk contract: constructor-fixed
/// verdict, same 4-arg `score(amount, recipient, remaining, window)` entry
/// point. NOT the production scorer — the real pair is proven in the
/// integration tests below.
#[contract]
pub struct MockScorer;

#[contractimpl]
impl MockScorer {
    pub fn __constructor(env: Env, score: u32) {
        env.storage().instance().set(&MockData::Score, &score);
    }

    pub fn score(env: Env, _amount: i128, _recipient: Option<Address>, _remaining: i128, _window: u32) -> crate::Verdict {
        let score: u32 = env.storage().instance().get(&MockData::Score).unwrap_or(0);
        crate::Verdict {
            score,
            reasons: Vec::new(&env),
        }
    }
}

/// A scorer that panics — models "scorer down". The wallet must refuse the
/// payment rather than let it through (fail-closed).
#[contract]
pub struct BrokenScorer;

#[contractimpl]
impl BrokenScorer {
    pub fn score(_env: Env, _amount: i128, _recipient: Option<Address>, _remaining: i128, _window: u32) -> crate::Verdict {
        panic!("scorer unavailable");
    }
}

#[contracttype]
enum SplitData {
    Partner,
}

/// Test-only token whose `transfer` also forwards the same payment to a
/// second token. One authorization entry therefore contains TWO transfer
/// nodes (root + sub) — exactly what the budget-sum test needs (SPEC §8
/// test 14). Forwarding models a payment split; NOT a production token.
#[contract]
pub struct SplitToken;

#[contractimpl]
impl SplitToken {
    pub fn __constructor(env: Env, partner: Address) {
        env.storage().instance().set(&SplitData::Partner, &partner);
    }

    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        from.require_auth();
        let partner: Address = env.storage().instance().get(&SplitData::Partner).unwrap();
        MockTokenClient::new(&env, &partner).transfer(&from, &to, &amount);
    }
}

/// The `{public_key, signature}` shape the host parses for an account
/// delegate's signature.
#[contracttype]
struct AccountSig {
    public_key: BytesN<32>,
    signature: BytesN<64>,
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

fn keypair(seed: u64) -> Keypair {
    Keypair::generate(&mut StdRng::seed_from_u64(seed))
}

/// `T -> ScVal` via the host's `Val` representation — primitives and
/// contract types all reach `ScVal` this way (there is no direct
/// `IntoVal<Env, ScVal>` for them).
fn to_scval<T: IntoVal<Env, Val>>(e: &Env, v: T) -> ScVal {
    ScVal::try_from_val(e, &v.into_val(e)).unwrap()
}

/// Registers a Stellar account (G-address) in the test ledger with `key` as
/// its only signer — the host checks that a delegate's signing key is a
/// registered signer of the delegate account.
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
            // The account's own key is its only signer with weight 1 — the
            // host checks a delegate's signing key against this list.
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

/// The canonical payload every delegate signs: preimage-with-address (used
/// because the entry carries CAP-71 delegates), SHA-256 hashed — the exact
/// bytes the host verifies against.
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

/// Builds an auth entry whose root address is the wallet and whose CAP-71
/// delegate is `delegate`'s account. `signer` produces the signature —
/// normally the same key; passing a different one models a forged entry.
fn entry_with(
    e: &Env,
    account: &Address,
    delegate: &Keypair,
    signer: &Keypair,
    nonce: i64,
    invocation: SorobanAuthorizedInvocation,
) -> SorobanAuthorizationEntry {
    let payload = auth_payload(e, account, nonce, &invocation);
    let signature = signer.sign(&payload.to_array()).to_bytes();
    let delegate_sig: ScVal = to_scval(
        e,
        vec![
            e,
            AccountSig {
                public_key: BytesN::from_array(e, &delegate.public.to_bytes()),
                signature: BytesN::from_array(e, &signature),
            }
        ],
    );

    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressWithDelegates(
            SorobanAddressCredentialsWithDelegates {
                address_credentials: SorobanAddressCredentials {
                    address: account.clone().try_into().unwrap(),
                    nonce,
                    signature_expiration_ledger: EXP,
                    // The wallet authenticates through its delegates; the
                    // contract itself signs nothing.
                    signature: ScVal::Void,
                },
                delegates: std::vec![SorobanDelegateSignature {
                    address: ScAddress::Account(AccountId(PublicKey::PublicKeyTypeEd25519(
                        Uint256(delegate.public.to_bytes()),
                    ))),
                    signature: delegate_sig,
                    nested_delegates: VecM::default(),
                }]
                .try_into()
                .unwrap(),
            },
        ),
        root_invocation: invocation,
    }
}

fn signed_entry(
    e: &Env,
    account: &Address,
    delegate: &Keypair,
    nonce: i64,
    invocation: SorobanAuthorizedInvocation,
) -> SorobanAuthorizationEntry {
    entry_with(e, account, delegate, delegate, nonce, invocation)
}

/// An auth entry for a PLAIN account (no delegates): root address is the
/// G-account itself and the signature is the host's account-signer format
/// (`Vec[AccountSig]`). Used for the scorer's admin calls (owner key on
/// the risk contract) — a different nonce space from wallet-root entries.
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

fn transfer_invocation(
    e: &Env,
    token: &Address,
    from: &Address,
    to: &Address,
    amount: i128,
) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: token.clone().try_into().unwrap(),
            function_name: StringM::try_from("transfer").unwrap().into(),
            args: std::vec![
                ScVal::Address(from.clone().try_into().unwrap()),
                ScVal::Address(to.clone().try_into().unwrap()),
                to_scval(e, amount),
            ]
            .try_into()
            .unwrap(),
        }),
        sub_invocations: VecM::default(),
    }
}

fn approve_invocation(
    e: &Env,
    token: &Address,
    from: &Address,
    spender: &Address,
    amount: i128,
) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: token.clone().try_into().unwrap(),
            function_name: StringM::try_from("approve").unwrap().into(),
            args: std::vec![
                ScVal::Address(from.clone().try_into().unwrap()),
                ScVal::Address(spender.clone().try_into().unwrap()),
                to_scval(e, amount),
            ]
            .try_into()
            .unwrap(),
        }),
        sub_invocations: VecM::default(),
    }
}

/// One authorization entry containing TWO transfer nodes: the root
/// `SplitToken.transfer` and the forwarded `partner.transfer` it executes
/// — the shape needed to prove the budget sums an entire payment tree.
fn split_transfer_invocation(
    e: &Env,
    split: &Address,
    partner: &Address,
    from: &Address,
    to: &Address,
    amount: i128,
) -> SorobanAuthorizedInvocation {
    let transfer_fn = |contract: &Address| InvokeContractArgs {
        contract_address: contract.clone().try_into().unwrap(),
        function_name: StringM::try_from("transfer").unwrap().into(),
        args: std::vec![
            ScVal::Address(from.clone().try_into().unwrap()),
            ScVal::Address(to.clone().try_into().unwrap()),
            to_scval(e, amount),
        ]
        .try_into()
        .unwrap(),
    };
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(transfer_fn(split)),
        sub_invocations: std::vec![SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(transfer_fn(partner)),
            sub_invocations: VecM::default(),
        }]
        .try_into()
        .unwrap(),
    }
}

fn admin_invocation(
    _e: &Env,
    account: &Address,
    fn_name: &str,
    args: std::vec::Vec<ScVal>,
) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: account.clone().try_into().unwrap(),
            function_name: StringM::try_from(fn_name).unwrap().into(),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: VecM::default(),
    }
}

struct Fix {
    owner_key: Keypair,
    agent_key: Keypair,
    owner: Address,
    token: Address,
    recipient: Address,
    account: Address,
}

fn setup_with_scorer(e: &Env, scorer: Address) -> Fix {
    let owner_key = keypair(7);
    let agent_key = keypair(11);
    let owner = register_stellar_account(e, &owner_key);
    let agent = register_stellar_account(e, &agent_key);
    let token = e.register(MockToken, ());
    let recipient = register_stellar_account(e, &keypair(21));
    let policy = Policy {
        daily_budget: BUDGET,
        window_secs: WINDOW,
        token_allowlist: vec![e, token.clone()],
        recipient_allowlist: vec![e, recipient.clone()],
        risk_threshold: THRESHOLD,
    };
    let account = e.register(FibberAccount, (owner.clone(), agent.clone(), scorer, policy));
    Fix {
        owner_key,
        agent_key,
        owner,
        token,
        recipient,
        account,
    }
}

fn setup(e: &Env, score: u32) -> Fix {
    setup_with_scorer(e, e.register(MockScorer, (score,)))
}

/// The caller only sees a generic auth failure; the wallet's own refusal
/// code lives in the host's diagnostic events.
fn assert_check_auth_error(env: &Env, expected: Error) {
    let needle = std::format!("Error(Contract, #{})", expected as u32);
    let found = env
        .host()
        .get_diagnostic_events()
        .unwrap()
        .0
        .iter()
        .any(|event| std::format!("{event}").contains(&needle));
    assert!(found, "expected a diagnostic event reporting {needle}");
}

// ---------------------------------------------------------------------------
// Owner path
// ---------------------------------------------------------------------------

#[test]
fn owner_can_admin_set_policy() {
    let e = Env::default();
    let f = setup(&e, 50);
    let mut policy = FibberAccountClient::new(&e, &f.account).get_policy();
    policy.daily_budget = 555;

    let invocation = admin_invocation(
        &e,
        &f.account,
        "set_policy",
        std::vec![to_scval(&e, policy.clone())],
    );
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, invocation)]);
    FibberAccountClient::new(&e, &f.account)
        .try_set_policy(&policy)
        .unwrap()
        .unwrap();
    assert_eq!(
        FibberAccountClient::new(&e, &f.account)
            .get_policy()
            .daily_budget,
        555
    );
}

#[test]
fn owner_can_transfer_ownership_and_old_owner_loses_admin() {
    let e = Env::default();
    let f = setup(&e, 50);
    let new_owner_key = keypair(31);
    let new_owner = register_stellar_account(&e, &new_owner_key);

    // The current owner hands ownership to a new key.
    let inv = admin_invocation(
        &e,
        &f.account,
        "set_owner",
        std::vec![to_scval(&e, new_owner.clone())],
    );
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, inv)]);
    FibberAccountClient::new(&e, &f.account)
        .try_set_owner(&new_owner)
        .unwrap()
        .unwrap();
    assert_eq!(
        FibberAccountClient::new(&e, &f.account).get_owner(),
        new_owner
    );

    // The new owner can administer... (the wallet's nonce counts every
    // signed entry on the wallet, whichever delegate key signed it)
    let inv = admin_invocation(&e, &f.account, "pause", std::vec![]);
    e.set_auths(&[signed_entry(&e, &f.account, &new_owner_key, 2, inv)]);
    FibberAccountClient::new(&e, &f.account)
        .try_pause()
        .unwrap()
        .unwrap();
    assert!(FibberAccountClient::new(&e, &f.account).is_paused());

    // ...and the previous owner is refused administration.
    let inv = admin_invocation(&e, &f.account, "unpause", std::vec![]);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 3, inv)]);
    let res = FibberAccountClient::new(&e, &f.account).try_unpause();
    assert!(res.is_err(), "the previous owner must lose admin rights");
    assert_check_auth_error(&e, Error::UnknownDelegate);
    assert!(FibberAccountClient::new(&e, &f.account).is_paused());
}

#[test]
fn owner_can_reset_agent_and_old_agent_loses_access() {
    let e = Env::default();
    let f = setup(&e, 50);
    let new_agent_key = keypair(41);
    let new_agent = register_stellar_account(&e, &new_agent_key);

    // The owner replaces the agent key.
    let inv = admin_invocation(
        &e,
        &f.account,
        "set_agent",
        std::vec![to_scval(&e, new_agent.clone())],
    );
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, inv)]);
    FibberAccountClient::new(&e, &f.account)
        .try_set_agent(&new_agent)
        .unwrap()
        .unwrap();
    assert_eq!(
        FibberAccountClient::new(&e, &f.account).get_agent(),
        new_agent
    );

    // The new agent can pay within policy.
    let inv = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &new_agent_key, 2, inv)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &100)
        .unwrap()
        .unwrap();
    assert_eq!(
        FibberAccountClient::new(&e, &f.account).spent_in_window(),
        100
    );

    // The previous agent is no longer a registered delegate.
    let inv = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 3, inv)]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &100);
    assert!(res.is_err(), "the replaced agent must lose access");
    assert_check_auth_error(&e, Error::UnknownDelegate);
    assert_eq!(
        FibberAccountClient::new(&e, &f.account).spent_in_window(),
        100
    );
}

#[test]
fn owner_payment_passes_risk_gate() {
    let e = Env::default();
    let f = setup(&e, 50); // score 50 < threshold 70
    let invocation = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, invocation)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &100)
        .unwrap()
        .unwrap();
    // Owner payments bypass the budget, never the risk gate — and never
    // consume the agent's budget.
    assert_eq!(FibberAccountClient::new(&e, &f.account).spent_in_window(), 0);
}

#[test]
fn owner_payment_vetoed_at_threshold() {
    let e = Env::default();
    let f = setup(&e, 70); // score == threshold => veto
    let invocation = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, invocation)]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &100);
    assert!(res.is_err(), "payment at the risk threshold must be refused");
    assert_check_auth_error(&e, Error::RiskVetoed);
}

/// SPEC §8 test 8 — score == threshold-1 is the last passing boundary.
#[test]
fn owner_payment_allowed_below_threshold() {
    let e = Env::default();
    let f = setup(&e, THRESHOLD - 1); // 69 < 70
    let invocation = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, invocation)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &100)
        .unwrap()
        .unwrap();
}

/// `approve` is a payment context (SEP-41): the owner may use it, but it
/// still goes through the separate risk scorer. A veto must surface as
/// `RiskVetoed` (not success via the admin branch, and not MalformedPayment
/// from parsing the wrong argument slots).
#[test]
fn owner_approve_is_subject_to_risk_gate() {
    let e = Env::default();
    let f = setup(&e, 70); // score == threshold => veto
    let inv = approve_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, inv)]);
    let res = MockTokenClient::new(&e, &f.token).try_approve(&f.account, &f.recipient, &100);
    assert!(res.is_err(), "approve must hit the risk gate and be vetoed");
    assert_check_auth_error(&e, Error::RiskVetoed);
}

/// Boundary: negative amounts are `MalformedPayment`, zero is not negative
/// and stays a valid (no-op) transfer.
#[test]
fn zero_amount_transfer_is_not_malformed() {
    let e = Env::default();
    let f = setup(&e, 50);
    let inv = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 0);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, inv)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &0)
        .unwrap()
        .unwrap();
}

// ---------------------------------------------------------------------------
// Delegate identity
// ---------------------------------------------------------------------------

#[test]
fn unknown_delegate_is_rejected() {
    let e = Env::default();
    let f = setup(&e, 50);
    let stranger = keypair(99); // correctly signed, but never registered
    let invocation = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &stranger, 1, invocation)]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &100);
    assert!(res.is_err());
    assert_check_auth_error(&e, Error::UnknownDelegate);
}

#[test]
fn empty_delegates_are_rejected() {
    let e = Env::default();
    let f = setup(&e, 50);
    let invocation = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    let entry = SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressWithDelegates(
            SorobanAddressCredentialsWithDelegates {
                address_credentials: SorobanAddressCredentials {
                    address: f.account.clone().try_into().unwrap(),
                    nonce: 1,
                    signature_expiration_ledger: EXP,
                    signature: ScVal::Void,
                },
                delegates: VecM::default(),
            },
        ),
        root_invocation: invocation,
    };
    e.set_auths(&[entry]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &100);
    assert!(res.is_err());
    assert_check_auth_error(&e, Error::InsufficientDelegates);
}

#[test]
fn bad_delegate_signature_is_refused() {
    let e = Env::default();
    let f = setup(&e, 50);
    let wrong_key = keypair(99);
    let invocation = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    // Attached delegate = the registered agent, but the payload was signed
    // by a different key: the host's ed25519 verification fails and the
    // payment never executes. (The same entry shape with the right key
    // passes in `agent_transfer_allowed`, so the signature is the only
    // difference.)
    e.set_auths(&[entry_with(
        &e,
        &f.account,
        &f.agent_key,
        &wrong_key,
        1,
        invocation,
    )]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &100);
    assert!(
        res.is_err(),
        "a payment signed by the wrong key must not execute"
    );
}

// ---------------------------------------------------------------------------
// Agent scope + policy
// ---------------------------------------------------------------------------

#[test]
fn agent_transfer_allowed() {
    let e = Env::default();
    let f = setup(&e, 50);
    let invocation = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 1, invocation)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &100)
        .unwrap()
        .unwrap();
    // The agent's spend accrues against the budget.
    assert_eq!(FibberAccountClient::new(&e, &f.account).spent_in_window(), 100);
}

#[test]
fn agent_over_budget_is_rejected() {
    let e = Env::default();
    let f = setup(&e, 50);

    let inv1 = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 600);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 1, inv1)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &600)
        .unwrap()
        .unwrap();

    // 600 + 500 > 1000: refused — and the first 600 stays recorded.
    let inv2 = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 500);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 2, inv2)]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &500);
    assert!(res.is_err());
    assert_check_auth_error(&e, Error::DailyBudgetExceeded);
    assert_eq!(FibberAccountClient::new(&e, &f.account).spent_in_window(), 600);
}

/// SPEC §8 test 14 — ONE authorization entry carrying two transfers: the
/// budget must sum the whole tree, count it once, and refuse when the sum
/// exceeds the limit even though each transfer alone would fit.
#[test]
fn multi_transfer_entry_sums_budget() {
    let e = Env::default();
    let owner_key = keypair(7);
    let agent_key = keypair(11);
    let owner = register_stellar_account(&e, &owner_key);
    let agent = register_stellar_account(&e, &agent_key);
    let partner = e.register(MockToken, ());
    let split = e.register(SplitToken, (partner.clone(),));
    let recipient = register_stellar_account(&e, &keypair(21));
    let policy = Policy {
        daily_budget: BUDGET, // 1000
        window_secs: WINDOW,
        token_allowlist: vec![&e, split.clone(), partner.clone()],
        recipient_allowlist: vec![&e, recipient.clone()],
        risk_threshold: THRESHOLD,
    };
    let scorer = e.register(MockScorer, (50u32,));
    let account = e.register(FibberAccount, (owner.clone(), agent.clone(), scorer, policy));
    let f = Fix {
        owner_key,
        agent_key,
        owner,
        token: split,
        recipient,
        account,
    };

    // 600 + 600 = 1200 > 1000. A gate that looked only at the first
    // context would pass this (600 alone fits) — the refusal proves the
    // budget saw BOTH transfers, and nothing was recorded.
    let inv1 = split_transfer_invocation(&e, &f.token, &partner, &f.account, &f.recipient, 600);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 1, inv1)]);
    let res = SplitTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &600);
    assert!(res.is_err(), "the SUM of the entry must be what the budget sees");
    assert_check_auth_error(&e, Error::DailyBudgetExceeded);
    assert_eq!(FibberAccountClient::new(&e, &f.account).spent_in_window(), 0);

    // 500 + 500 = 1000 == budget: allowed, and recorded ONCE as the sum.
    let inv2 = split_transfer_invocation(&e, &f.token, &partner, &f.account, &f.recipient, 500);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 2, inv2)]);
    SplitTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &500)
        .unwrap()
        .unwrap();
    assert_eq!(FibberAccountClient::new(&e, &f.account).spent_in_window(), 1000);

    // The budget is now fully consumed: one more unit is refused.
    let inv3 = transfer_invocation(&e, &partner, &f.account, &f.recipient, 1);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 3, inv3)]);
    let res = MockTokenClient::new(&e, &partner).try_transfer(&f.account, &f.recipient, &1);
    assert!(res.is_err());
    assert_check_auth_error(&e, Error::DailyBudgetExceeded);
}

#[test]
fn agent_token_not_allowlisted() {
    let e = Env::default();
    let f = setup(&e, 50);
    let token2 = e.register(MockToken, ());
    let invocation = transfer_invocation(&e, &token2, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 1, invocation)]);
    let res = MockTokenClient::new(&e, &token2).try_transfer(&f.account, &f.recipient, &100);
    assert!(res.is_err());
    assert_check_auth_error(&e, Error::TokenNotAllowlisted);
}

#[test]
fn agent_recipient_not_allowlisted() {
    let e = Env::default();
    let f = setup(&e, 50);
    let stranger_recipient = register_stellar_account(&e, &keypair(55));
    let invocation = transfer_invocation(&e, &f.token, &f.account, &stranger_recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 1, invocation)]);
    let res =
        MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &stranger_recipient, &100);
    assert!(res.is_err());
    assert_check_auth_error(&e, Error::RecipientNotAllowlisted);
}

#[test]
fn negative_amount_is_refused_as_malformed() {
    let e = Env::default();
    let f = setup(&e, 50);
    // MockToken::transfer calls from.require_auth() before it looks at the
    // amount, so a negative amount reaches the wallet's gate — which must
    // refuse it as malformed rather than let it through the budget math.
    let invocation = transfer_invocation(&e, &f.token, &f.account, &f.recipient, -5);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 1, invocation)]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &-5);
    assert!(res.is_err(), "a negative amount must never execute");
    assert_check_auth_error(&e, Error::MalformedPayment);
}

#[test]
fn agent_cannot_admin() {
    let e = Env::default();
    let f = setup(&e, 50);
    let mut policy = FibberAccountClient::new(&e, &f.account).get_policy();
    policy.daily_budget = 999_999;
    let invocation = admin_invocation(
        &e,
        &f.account,
        "set_policy",
        std::vec![to_scval(&e, policy.clone())],
    );
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 1, invocation)]);
    let res = FibberAccountClient::new(&e, &f.account).try_set_policy(&policy);
    assert!(res.is_err(), "the agent must never change policy");
    assert_check_auth_error(&e, Error::AgentScopeExceeded);
    // Policy untouched.
    assert_eq!(
        FibberAccountClient::new(&e, &f.account)
            .get_policy()
            .daily_budget,
        BUDGET
    );
}

#[test]
fn agent_cannot_approve() {
    let e = Env::default();
    let f = setup(&e, 50);
    let invocation = approve_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 1, invocation)]);
    let res = MockTokenClient::new(&e, &f.token).try_approve(&f.account, &f.recipient, &100);
    assert!(res.is_err(), "the agent may only invoke plain transfers");
    assert_check_auth_error(&e, Error::AgentScopeExceeded);
}

// ---------------------------------------------------------------------------
// Risk gate fail-closed
// ---------------------------------------------------------------------------

#[test]
fn scorer_unavailable_fails_closed() {
    let e = Env::default();
    let broken = e.register(BrokenScorer, ());
    let f = setup_with_scorer(&e, broken);
    let invocation = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 1, invocation)]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &100);
    assert!(
        res.is_err(),
        "a broken risk scorer must refuse the payment, never pass it"
    );
    assert_check_auth_error(&e, Error::ScorerUnavailable);
}

// ---------------------------------------------------------------------------
// Pause
// ---------------------------------------------------------------------------

#[test]
fn paused_blocks_payments_but_not_admin() {
    let e = Env::default();
    let f = setup(&e, 50);

    // Owner pauses.
    let inv1 = admin_invocation(&e, &f.account, "pause", std::vec![]);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, inv1)]);
    FibberAccountClient::new(&e, &f.account).try_pause().unwrap().unwrap();

    // Payments refused — even the owner's.
    let inv2 = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 2, inv2)]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &100);
    assert!(res.is_err());
    assert_check_auth_error(&e, Error::Paused);

    // Administration survives the pause: unpause works.
    let inv3 = admin_invocation(&e, &f.account, "unpause", std::vec![]);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 3, inv3)]);
    FibberAccountClient::new(&e, &f.account).try_unpause().unwrap().unwrap();

    // Payments flow again.
    let inv4 = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 4, inv4)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &100)
        .unwrap()
        .unwrap();
}

#[test]
fn is_paused_tracks_pause_and_unpause() {
    let e = Env::default();
    let f = setup(&e, 50);
    let client = FibberAccountClient::new(&e, &f.account);
    assert!(!client.is_paused());

    let inv1 = admin_invocation(&e, &f.account, "pause", std::vec![]);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, inv1)]);
    client.try_pause().unwrap().unwrap();
    assert!(client.is_paused());

    let inv2 = admin_invocation(&e, &f.account, "unpause", std::vec![]);
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 2, inv2)]);
    client.try_unpause().unwrap().unwrap();
    assert!(!client.is_paused());
}

// ---------------------------------------------------------------------------
// Rolling window
// ---------------------------------------------------------------------------

#[test]
fn budget_window_rollover() {
    let e = Env::default();
    let f = setup(&e, 50);
    e.ledger().set_timestamp(1_000_000);

    // Fill the window exactly.
    let inv1 = transfer_invocation(&e, &f.token, &f.account, &f.recipient, BUDGET);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 1, inv1)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &BUDGET)
        .unwrap()
        .unwrap();

    // One more unit is over budget...
    let inv2 = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 1);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 2, inv2)]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &1);
    assert!(res.is_err());
    assert_check_auth_error(&e, Error::DailyBudgetExceeded);

    // ...until the rolling window moves past the recorded spend.
    e.ledger().set_timestamp(1_000_000 + WINDOW as u64 + 1);
    let inv3 = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 1);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 3, inv3)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &1)
        .unwrap()
        .unwrap();
    assert_eq!(FibberAccountClient::new(&e, &f.account).spent_in_window(), 1);
}

// ---------------------------------------------------------------------------
// Administration requires authorization
// ---------------------------------------------------------------------------

#[test]
fn admin_without_authorization_is_rejected() {
    let e = Env::default();
    let f = setup(&e, 50);
    let mut policy = FibberAccountClient::new(&e, &f.account).get_policy();
    policy.daily_budget = 999_999;
    // No auth entry at all: administration requires the owner's signature.
    let res = FibberAccountClient::new(&e, &f.account).try_set_policy(&policy);
    assert!(res.is_err());
    assert_eq!(
        FibberAccountClient::new(&e, &f.account)
            .get_policy()
            .daily_budget,
        BUDGET
    );
}

#[test]
fn invalid_policy_is_refused_and_stored_policy_unchanged() {
    let e = Env::default();
    let f = setup(&e, 50);
    let mut policy = FibberAccountClient::new(&e, &f.account).get_policy();
    policy.window_secs = 0; // would silently disable the rolling budget window

    // Owner auth entry present, so require_auth passes and validate_policy
    // is what refuses: a zero window (or negative budget) is rejected at
    // configuration time instead of shipping a policy that never enforces.
    let invocation = admin_invocation(
        &e,
        &f.account,
        "set_policy",
        std::vec![to_scval(&e, policy.clone())],
    );
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, invocation)]);
    let res = FibberAccountClient::new(&e, &f.account).try_set_policy(&policy);
    assert!(res.is_err(), "a policy with a zero window must be refused");

    // Stored policy untouched — the refusal left no partial write.
    let stored = FibberAccountClient::new(&e, &f.account).get_policy();
    assert_eq!(stored.window_secs, WINDOW);
    assert_eq!(stored.daily_budget, BUDGET);
    assert_eq!(stored.risk_threshold, THRESHOLD);
}

/// `validate_policy` refuses a negative budget...
#[test]
fn negative_daily_budget_is_refused() {
    let e = Env::default();
    let f = setup(&e, 50);
    let mut policy = FibberAccountClient::new(&e, &f.account).get_policy();
    policy.daily_budget = -1;

    let invocation = admin_invocation(
        &e,
        &f.account,
        "set_policy",
        std::vec![to_scval(&e, policy.clone())],
    );
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, invocation)]);
    let res = FibberAccountClient::new(&e, &f.account).try_set_policy(&policy);
    assert!(res.is_err(), "a negative daily budget must be refused");
    assert_eq!(
        FibberAccountClient::new(&e, &f.account)
            .get_policy()
            .daily_budget,
        BUDGET
    );
}

/// ...but a zero budget is explicit, not negative, and stays valid.
#[test]
fn zero_daily_budget_is_accepted() {
    let e = Env::default();
    let f = setup(&e, 50);
    let mut policy = FibberAccountClient::new(&e, &f.account).get_policy();
    policy.daily_budget = 0;

    let invocation = admin_invocation(
        &e,
        &f.account,
        "set_policy",
        std::vec![to_scval(&e, policy.clone())],
    );
    e.set_auths(&[signed_entry(&e, &f.account, &f.owner_key, 1, invocation)]);
    FibberAccountClient::new(&e, &f.account)
        .try_set_policy(&policy)
        .unwrap()
        .unwrap();
    assert_eq!(
        FibberAccountClient::new(&e, &f.account)
            .get_policy()
            .daily_budget,
        0
    );
}

// ---------------------------------------------------------------------------
// Real scorer integration — the wallet + the production fibber-risk
// contract linked into one test binary (SPEC §7 deploy order, §8 tests
// 9–10, demo scenarios 4–5).
// ---------------------------------------------------------------------------

/// Production deploy order: wallet first (placeholder scorer), then the
/// real `FibberRisk(owner, wallet)`, then owner-signed `set_scorer` — the
/// one late binding that makes the two contracts reference each other.
fn setup_real_scorer(e: &Env) -> (Fix, Address) {
    let placeholder = e.register(MockScorer, (50u32,));
    let f = setup_with_scorer(e, placeholder);
    let risk = e.register(FibberRisk, (f.owner.clone(), f.account.clone()));
    let inv = admin_invocation(e, &f.account, "set_scorer", std::vec![to_scval(e, risk.clone())]);
    e.set_auths(&[signed_entry(e, &f.account, &f.owner_key, 1, inv)]);
    FibberAccountClient::new(e, &f.account)
        .try_set_scorer(&risk)
        .unwrap()
        .unwrap();
    (f, risk)
}

/// The UI verdict card: what the gate would decide right now (no writes,
/// no auth). `remaining` is the wallet's remaining daily budget.
fn preview(e: &Env, risk: &Address, amount: i128, recipient: &Address, remaining: i128) -> Verdict {
    FibberRiskClient::new(e, risk)
        .try_preview(&amount, &Some(recipient.clone()), &remaining, &WINDOW)
        .unwrap()
        .unwrap()
}

/// Demo scenario 4 / SPEC §8: a first-time recipient at 95% of the daily
/// budget scores 90 (S1 40 + S2 30 + S4 20) ≥ threshold 70 — the REAL
/// scorer vetoes. The budget itself is fine (950 ≤ 1000), so the refusal
/// proves the risk gate did it. Nothing is spent, and the vetoed attempt
/// leaves no phantom history (SPEC §4).
#[test]
fn real_scorer_vetoes_first_time_near_limit() {
    let e = Env::default();
    let (f, risk) = setup_real_scorer(&e);
    let rc = FibberRiskClient::new(&e, &risk);

    // The verdict card shows the computation BEFORE the attempt.
    let v = preview(&e, &risk, 950, &f.recipient, BUDGET);
    assert_eq!(v.score, 90);
    assert_eq!(v.reasons.len(), 3);
    assert_eq!(v.reasons.get(0).unwrap(), symbol_short!("S1"));
    assert_eq!(v.reasons.get(1).unwrap(), symbol_short!("S2"));
    assert_eq!(v.reasons.get(2).unwrap(), symbol_short!("S4"));

    let inv = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 950);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 2, inv)]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &950);
    assert!(res.is_err(), "score 90 >= threshold 70 must be vetoed");
    assert_check_auth_error(&e, Error::RiskVetoed);
    assert_eq!(FibberAccountClient::new(&e, &f.account).spent_in_window(), 0);
    // The vetoed transaction committed nothing — no phantom velocity.
    assert_eq!(rc.payments_in_window(&WINDOW), 0);
    assert!(!rc.was_seen(&f.recipient));
}

/// The scorer records what it allows, and the record changes the next
/// verdict: first payment 40 (S1), repeat 0, third 30 (S3 velocity) —
/// all below threshold, all settled, budget consumed exactly.
#[test]
fn real_scorer_records_and_allows_repeat_recipient() {
    let e = Env::default();
    let (f, risk) = setup_real_scorer(&e);
    let rc = FibberRiskClient::new(&e, &risk);
    let acct = FibberAccountClient::new(&e, &f.account);

    // Payment 1: first-time recipient → 40 (S1 only) < 70 → allowed.
    let v = preview(&e, &risk, 100, &f.recipient, 1000);
    assert_eq!(v.score, 40);
    let inv = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 2, inv)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &100)
        .unwrap()
        .unwrap();
    assert_eq!(acct.spent_in_window(), 100);
    assert!(rc.was_seen(&f.recipient));
    assert_eq!(rc.payments_in_window(&WINDOW), 1);

    // Payment 2: recipient seen, small vs remaining → 0 → allowed.
    let v = preview(&e, &risk, 100, &f.recipient, 900);
    assert_eq!(v.score, 0);
    let inv = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 3, inv)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &100)
        .unwrap()
        .unwrap();
    assert_eq!(acct.spent_in_window(), 200);
    assert_eq!(rc.payments_in_window(&WINDOW), 2);

    // Payment 3: 3rd in the window → S3 velocity (30) < 70 → allowed.
    let v = preview(&e, &risk, 100, &f.recipient, 800);
    assert_eq!(v.score, 30);
    assert_eq!(v.reasons.len(), 1);
    assert_eq!(v.reasons.get(0).unwrap(), symbol_short!("S3"));
    let inv = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 4, inv)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &100)
        .unwrap()
        .unwrap();
    assert_eq!(acct.spent_in_window(), 300);
    assert_eq!(rc.payments_in_window(&WINDOW), 3);
}

/// SPEC §8 test 10 / demo scenario 5: the owner pauses the scorer (admin
/// key, plain account signature on the risk contract) — every payment
/// then fails closed with ScorerUnavailable, nothing is spent, and
/// unpausing restores the gate.
#[test]
fn real_scorer_paused_fails_closed() {
    let e = Env::default();
    let (f, risk) = setup_real_scorer(&e);
    let rc = FibberRiskClient::new(&e, &risk);

    // Owner pauses the scorer — a plain signed entry, root = owner G-key.
    let inv = admin_invocation(&e, &risk, "pause", std::vec![]);
    e.set_auths(&[plain_signed_entry(&e, &f.owner_key, &f.owner, 1, inv)]);
    rc.try_pause().unwrap().unwrap();
    assert!(rc.is_paused());

    // Agent's payment: refused fail-closed, budget untouched.
    let inv = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 2, inv)]);
    let res = MockTokenClient::new(&e, &f.token).try_transfer(&f.account, &f.recipient, &100);
    assert!(res.is_err(), "paused scorer must fail closed");
    assert_check_auth_error(&e, Error::ScorerUnavailable);
    assert_eq!(FibberAccountClient::new(&e, &f.account).spent_in_window(), 0);

    // Unpause (owner nonce 2, owner-root space) → the same payment passes.
    let inv = admin_invocation(&e, &risk, "unpause", std::vec![]);
    e.set_auths(&[plain_signed_entry(&e, &f.owner_key, &f.owner, 2, inv)]);
    rc.try_unpause().unwrap().unwrap();
    assert!(!rc.is_paused());

    let inv = transfer_invocation(&e, &f.token, &f.account, &f.recipient, 100);
    e.set_auths(&[signed_entry(&e, &f.account, &f.agent_key, 3, inv)]);
    MockTokenClient::new(&e, &f.token)
        .try_transfer(&f.account, &f.recipient, &100)
        .unwrap()
        .unwrap();
    assert_eq!(FibberAccountClient::new(&e, &f.account).spent_in_window(), 100);
}
