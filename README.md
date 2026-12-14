# Fibber

**The agent wallet that says no.**

A Stellar smart account where a human sets a spending policy once — daily budget,
token allowlist, recipient allowlist, risk threshold — and an AI agent executes
payments over MPP within that policy. A separate risk-scoring contract has veto
power over **every** payment: score at or above threshold, or scorer unavailable,
or any error → the payment is refused. Fail-closed everywhere.

> Status: under active construction (Stellar Hacks: Full Orbit, Dec 14–29 2026).
> This README grows as the build lands. Contract IDs + tx hashes will live in
> `docs/SUBMISSION.md`.

## What it does

- **Policy**: owner sets daily budget, allowed tokens, allowed recipients, risk threshold
- **Agent**: CAP-71 delegated signer — can initiate payments, nothing else
- **Risk gate**: a separate scorer contract scores each payment 0–100 and can veto it
- **Fail-closed**: no scorer → no payments. Every refusal has an exact error code.

## Who it's for

Anyone letting an AI agent touch money: operators who want "spend, but only within
limits I set" — the crypto equivalent of a card with spending limits and a fraud
department that can decline it.

## How to run

*(Being written as the build lands — will cover `npm run setup`, `cargo test`,
`npm run demo`.)*

## Honest status

- Scorer: deterministic rule-based signals, **not ML** (labeled honestly)
- Network: Stellar **testnet** only (smart-account kits unaudited per SDF guidance)
- Rail: **MPP charge** (one on-chain transfer per payment, no facilitator)
