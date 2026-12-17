# Fibber

[![CI](https://github.com/RaphaelC4/Fibber/actions/workflows/ci.yml/badge.svg)](https://github.com/RaphaelC4/Fibber/actions/workflows/ci.yml)

**The agent wallet that says no.**

A Stellar smart account (Soroban contract) where a **human sets a spending
policy once** — daily budget, token allowlist, recipient allowlist, risk
threshold — and an **agent proposes payments** over one rail (MPP charge). The
wallet's contract runs the policy gate *and* calls a **separate risk-scoring
contract** that has veto power over **every** payment. Score at or above
threshold → refused. Scorer paused or unreachable → refused. Fail-closed
everywhere: an error is a refusal, never a pass.

> **Stellar testnet only — no real funds anywhere.** Every contract ID, tx hash
> and scenario below is live on testnet and recorded in
> [`scripts/DEPLOYMENT.md`](scripts/DEPLOYMENT.md).

---

## Quick start (one copy-paste)

```sh
git clone https://github.com/RaphaelC4/Fibber fibber && cd fibber/server   # Node 22+
cp .env.testnet .env        # published TESTNET demo credentials — see why below
npm install
npm start                   # http://localhost:8787
```

Open **http://localhost:8787** and click **Run agent payment**. You get either:

- **PAID** — an MPP receipt with the transaction hash and an explorer link, or
- **REFUSED** — the *exact* contract reason, e.g.
  `risk veto: … (contract error #2) — scorer returned 80/100 (S2, S3, S4)`,
  with **no funds moved**.

The same loop from the terminal: `npm run agent`.

`.env.testnet` is committed **on purpose**: the keys inside control only this
testnet deployment (the wallet is a *contract* — those keys cannot sign for it
directly), testnet USDC has no value, and shipping them is what makes the demo
one command instead of a deployment exercise. **Never reuse them elsewhere.**

---

## Who can move money (and who cannot)

| role | key it holds | what it can do |
| ---- | ------------ | -------------- |
| **wallet** `CAI43…565HZJ` | **none — it is a contract** | holds the USDC; every movement requires its `__check_auth` to pass |
| **agent** `GBXQ34…QFRRFO` | *only its own key* | authorize **one** SEP-41 transfer per payment, to an allowlisted recipient, priced by the server, inside the challenge's lifetime. Pays its own fees. **It is never given the wallet's key — the wallet has no key to give.** |
| **owner** `GAYLUI…6JWEU` | owner key | set/update the policy, swap the scorer, pause — also inside `__check_auth` via a CAP-71 delegate entry (admin txs in [`scripts/DEPLOYMENT.md`](scripts/DEPLOYMENT.md)) |
| **scorer** `CAQDU6…ZSVQW` | contract | returns `{score, reasons}` for a payment. It can only *refuse* — it never touches funds, and its verdict is one input to the wallet's decision |
| **merchant** `GD7AFN…5SDKYM` | normal account | the only allowlisted recipient; receives payments |

**The agent cannot move funds directly.** There is no path from "agent signs
something" to "money moved" that skips the wallet contract's `__check_auth`.
The agent's signature is a *request*; the contract decides.

### What gets signed, precisely

1. The agent builds a **CAP-71 authorization entry** covering exactly
   `(wallet, token, recipient, amount, nonce, signatureExpirationLedger)`,
   mixed with the network passphrase and signed by the agent's key. It is a
   scoped, single-use delegation — not a transaction for the wallet, because
   the agent has no key for the wallet.
2. The agent signs the fee-paying transaction **from its own funded account**
   (the server rejects sponsored all-zero sources).
3. Before anything is broadcast, an **enforce-mode simulation** executes
   `__check_auth` for real — the policy gate and the scorer run at that moment.
   The agent does this early (it refuses before signing); the server does it
   again on the received credential (the *same* gate, in the contract, not in
   client code). Both sides refuse on veto; only a payment that passes both is
   submitted.

---

## Where the gate runs (contract, not client)

`__check_auth` on the wallet contract, **in this exact order** — each row a
stable error code that a test pins as a *refusal* (30 contract tests):

| step | check | applies to | error |
| ---- | ----- | ---------- | ----- |
| 1 | at least one delegated signer is registered, and it is the owner or the agent | both roles | `InsufficientDelegates` (#4) / `UnknownDelegate` (#5) |
| 2 | the host verifies the role key's ed25519 signature, weight, nonce and expiry over the payload | both roles | *(host refusal — the contract never sees a private key)* |
| 3 | wallet not paused — payments only, administration survives | both roles | `Paused` (#10) |
| 4a | agent scope: contract payment calls only, plain `transfer` only | agent only | `AgentScopeExceeded` (#6) |
| 4b | amount parses and is non-negative | both roles | `MalformedPayment` (#3) |
| 4c | token and recipient allowlisted | agent only | `TokenNotAllowlisted` (#8) / `RecipientNotAllowlisted` (#9) |
| 5 | spend this window + this payment ≤ daily budget | agent only | `DailyBudgetExceeded` (#7) |
| 6 | scorer reachable and not paused, **then** verdict `< risk_threshold` | every payment, both roles | `ScorerUnavailable` (#1) / `RiskVetoed` (#2) |
| 7 | record the spend — last, so a refused payment never consumes budget | agent only | — |

The scorer is deliberately **last**: cheap local checks refuse first, so an
over-budget payment reports #7 even when the scorer would also have vetoed
(proven live), and a refused payment writes nothing anywhere — the whole
transaction rolls back, including the scorer's history (no phantom velocity).

One code is not in `__check_auth` at all: `InvalidPolicy` (#11) fires at
**configuration time** — the constructor and `set_policy` refuse a policy with
a zero window or negative budget, so a policy that could never enforce is
never stored.

Two facts worth pointing at:

- **Scenario 6** below: a fully valid, agent-signed credential posted straight
  to `/api/paid`, bypassing every client-side check — the **server's**
  enforce-mode simulation still refuses, with the contract's exact reason.
- **Scenario 8** below: a payment broadcast with preflight skipped, **included
  on-ledger and FAILED** — `__check_auth` ran in consensus, not in our code.
  The tx hash carries the diagnostics: scorer `80 (S2, S3, S4)` → wallet
  `error {contract: 2}`.

---

## The risk scorer — rule-based, **not ML** (not "AI")

One contract, four deterministic signals computed from on-chain state only.
No model, no oracle, no off-chain service, no randomness — same inputs, same
output, every time. The demo never calls this "AI".

| signal | condition | weight |
| ------ | --------- | ------ |
| **S1** | recipient never seen by the scorer | +40 |
| **S2** | amount > 50% of remaining daily budget | +30 |
| **S3** | this would be the 3rd+ payment in the window | +30 |
| **S4** | amount ≥ 90% of remaining daily budget | +20 |

`score = Σ(fired signals)`, capped at 100. **`score ≥ risk_threshold` (70)
vetoes.** The UI shows the verdict *before* you pay — the preview calls the
scorer's `preview()`, the exact computation the gate runs.

**Trust model:** the wallet stores the scorer address (owner-set via
`set_scorer`); the wallet calls it *inside* `__check_auth`; the scorer's return
is an input to the wallet's own decision. The scorer cannot move funds, cannot
approve anything by itself, and if it errors, pauses, or is unreachable the
wallet refuses (fail-closed) — the scorer's power is veto-only, by
construction. Its history writes commit only when the payment transaction
succeeds, so a refused payment leaves no phantom velocity behind.

---

## Demo scenarios — all live on testnet

Every refusal below was produced by the **deployed contracts**, with the exact
reason recovered from the enforce-mode simulation's diagnostic events (the host
masks `__check_auth` failures as a generic `Error(Auth, InvalidAction)`; the
server's mapper extracts the wallet's real error code and the scorer's verdict).

| # | scenario | outcome | exact reason / evidence |
| - | -------- | ------- | ----------------------- |
| 1 | allowed payment (0.01 USDC) | **PAID** + receipt | tx [`374232c1…`](https://stellar.expert/explorer/testnet/tx/374232c18755aea6d4a829f8ad2c84ac14aae9d9a83ecd879f2ea90a5d50a1dc), also [`d02d6465…`](https://stellar.expert/explorer/testnet/tx/d02d646519f145d9d01f7ebb39d5c5fb0ffd9802917a9c24d01d1edf27d37420), [`44af50ea…`](https://stellar.expert/explorer/testnet/tx/44af50eac71d2557c1e055b17456aa583d39416400f4bd7e5a2a74463a7de702) (from the UI button), plus the four demo-arc settlements 6–9 (hashes in [`scripts/DEPLOYMENT.md`](scripts/DEPLOYMENT.md)) — balances verified on-chain |
| 2 | scorer veto (score ≥ 70) | REFUSED, no funds moved | `risk veto: … (contract error #2) — scorer returned 80/100 (S2, S3, S4)` |
| 3 | over daily budget | REFUSED, no funds moved | `daily budget exceeded: … (contract error #7)` (budget tightened to 150 000 vs spent 200 000, then restored) |
| 4 | scorer paused | REFUSED, no funds moved | `risk scorer unavailable: … (contract error #1)` — preview showed *NO VERDICT: the scorer is paused, so the wallet fails closed* |
| 5 | wallet paused by owner | REFUSED, no funds moved | `wallet paused: the owner has suspended agent payments (contract error #10)` |
| 6 | signed credential posted straight to `/api/paid` (all client-side checks bypassed) | **server** answers 402 `problem+json` | `Payment verification failed: risk veto: … (contract error #2) — scorer returned 80/100 (S2, S3, S4)` |
| 7 | malformed `Authorization` | 402 `payment-required` | standard challenge prompt — no credential presented |
| 8 | **deliberately-failing broadcast tx** (preflight skipped so it has a hash) | tx **FAILED** on-ledger | [`ef37cff2…`](https://stellar.expert/explorer/testnet/tx/ef37cff212465ed4d36d20149259f32dccacfc474718eda74c10f447236535b5) — committed diagnostics: scorer `score 80 (S2, S3, S4)` → wallet `error {contract: 2}`; only the fee burned |

**Reproduce them** (the live policy is `scripts/policy-demo.json`):

```sh
cd server
npm run agent                                        # fresh window: click 1-4 PAID, click 5 veto #2 (state note in DEPLOYMENT.md)
npm run admin -- set-policy ../scripts/policy-tight.json   # next run: over-budget #7
npm run admin -- set-policy ../scripts/policy-demo.json    # reset
stellar contract invoke --id <scorer-C> --network testnet \
  --source-account owner -- pause                    # next run: scorer unavailable #1
stellar contract invoke --id <scorer-C> --network testnet \
  --source-account owner -- unpause
npm run admin -- pause                               # next run: wallet paused #10
npm run admin -- unpause
```

The full recipe — identities, funding (Circle testnet faucet), every tx hash —
is in [`scripts/DEPLOYMENT.md`](scripts/DEPLOYMENT.md).

---

## Accepted ≠ paid

Two different moments, shown separately everywhere:

1. **Gate approved** — the enforce-mode simulation ran `__check_auth` and it
   returned `void`. Nothing is on-chain yet.
2. **Settled** — the transaction was included and succeeded; the MPP
   `Payment-Receipt` carries the tx reference and timestamp; the SEP-41
   `transfer` event is verified event-by-event by the server before it will
   call anything paid.

If settlement fails after approval (e.g. balance), the whole transaction rolls
back atomically — including the scorer's history writes. There is no state in
which a refused payment recorded spend, and no state in which "accepted" is
mistakable for "paid".

---

## What's real, what's not (honest status)

**Real, on testnet:**

- both contracts deployed and called live (`CAI43…`, `CAQDU6…`) — gate,
  budget window, allowlists, pause, scorer verdicts all execute on-chain
- **deployed == repo**, one command: `node scripts/verify-wasm.mjs` rebuilds
  both contracts, SHA-256s them, and compares local build → record → on-chain
  wasm hash. Exits 0 only when all three agree (recorded in
  [`scripts/DEPLOYMENT.md`](scripts/DEPLOYMENT.md)); CI runs the same script
  on every push
- the MPP charge rail end-to-end: challenge → credential → enforce simulation →
  broadcast → receipt, with real testnet USDC moving in scenarios 1's txs
- **56 server tests** (refusal-first: every gate has a test that proves
  *refusal*, not just acceptance) + **30 contract tests** — all green
- the diagnostics mapper (tests use a real captured veto payload)

**Not present, on purpose (scope):**

- **No ML, no "AI" scoring** — four weighted rules, labeled as such everywhere
- **No LLM in the loop** — the demo's agent client is deterministic code that
  performs exactly the propose → gate → execute → record loop an LLM
  tool-agent would drive; the security boundary doesn't care what proposes a
  payment, which is the point: *the contract never trusts the proposer*
- **No mainnet, no other chains/tokens, no dashboard** beyond the one page
- **No custodial key handling** — the agent key lives in the server's env for
  the demo; the wallet's key does not exist

---

## Tests

```sh
cd server && npm test && npm run typecheck   # 56/56, tsc clean
cd contracts && cargo test                  # 30/30
node scripts/verify-wasm.mjs                # deployed wasm == fresh build == repo
```

The third command needs the [Stellar CLI](https://developers.stellar.org/docs/tools/stellar-cli/install-cli)
(`cargo` builds the contracts, then the script compares the local SHA-256
against `scripts/DEPLOYMENT.md` and against the wasm hash the testnet RPC
reports for the deployed contracts). `--offline` skips the RPC check.

Every gate in the table above has a test that asserts the **refusal** — and
for every contract error code, with that exact code in the diagnostics. The
one exception is `InvalidPolicy` (#11): it fires at configuration time via a
trap, so its test pins the refusal *and* the unchanged stored policy instead
of a diagnostic code. Acceptance alone proves nothing.

---

## Layout

```
fibber/
├── SPEC.md                  # design of record (incl. amendments)
├── SUBMISSION.md            # paste-ready DoraHacks submission text
├── RESEARCH.md              # rail/agent research notes
├── scripts/
│   ├── DEPLOYMENT.md        # identities, contract IDs, ALL tx hashes, recipes
│   ├── policy.json          # deployed policy (budget 300000)
│   ├── policy-demo.json     # live demo policy (budget 500000)
│   └── policy-tight.json    # over-budget demo (budget 150000)
├── contracts/
│   ├── fibber-account/      # the smart wallet + gate (errors 1–11)
│   └── fibber-risk/         # the scorer (S1–S4, pause, weights)
└── server/
    ├── .env.testnet         # published TESTNET credentials (cp to .env)
    ├── static/index.html    # the one-page UI (system fonts, zero CDN)
    └── src/
        ├── agent.ts         # agent client: propose → gate → execute → record
        ├── settle.ts        # server-side credential check + enforce sim
        ├── chain.ts         # RPC + refusal mapping from diagnostic events
        ├── admin-cli.ts     # owner administration (set-policy/pause/…)
        └── http.ts          # /api/paid (MPP charge), /api/state, /api/charge
```

## Credits

- Rail: [MPP charge](https://mpp.dev/) via [`mppx`](https://www.npmjs.com/package/mppx);
  the token descriptor and unit helpers are derived from the MIT-licensed
  `@stellar/mpp/charge` / `stellar-mpp-sdk` (attribution in
  `server/src/descriptor.ts`).
- Built for **Stellar Hacks: Full Orbit** (DoraHacks, Dec 14–29 2026).
