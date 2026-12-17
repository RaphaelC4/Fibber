# Fibber demo video — brief

**Status:** written from the repo + owner's answers (marked GUESS where inferred).

## Customer
- **Primary:** hackathon judges (Stellar Hacks: Full Orbit, DoraHacks) scoring
  working product 30% · innovation 25% · market fit 25% · code quality 20%.
- **Secondary:** a developer evaluating "can I clone and run this in one command?"

## What they're angry about / want
- Angry at AI-agent demos that are slides, mocks, or client-side theatre.
- Want: a visible, verifiable authorization flow with an on-chain result.

## Product — ONE main flow
Agent proposes a payment → the wallet **contract** runs `__check_auth`
(policy → budget → allowlists → risk scorer) → **PAID with a tx link**, or
**REFUSED, no funds moved** with the exact contract error code.

Owner's framing for the film (their words): *a research agent buying paid API
calls — show one allowed payment, then a blocked over-budget / unapproved-
recipient payment, with the on-chain result visible. Autonomy for routine
spending, guardrails against unexpected spending.*

## Goal & CTA
- Goal: viewer believes the gate is real and is on-chain.
- CTA: `git clone https://github.com/RaphaelC4/Fibber` → `cd fibber/server && npm install && npm start`.

## Constraints (non-negotiable)
- Testnet only, never real funds. Never call the rule-based scorer "AI".
- Never present mocked/illustrative content as live: the payment is a real
  testnet USDC transfer to the allowlisted merchant; "API provider" is framing,
  not a claim that a real service was purchased.
- No external/stock footage, no competitor call-outs (frame 2 says "the usual
  way", never names a product).
- Mic voiceover **and** burned-in captions (owner's answer).

## Deliverable
`STORYBOARD.md` (arc, frames, direction, capture kit) + `board.html`
(six 1920×1080 frames) → recorded 1080p ≈ 85 s.
