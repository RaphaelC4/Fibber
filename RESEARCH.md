# Fibber — research notes (Dec 11–13, pre-repo)

Decisions made from these notes are folded into SPEC.md. Links kept for the Dec 14
session; re-check the hackathon Resources tab that morning for day-of changes.

## Hackathon facts (verified on dorahacks.io)

- Event: **Stellar Hacks: Full Orbit** — `dorahacks.io/hackathon/stellar-hacks-full-orbit`
- Timeline (UTC): pre-reg **2026/12/10 16:00** (OPEN NOW, needs user's DoraHacks
  login) · submissions **2026/12/14 16:00** · deadline **2026/12/29 20:00**
- Prize: $10,000 in XLM, top 10 (3k/2k/1.25k/1k/750/5×400). Payout: photo ID + selfie
  (Didit) within 14 days of notice.
- Judging: Working 30 / Innovation 25 / Market 25 / Quality 20. Ties → Working.
  "Only work done during the hackathon is scored." Unconfirmable = not done.
- Requirements: public repo + clear README (what/who/how-to-run, honest about
  mocks), something running on Stellar with contract IDs or tx hashes, clear run
  instructions (README or AGENTS.md). Video optional.
- Tags: Soroban, Rust, Payments, Stablecoins, AI Agents, DeFi, ZK.
- Support: t.me/+xbR70co9lYU1YmQx · discord.gg/stellardev (never DM keys).

## Ideas tab (positioning)

- Our prompt is literally listed: 🟡 "Agent wallet with real limits. A smart account
  that lets an agent pay over x402 or MPP, but only within a daily budget and only to
  merchants you approve." → we build this + risk-verdict gate as the twist.
- Oversaturated list: "x402 paywalls, agent registries and marketplaces, ZK KYC
  gates, proof-of-reserves demos" ⇒ do NOT make x402 or a registry the product.
- "A sharp, working 'mild' project beats an unfinished moonshot."

## Resources tab (versions + key docs)

- Protocol 30 "Bell" on mainnet+testnet. **Stellar CLI 30.0.1, soroban-sdk 30.0.0,
  JS SDK 17.4.0, Node ≥22.12** (MPP SDK wants ≥22.23.4).
- Protocol 27 "Zipper" = delegated auth for smart accounts (CAP-71):
  blog/foundation-news/stellar-zipper-protocol-27-upgrade-guide ·
  example: developers.stellar.org/docs/build/smart-contracts/example-contracts/delegate-auth
- Smart wallets guide: docs/build/guides/contract-accounts/smart-wallets
- MPP: docs/build/agentic-payments/mpp (+ charge-guide) · x402: docs/build/agentic-payments/x402
- CLI for agents: docs/tools/cli/agent-cli · fuzzing: docs/build/guides/testing/fuzzing
- ⚠️ "Smart-account client kits have not completed a public audit — keep demos on
  testnet or at small value." (Testnet it is.)
- Faucets: friendbot (testnet XLM) · faucet.circle.com (testnet USDC).

## Auth architecture (the core research)

### Official examples — build on these, don't invent

- **Complex Account** (example-contracts/complex-account): ed25519 signers,
  `__check_auth` = authenticate then walk `auth_context` applying policy;
  spend-left map sums multiple transfer contexts in one auth entry; admin fns use
  `env.current_contract_address().require_auth()`; test via
  `env.try_invoke_contract_check_auth`. Errors: `NotEnoughSigners` etc.
- **Delegate Auth / ModularAccount** (example-contracts/delegate-auth): CAP-71 —
  `get_delegated_signers()` (unsanitized input, must validate) → `delegate_auth(&addr)`
  forwards context; both fns only legal inside `__check_auth`. Tests: `env.set_auths`
  with `SorobanAddressCredentialsWithDelegates` + wrapper contract;
  `try_invoke_contract_check_auth` does NOT support delegated auth. Caller sees generic
  `Auth(InvalidAction)`; assert own code via `env.host().get_diagnostic_events()`
  matching `Error(Contract, #n)`.
- Test pattern for auth entries: `soroban-examples/modular_account/src/test.rs`
  (build `SorobanAuthorizationEntry` by hand, sorted delegates, `ScVal::Void` sig).

### Host source answers (github.com/stellar/rs-soroban-env, main)

- `soroban-env-host/src/auth.rs` L1035–1036: authentication frame is active during
  `__check_auth` "**and any calls that it makes**" ⇒ cross-contract scorer call is
  in-design. L127–128: `__check_auth` may re-enter auth via `require_auth` on other
  addresses.
- `host/frame.rs` L1353 `ensure_check_auth_frame`: only `delegate_account_auth` and
  `get_delegated_signers` are restricted to inside `__check_auth`. No blanket ban on
  ordinary contract calls found anywhere in host source.
- auth happens **once per auth tree** (no double-counting); failed `__check_auth`
  ⇒ whole tx fails ⇒ state writes roll back (scorer history stays consistent).
- `__check_auth` may mutate its own storage (host guarantees single call site) —
  official docs confirm; safe for budget counters.
- **Spike 0 still required:** prove it under test before building on it (F1 fallback).

## Rails

## Rails

### MPP (chosen) — Spike 1 result Dec 15: stock SDK canNOT pay from a contract account

- **Spike 1 verdict: F2 TRIGGERED.** stellar-mpp-sdk (main, Dec 15):
  - Client `charge()` requires `keypair`/`secretKey`; `from` hardcoded to
    `clientKP.publicKey()` (client `Charge.ts` L157–160, `expectedTransfer`,
    both transfer-op constructions). No payer-address parameter.
  - Server pull path: `expectedFrom = publicKeyFromDID(credential.source)`
    → `Keypair.fromPublicKey` (server `Charge.ts` L1362–1385) rejects
    non-G... addresses ⇒ `from = C...` contract is impossible.
  - Server `validateAuthEntries` (L862, called L574 sponsored path) →
    `verifyAuthEntrySignature` (verify-auth.ts): *"contract (custom
    `__check_auth`) authorizers cannot be verified off-chain and are
    rejected"*; also rejects `AddressWithDelegates` (getAddressCredentials.ts
    deliberately stricter than stellar-sdk helper).
  - Unsponsored pull path (L656–669): `simulateTransfer(tx)` +
    `validateSimulationEvents` — event validation expects `from` match too.
- **Consequence:** thin client AND thin server verification, both speaking
  MPP charge protocol (draft-stellar-charge-00). Server verify = enforce-mode
  simulation (= our gate runs) + args match + freshness + dedup. Rail decision
  unchanged (no facilitator, one SAC transfer per payment).
- **Server milestone task (Dec 20–21):** inspect `mppx` package (imported as
  `mppx` / `mppx/client`, Method.toClient + `verify({credential})` hook at
  server `Charge.ts` L169) for reusability; else implement headers per spec.
- Charge intent: one SAC `transfer` per request. Pull mode semantics
  (client prepares+signs, server verifies + broadcasts) kept.
- Spec: draft-stellar-charge-00 (github.com/tempoxyz/mpp-specs). SDK:
  github.com/stellar/stellar-mpp-sdk (source read for spikes). Demo: mpp.stellar.buzz.
- Session/channel mode exists (one-way-channel, off-chain commitments) — OUT OF SCOPE
  (per-payment on-chain gate is the story; channels bypass it).

### x402 (documented, not built)

- HTTP 402 + PAYMENT-REQUIRED/PAYMENT-SIGNATURE headers; facilitator verifies+settles
  (Coinbase testnet / OpenZeppelin relayer plugin at channels.openzeppelin.com — both
  need API keys; community: Vellar, Rail402 — testnet, unaudited).
- Reference: github.com/stellar/x402-stellar (facilitator + simple-paywall;
  `ExactStellarScheme(walletSigner)` client; auth-entry signing required by wallets).
- Why not: external facilitator = API keys + third-party uptime during judging;
  listed as oversaturated. The paywall client code was still useful — single-flight
  payment + fresh-challenge revalidation habits borrowed into SPEC §6.

## Dec 14 day-of check (13:32 UTC, pre-window)

- Timeline unchanged: submission opens 16:00 UTC today, deadline Dec 29 20:00 UTC.
- **661 hackers registered** (top 10 = top ~1.5%; most registrants never submit).
- Versions confirmed on Resources tab: CLI 30.0.1 ✓, soroban-sdk 30.0.0 ✓, JS SDK
  17.4.0, Node ≥22.12 — our installs match exactly.
- New/updated items worth knowing (none break the spec):
  - **Protocol 30 adds millisecond timestamps** — check `env.ledger().timestamp()`
    units when writing window/velocity logic (S1–S3); if millis, convert for
    `window_secs`.
  - **Smart Account Kit** (github.com/stellar/smart-account-kit): TS client for OZ
    smart accounts with *spending-limit policies* — unaudited, keep-testnet note
    stands. Differentiation Q&A: "why not the kit?" → it has limits but no risk
    veto; we need `__check_auth` control; kit unaudited.
  - **RPC queryEvents (beta)** — candidate for the UI receipts feed instead of
    polling.
  - **Stellar CLI for Agents** + Raven MCP + Stellar Skills — dev aids, optional.
  - Fuzzing/property-testing guide linked — optional Quality extra if time after
    Dec 24, never before core.
- Rules tab: unchanged from capture (GitHub link required, in-window work only).

## Toolchain / environment notes

- **PROVEN Dec 11 (zero further downloads needed):**
  - `cargo build` (host) works — GNU toolchain has bundled `rust-lld` + self-contained
    CRT. No Visual Studio / MinGW / link.exe required. Do NOT install a linker.
  - `stellar contract build` → wasm works (SDK 30 **rejects plain `cargo build`** for
    contracts: "soroban-sdk requires stellar-cli v30.0.0+"). CLI 30.0.1 on PATH at
    `$env:LOCALAPPDATA\stellar-cli\bin` (user PATH updated; new shells pick it up).
  - `cargo test` works — ran official modular_account tests: 3/3 green incl.
    `test_empty_delegates_is_rejected` / `test_unknown_delegate_is_rejected`.
  - Proof artifacts: `%TEMP%\opencode\wasmtest` (copy of modular_account).
- **Gotcha that cost ~864 MB (do not repeat):** a `rust-toolchain.toml` with
  `channel = "stable"` makes rustup resolve to the HOST triple (x86_64-pc-windows-msvc)
  and install a whole second toolchain, which then fails with `linker 'link.exe' not
  found`. **Do not put `rust-toolchain.toml` in fibber/** (or pin
  `channel = "stable-x86_64-pc-windows-gnu"`). Default toolchain = gnu, it works.
- Installed today: Rust 1.99.1 (gnu default) + msvc toolchain (864 MB, unused — can be
  reclaimed via `rustup toolchain uninstall stable-x86_64-pc-windows-msvc`), Node
  v24.15.0, Stellar CLI 30.0.1 (required versions: SDK 30.0.0 ✓, CLI 30.0.1 ✓).
- Workspace: `hackathon-2026/fibber/` (sibling of pesaroute, dead-mans-switch).
  NO git init until Dec 14. Root README says: no remote/push until told; start each
  hackathon in a new session.
- Windows + Stellar CLI gotchas: add to docs when hit (cf. dead-mans-switch
  docs/TOOLCHAIN.md pattern).
- Reusable habits from prior build (same author): fail-closed; accepted ≠ paid;
  callbacks correlate to request; honest mock labels; receipts; tests green before
  every commit; propose → gate → execute → record.
