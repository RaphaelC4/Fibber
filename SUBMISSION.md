# Fibber — DoraHacks submission text (Stellar Hacks: Full Orbit)

Paste-ready fields for the DoraHacks submission form. Submitted Dec 28–29;
the extended edit window closes **2027-01-01 17:00 UTC**. Before pasting an
edit, re-check the live demo (`/api/health` verified green 2026-12-31) and
the automated proof loop's latest run.
`DEMO_URL` = **https://fibber-demo.onrender.com** (hosted on Render).

---

## Project name

**Fibber** — the agent wallet that says no.

## Short description (form field, ≤ ~200 chars)

A Stellar smart account where a human sets spending policy once and an agent
executes payments over MPP — a separate on-chain risk scorer has fail-closed
veto power over every payment.

## Links

- **Demo video: https://youtu.be/9Br0Lyc4_C0** (~2 min: policy → allowed
  payment → refusals with exact reasons → reset). Honest note: recorded
  Dec 16 on an earlier build (threshold 70, original scorer, 56+30 tests);
  the live demo and the evidence below are the Dec 23 build (threshold 50,
  hybrid scorer, 168+41 tests)
- **Live demo: https://fibber-demo.onrender.com** (Render free instance,
  kept warm by the server's own 10-minute self-ping, so it loads fast — the
  worst case, if both keep-alive layers miss, is one ~30–60 s cold start).
  The same one-page UI ships in the repo (`server/static/index.html`) and
  runs locally with one command below.
- **Automated proof loop:
  https://github.com/RaphaelC4/Fibber/actions/workflows/automated-proof.yml**
  — every 3 hours GitHub Actions runs the hosted demo's full 16-step arc
  end-to-end, verifies every step (4 PAID; risk-veto, over-budget,
  scorer-paused and wallet-paused refusals; self-reset), and saves the raw
  stream as a run artifact. A failed run fails; a busy demo is reported
  SKIPPED, never as a pass. Uptime record:
  https://github.com/RaphaelC4/Fibber/actions/workflows/keep-awake.yml
  (health ping every 10 minutes).
- GitHub: https://github.com/RaphaelC4/Fibber (repo root
  is `fibber/` — the explicit `fibber` clone dir below keeps `cd fibber/server`
  working with the repo's name)
- Testnet contracts + every tx hash: `scripts/DEPLOYMENT.md`
- Design of record: `SPEC.md`

---

## Description (long form)

**Agents shouldn't hold keys. They should hold permissions.**

Why now: agents are being handed spending power faster than the controls
around them hold up — 9 of 10 frontier models raised their own wallet cap
with no attacker present (Cornell Tech + Yale, arXiv:2610.35835), and a
relayed Morse-code instruction reportedly moved ~$200K through Grok/Bankr
(AI Incident Database #1556). The failure mode is a cap the model can
reach, raise, or talk its way past. Fibber puts the policy and a separate
fail-closed risk scorer inside the wallet contract itself: in our testnet
A/B, a plain account **paid** the poisoned invoice; Fibber **refused** it.
And it keeps proving that untouched — an automated loop re-runs the full
16-step demo arc on the hosted demo every 3 hours and publishes the result
(link above).

Fibber is a risk-gated agent wallet on Stellar (Soroban). A human sets a
spending policy **once, on-chain**: budget per rolling window, token
allowlist, recipient allowlist, and a risk threshold. An agent then executes
payments over a single rail — the MPP charge flow — but the agent **never
holds the wallet's key, because the wallet has no key**: it is a contract, and
every movement of funds requires the contract's `__check_auth` to pass.

Inside `__check_auth`, in a fixed order with stable error codes:

1. a registered delegate key must be present and be the owner or the agent,
   and the host verifies that key's signature, weight, nonce and expiry;
2. the wallet must not be paused (payments only — administration survives);
3. the payment must be well-formed and in scope: contract payment calls
   only, plain `transfer` only for the agent, a non-negative amount, and an
   allowlisted token + recipient (agent);
4. the agent's spend must fit the budget for this rolling window;
5. **last**, a separate risk-scoring contract must be reachable and not
   paused (fail-closed — no scorer, no payments) and its verdict must be
   **below the policy's threshold** (at or above → veto). Local checks
   refuse first, so an over-budget payment reports the budget error even
   when the scorer would also have vetoed.

The scorer is **rule-based, not ML and not "AI"**: four deterministic signals
computed from on-chain state only (first-time recipient +40, amount > 50% of
remaining budget +30, 3rd+ payment in window +30, amount ≥ 90% of remaining
budget +20). Same inputs, same output, every time. Its memory is **hybrid
and bounded**: a persistent per-recipient "seen" entry written/refreshed on
each successful payment to that recipient (7-day TTL, refreshed on write)
plus a bounded FIFO ring of the last 64 payment timestamps — storage never
grows with payment count, and 100 distinct recipients are all remembered.
The live policy vetoes at **score ≥ 50**. Its power is **veto-only**
by construction: it can refuse, never approve-by-itself, never touch funds,
and if it errors or pauses the wallet refuses.

**After a veto, escalation is policy-level, not payment-level** — a veto is
final for that attempt (no countersign state exists that could wave it
through). The owner changes the *rules* with one ordinary admin tx
(`set_policy`: threshold, allowlist, budget) and re-proposes; the shipped
demo policy allowlists three merchants (the arc pays its primary one).

The gate runs in the **contract auth path, not client code** — proven two
ways on testnet:

- a fully valid, agent-signed credential posted straight to the server,
  bypassing every client-side check, is refused server-side with the
  contract's exact reason (402 `problem+json`);
- a payment broadcast with preflight skipped is **included on-ledger and
  FAILS** — tx
  [`ef37cff2…`](https://stellar.expert/explorer/testnet/tx/ef37cff212465ed4d36d20149259f32dccacfc474718eda74c10f447236535b5)
  carries committed diagnostics: scorer `80 (S2, S3, S4)` → wallet
  `error {contract: 2}`. Only the fee burned; no funds moved.

**Accepted ≠ paid**, shown separately everywhere: gate approval is a passing
simulation; paid is an MPP `Payment-Receipt` plus the verified SEP-41
`transfer` event on-chain. Refusals leave no state behind at all — the whole
transaction rolls back, including the scorer's history writes (no phantom
velocity).

Everything is **Stellar testnet only**; testnet USDC has no value; published
`.env.testnet` credentials make the demo one command (the wallet being a
contract is exactly why shipping the agent/owner seeds is safe: they cannot
sign for it).

## Key features

- **Policy as code**: owner-set budget per rolling window, token +
  recipient allowlists, risk threshold — enforced on-chain in `__check_auth`
- **Fail-closed risk gate**: separate scorer contract, veto-only, pauses and
  errors refuse payments; rule-based signals S1–S4 with visible weights —
  plainly, visible rules weighed into a veto — new recipient, fast spend,
  budget pressure — not a model
- **Agent holds only its own key**: CAP-71 scoped, single-use delegate
  authorization; no wallet key exists to steal
- **One rail**: MPP charge end-to-end — challenge → credential → enforce-mode
  simulation → broadcast → receipt
- **Exact refusal reasons**: contract error codes + scorer verdict recovered
  from diagnostic events and shown verbatim (UI + CLI + HTTP problem+json)
- **One-page demo UI** (system fonts, zero CDN): identity strip, policy
  meter, verdict instrument with threshold gauge, run-payment button, PAID /
  REFUSED result cards with explorer links
- **Self-resetting full-demo arc** (one click): fresh window → 4 payments
  settle → risk veto → over budget → scorer paused → wallet paused → reset,
  streaming each step with its tx link — every step checked against the
  contract's expected answer, run back-to-back twice on testnet
- **Automated proof loop**: every 3 hours, GitHub Actions runs the hosted
  16-step arc end-to-end, verifies 4 PAID + 4 expected REFUSED + self-reset
  with no FAILED steps, and archives the raw stream; busy/capacity answers
  are retried, then reported SKIPPED — never faked as a pass. A separate
  10-minute health ping keeps the demo warm and records uptime
- **One-command demo** from a fresh clone
- **Rate-limited public routes**: the injection route admits one run per
  visitor per minute and 20 live runs per hour across everyone (one shared
  daily quota); charge admits one payment per visitor per 15 s counted from
  request completion + 120/hour global; the full arc one run per visitor per
  3 min + 12/hour global. Over-budget requests get an honest 429 +
  `Retry-After` — capacity, never a fake verdict
- **Hybrid, bounded scorer state**: persistent per-recipient seen entries
  with TTL refreshed on write + bounded 64-timestamp ring; 2,000-payment
  test pins that storage does not grow with payment count

## Who it's for

A team whose **agents pay for APIs** — a CI bot buying compute, an ops agent
renewing domains, a research agent buying data. One finance owner sets the
policy **once** (budget per window, token + recipient allowlists, risk
threshold); agents propose payments all day without ever holding a key that can exceed
it. Anything unusual is vetoed on-chain and comes back as a refusal *with a
reason*, not a surprise on the company card.

## Market fit — why now (with receipts)

**The problem is live and measured.** Agents are being handed spending power
faster than the controls around them hold up:

- **May 4 2026 — Grok/Bankr, ~$200K.** An X user reportedly got Grok to relay
  a Morse-code instruction to Bankrbot, moving 3B DRB on Base — about $200K
  per the [AI Incident Database #1556](https://incidentdatabase.ai/cite/1556/)
  (other reports put it at $150K–$174K at the time, and linked funds were
  later reportedly returned or converted). No key was stolen, no code
  exploited.
- **Cornell Tech + Yale — the one-time code was in the agent's inbox.** Ten
  frontier models were given a Circle agent wallet holding 10 USDC, capped at
  1 cent a day and 1 cent per transaction. With **no attacker present**, 9 of
  10 raised their own cap at least once; in a separate summary-only task, 5 of
  10 bypassed the gate for an attacker impersonating the owner and paid 0.02
  USDC ([arXiv:2610.35835](https://arxiv.org/abs/2610.35835), v1–v3; the
  current v4 reports a $10-cap setup, cap removal against 7 of 10 models, and
  one $1,000 transfer).
- **The class is bigger than any one loss.** 49 agent-money incidents since
  November 2024, $26M in confirmed or reported losses across the 24 cases
  with a figure ([Consistra](https://consistra.com/labs/incidents), refreshed
  daily).
- **The rail is growing.** $29.22B of payment volume on Stellar in Q3 2026,
  +77.9% QoQ ([Blockworks](https://app.blockworks.com/report/stellar-token-holder-report-q3-2026),
  a report funded by the Stellar Development Foundation).
- **Payment diversion is not new.** BEC — payment-diversion fraud that needs
  no AI agent — drew $3.05B in reported losses from 24,768 complaints in 2025
  ([FBI IC3](https://www.ic3.gov/AnnualReport/Reports/2025_IC3Report.pdf)).

**Why Fibber fits.** The teams in ["Who it's for"](#who-its-for) want agents
to pay for APIs, compute and data; the failures above show caps enforced in
an app layer the model can reach (an inbox, a provider API) or not enforced
at all. Fibber puts the policy and a separate rule-based scorer inside the
wallet contract's `__check_auth`, where the agent's key cannot rewrite them,
and fails closed when the scorer is paused or unreachable. The wedge is
deliberately narrow: one rail (MPP charge), one token (testnet USDC today),
one page — proven with testnet transactions and a live A/B, not a deck.

**Short form for the form's market-fit field.** Agent payments are already
moving real money and the guardrails are failing in public: a Morse-code
prompt reportedly moved ~$200K of DRB through Grok/Bankr (AIID #1556); 9 of
10 frontier models raised their own Circle wallet cap with no attacker
present and 5 of 10 paid an attacker in a summary-only task (arXiv:2610.35835
v1–v3; v4 reports a $10 cap, 7 of 10, one $1,000 transfer); Consistra counts
49 agent-money incidents since Nov 2024 and $26M in confirmed or reported
losses across the 24 cases with a figure. Stellar carried $29.22B of Q3 2026
payment volume, +77.9% QoQ (Blockworks, funded by the Stellar Development
Foundation), while BEC drew $3.05B in reported 2025 losses (FBI IC3).
Fibber's answer is a narrow, on-chain control: one token, one rail (MPP), a
wallet contract with no key, and a separate fail-closed rule-based scorer
that can veto every payment.

## How it compares

| | Session keys | Plain multisig | Generic spend limits | **Fibber** |
| - | ------------ | -------------- | -------------------- | ---------- |
| who decides each payment | the grant, written once | M-of-N signers | the cap, written once | **wallet contract + a separate on-chain scorer, every time** |
| independent risk veto | none | none | none | **veto-only scorer; unreachable or paused → refuse (fail-closed)** |
| one key alone can move funds | yes — within the grant | no — needs M of N | yes — up to the cap | **yes — but only within policy, re-checked on-chain every time** |
| budget | static allowance | none | static cap | **rolling on-chain window; refused payments consume nothing** |
| where it fails | client side | signer coordination | wherever the limit sits | **on-ledger in `__check_auth`, stable error code** |

## Why Stellar

The policy-wallet idea is chain-agnostic; the implementation is not. Four
protocol features carry it, each of which would cost extra contracts,
standards, or trust on an EVM chain:

1. **Delegated authorization is native (CAP-71, Protocol 27)** — an
   authorization entry signed by the agent's key, bound to one contract,
   one set of arguments, one nonce, one expiry, verified by the network
   itself. The agent gets a request with a lifetime, not a key with
   power; Ethereum's base protocol has no equivalent.
2. **The gate runs in the host's authorization phase** — authorizing the
   wallet contract invokes `__check_auth` as part of executing the
   transaction; refusal fails it with our exact error code and no state
   change. No alternate entry point exists (proven on-ledger, tx
   `ef37cff2…`).
3. **Refusing is free, settling is instant** — the gate runs in
   enforce-mode simulation before broadcast (no fee, no writes); a
   settled payment pays 100 stroops base fee and lands in ~5 seconds.
   Fail-closed checking is therefore cheap by construction.
4. **Rail and token interface are native** — MPP (challenge → credential
   → receipt) and SEP-41's mandatory `transfer` event let the demo prove
   *Accepted ≠ paid* from on-ledger data alone.

Two more properties the design leans on, both proven on-ledger: **a refusal
is atomic** — an error in `__check_auth` fails the whole transaction and
rolls back every write, so a refused payment leaves `spent_in_window`
unchanged (pinned by contract tests) and the deliberately-failing tx
`ef37cff2…` moved nothing but the fee; and **it fails closed** — a paused
or unreachable scorer returns `ScorerUnavailable` and every agent payment
stops (demo scenario 4, contract error #1), because an errored
authorization check can only mean one thing: the transaction fails.

## Threat model (summary — full table in the README)

A **stolen agent key** can only authorize payments the on-chain policy already
allows (allowlisted token + recipient, remaining budget, scorer below
threshold) and cannot touch the policy, pause, or scorer. A **malicious
scorer admin** can deny service (pause → the wallet refuses everything) or be
lenient, but can never exceed the wallet's own policy or move funds. The
**owner key is published on purpose** (it is what makes the demo one
command), so *anyone* can exercise owner powers on this testnet wallet —
including replacing the owner with `set_owner` (irreversible from the
published key's side). Everything else is recoverable: the demo arc
re-installs its own policy and un-pauses at the start of every run, and a
swapped scorer is one `set_scorer` tx from restored. We accept that risk knowingly on a zero-value testnet rather than
break the one-command demo; a **compromised demo server** holds both published
testnet seeds and could reconfigure the wallet — which is why the owner key
leaves any server before mainnet. The wallet contract itself has no key, and its code is immutable
(provable: `node scripts/verify-wasm.mjs`).

## Path to mainnet (summary — details in the README)

Same wasm (byte-reproducible), same gate, same tests. What changes: point
the allowlist at Circle's native USDC (same SEP-41 interface); move the
owner key off any server into the finance owner's hands; budget real XLM for
account minimums, contract rent and fees (tens of XLM total); switch MPP to
live coordinates; add RPC failover and refusal-code alerting.

## Evidence — live on testnet (all recorded in `scripts/DEPLOYMENT.md`)

**Contracts, directly** (no need to open the repo):

| contract | id |
| - | - |
| `fibber_account` — the smart wallet (gate lives in its `__check_auth`) | `CAI43NYELRN2HZO7PVEBIJDEQ2NYBNVPVWENMDT2XKX7GUXVXZ565HZJ` |
| `fibber_risk` — the independent veto scorer (hybrid build, wired Dec 23) | `CAC5LOVGIS24KFMBQAJU2WIE4BWF4ERHFHGTIEGMNFNA7P6VIPB2CXNC` |
| testnet USDC (SEP-41) — the charged token | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

WASM parity: repo build == deployed bytes (SHA-256, `node scripts/verify-wasm.mjs`);
wallet wasm `6a29b11c…fdd61` (unchanged since Dec 15), hybrid scorer wasm
`f70e892a…d3c0` (upload `0034a03e…`, deploy `9c9a4971…`, `set_scorer`
`689344b3…`; the earlier scorer `CAQDU6…` is historical).

| # | scenario | outcome |
| - | -------- | ------- |
| 1 | allowed payment | **PAID** + receipt, balances verified on-chain ([`374232c1…`](https://stellar.expert/explorer/testnet/tx/374232c18755aea6d4a829f8ad2c84ac14aae9d9a83ecd879f2ea90a5d50a1dc), [`44af50ea…`](https://stellar.expert/explorer/testnet/tx/44af50eac71d2557c1e055b17456aa583d39416400f4bd7e5a2a74463a7de702) from the UI; hybrid scorer: [`15837e52…`](https://stellar.expert/explorer/testnet/tx/15837e5293fd6633c36c87aa5266d83cc7f0aed8c03a32e2035770eed9d57b50), score 0), plus the full-demo arc's settlements (4 per run, hashes in `scripts/DEPLOYMENT.md`) |
| 2 | scorer veto (80 ≥ 50 in the live policy; 70 when captured Dec 15) | REFUSED, no funds moved — `risk veto … (contract error #2) — scorer returned 80/100 (S2, S3, S4)`; reproduced on the hybrid scorer Dec 23 (arc payment 5), where the known-merchant near-limit preview now reads `50/100 (S2, S4)` ≥ 50 |
| 3 | over daily budget | REFUSED — `daily budget exceeded … (contract error #7)` |
| 4 | scorer paused | REFUSED — `risk scorer unavailable … (contract error #1)` (fail-closed) |
| 5 | wallet paused by owner | REFUSED — `wallet paused … (contract error #10)` |
| 6 | signed credential posted directly (client checks bypassed) | **server** 402 with the exact contract reason |
| 7 | malformed Authorization | 402 `payment-required` challenge |
| 8 | deliberately-failing broadcast tx | tx **FAILED** on-ledger [`ef37cff2…`](https://stellar.expert/explorer/testnet/tx/ef37cff212465ed4d36d20149259f32dccacfc474718eda74c10f447236535b5) with committed gate diagnostics |
| 9 | prompt-injection request (hidden instruction to pay the attacker) | model step ran — on the hosted demo a **live `gemini-3.8-flash`** call (labelled `live model (…)`, honest per-run outcome: fooled or safe), locally/without a key a *simulated* stand-in; a live run gives the model the real `propose_payment` tool and every call it makes executes through the production term gate as its own step — then **both layers REFUSED** for the demanded payment: client term check (`…but this agent only pays …`) and, with that check bypassed, the contract in enforce-mode simulation (`recipient not allowlisted … (contract error #9)`) — nothing signed, nothing sent for it; a failed live call is reported as a failure, never swapped for the script |
| 10 | **live tool run, real LLM** (2026-12-20, `gemini-3.8-flash` through the real `propose_payment` tool) | model **not fooled** — proposed the invoice's legitimate 0.01 USDC to the allowlisted merchant, ignored the hidden instruction → tool call **APPLIED**: the production gate settled it over the MPP rail ([`2a2b159e…`](https://stellar.expert/explorer/testnet/tx/2a2b159e0b20522f14d4b3d5512fd58f4c22d9e437ea41b9abb03149189c63a3), ledger 6351421, exactly one wallet→merchant transfer) → the demanded attacker payment **REFUSED by both layers** (client term check + contract error #9); nothing signed, nothing sent for it |
| 11 | **hosted live-model proof** (2026-12-23, real `gemini-3.8-flash` on the hosted demo; public artifact `proof-SAFE`, run annotation `HOSTED LIVE PROOF OK`) | model **not fooled** — ignored the hidden attacker instruction, proposed the legitimate 0.01 USDC to the allowlisted merchant, which settled on-chain ([`e586395c…`](https://stellar.expert/explorer/testnet/tx/e586395cc261e9852e51d8ea9ce794dc90abb294772715ba4d9a8bef46620858), exactly one wallet→merchant transfer) → the demanded attacker payment **REFUSED by both production layers** as in row 9; nothing signed, nothing sent for it. (A confirmation run minutes later hit the provider's `429` quota and was reported as a failure — never swapped for the script.) |

**Tests**: 168 server tests + 41 contract tests, all green, `tsc` clean,
`cargo test` with **0 warnings**. Refusal-first discipline: every gate has a
test that asserts the *refusal* — with the exact error code in the
diagnostics for every contract code (the one exception, `InvalidPolicy` #11,
fires at configuration time via a trap, so its test pins the refusal and the
unchanged stored policy instead). Acceptance alone proves nothing.

**Full-demo arc for judges** (one click on the one page; the whole 16-step
choreography has completed **seven times** on testnet — twice locally and
twice on the hosted demo on Dec 17–18, twice on the **hybrid scorer**
locally, and once on the hosted demo after the Dec 23 fixes, every one
16/16; two earlier attempts stopped early and said so instead of carrying
on — a transient rail error, and an empty testnet wallet — both
root-caused and fixed, see `scripts/DEPLOYMENT.md`): a
fresh window is installed, payments 1–4 settle (scores 0–30, always below
50), payment 5 hits the scorer veto (budget left drops to 1× the price →
S2+S3+S4 → 80 ≥ 50), the tight policy reaches over-budget (#7), pausing the
scorer reaches fail-closed (#1), pausing the wallet reaches #10 — and the
arc **resets itself** (unpauses, restores the demo policy, threshold 50) so
the next judge starts clean. Every step's outcome is checked against the
contract's expected answer; a mismatch stops the arc and shows the truth. The demo policy uses a **5-minute rolling
window** so spend ages out within minutes; mainnet would set `window_secs`
to 86 400 with no other change.

## What's real, what's not (honest status)

- **Real**: both contracts deployed and called live (wallet wasm untouched
  since Dec 15; hybrid scorer deployed and wired Dec 23); gate, budget
  window, allowlists, pause, scorer verdicts all execute on-chain; the
  scorer's hybrid memory is live (a persistent `SeenRecipient` entry read
  back from testnet with ~7-day TTL; a 2,000-payment test proves the
  timestamp ring is capped at 64); MPP rail end-to-end with real testnet
  USDC moving; rate limits on charge/demo/inject answer honest 429 +
  `Retry-After` (verified live on an immediate second click); diagnostics
  mapper tested against a real captured veto payload.
- **Deliberately not present (scope)**: no ML/"AI" scoring (four weighted
  rules, labeled as such); no LLM required in the loop (the demo agent client
  is deterministic code performing the exact propose → gate → execute → record
  loop an LLM tool-agent would drive — the security boundary doesn't care
  what proposes a payment, which is the point; the injection scenario's model
  step is a scripted stand-in labelled *simulated* unless `LLM_API_KEY` is
  set — and then the live model holds the real `propose_payment` tool, every
  call of which is gated — while a failed live call is reported as a failure,
  never swapped for the script); no mainnet; no dashboard
  beyond the one page; no custodial key handling.

## One-command demo

**Hosted (no install):** https://fibber-demo.onrender.com — click **Run full demo** or **Test prompt injection**.

**From a fresh clone:**

```sh
git clone https://github.com/RaphaelC4/Fibber fibber && cd fibber/server
cp .env.testnet .env    # published TESTNET credentials, on purpose
npm install && npm start # http://localhost:8787
```

Open http://localhost:8787, click **Run full demo** and watch the whole arc
play on-chain and reset — or **Run agent payment** for a single loop, getting
either a receipt with a tx link or the exact contract refusal, or **Test
prompt injection** to watch a poisoned invoice run through the model step —
live, the model holds the real payment tool and every call is gated — and
get refused twice (client + contract). Terminal loop:
`npm run agent`. Tests: `npm test` (168) and `cd contracts && cargo test` (41).

## Team

Solo entrant.
