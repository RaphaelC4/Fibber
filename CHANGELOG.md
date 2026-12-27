# Changelog — built during the event (Dec 14–29, 2026)

The submission window opened Dec 14 16:00 UTC; this repository's history
starts with it — first commit `ccf61cf` (Dec 14, "Spec, research, and README
baseline") and every commit since is dated inside the window
([full history](https://github.com/RaphaelC4/Fibber/commits/main);
61 commits as of Dec 18, more since). Key dates, all traceable in git and
[`scripts/DEPLOYMENT.md`](scripts/DEPLOYMENT.md):

| date | milestone |
| ---- | --------- |
| Dec 14 | spec + research baseline; **Spike 0**: `__check_auth` gate vetoes at threshold, fails closed |
| Dec 15 | **Spike 1** (stock MPP SDK rejects contract payers → thin client+server plan); real scorer contract landed; contracts deployed to testnet and scenarios 1–8 ran live (recorded in `scripts/DEPLOYMENT.md`) |
| Dec 16 | GitHub URL finalised in quick start + submission text |
| Dec 17 | MIT license, CI, one-command wasm-parity proof; self-resetting one-click demo arc; hosted demo live (Render); demo video recorded (uploaded to YouTube Dec 18, 08:56 PT); architecture/threat-model docs |
| Dec 18 | injection scenario + MCP endpoint, live-model wiring (Gemini), Phase 4 regression: 104+30 tests green, verify-wasm PASS, arc 16/16, stranger dry-run clean |
| Dec 18 (later) | demo-run protection (waiting state on 409), 3-merchant demo policy + policy-level escalation framing, **tool-calling agent**: a live model now runs the real `propose_payment` tool through the gate, every call visible as its own step — 125+30 tests green |
| Dec 20 | live tool-run proof with a real `gemini-3.8-flash` (tx [`2a2b159e…`](https://stellar.expert/explorer/testnet/tx/2a2b159e0b20522f14d4b3d5512fd58f4c22d9e437ea41b9abb03149189c63a3)), amount-display + `thought_signature` fixes, keep-alive self-ping, contract IDs + proof tx in the submission text, live-model rate limiting — 148+30 tests green |
| Dec 22 | hosted demo healed after its persistent contract entries archived (restore tx [`ea368781…`](https://stellar.expert/explorer/testnet/tx/ea36878141ad2352751d4069f7c7c9bd34e7917c20f52a8fbf7d421f9b7c7cd9), fee 7.63 XLM paid by the agent key); hourly **TTL keeper** added (hosted-only, agent-signed) and proven on-chain (extend tx [`51b9f246…`](https://stellar.expert/explorer/testnet/tx/51b9f246d27ed19724e6ea753e310d14a4a920d563a3838f2d5c8e77f7d56794), `liveUntil` 6509346 → 6509738); real README PAID/REFUSED screenshots captured from the live page — 160+30 tests green |
| Dec 23 | **hybrid scorer** deployed and wired (persistent per-recipient seen entries with 7-day TTL refreshed on write + bounded 64-timestamp ring; wallet wasm untouched; upload [`0034a03e…`](https://stellar.expert/explorer/testnet/tx/0034a03e706433ce7a75235a59f494d276b62bb788e6c0ef34b0b1310831cb75), deploy [`9c9a4971…`](https://stellar.expert/explorer/testnet/tx/9c9a497122d289c90ac9eb90c6f9f3019396b3852c24138306e6b9b4f047dae6), set_scorer [`689344b3…`](https://stellar.expert/explorer/testnet/tx/689344b307c8523bfe07f3df0e846d6b23146b709aa64eb099c73a22d43255dc)); threshold **50**; completion-anchored charge cooldown + `/api/demo` limiter; live 2,000-payment bounded test; local charge/429/arc 16/16 verified — then an incident found and fixed two real defects (the wallet's testnet balance had been spent down to 0 by 100 settled payments, and a token error was displayed as the wallet's pause): wallet re-funded 5 USDC [`4d9bc3b1…`](https://stellar.expert/explorer/testnet/tx/4d9bc3b145a21456a8c472b87db5ac134e855d54c5827acd15923f9f84a62ced), refusal attribution fixed (gate reasons only for the wallet's own errors; neutral pre-sign prefix), hosted arc rerun **16/16** and **hosted live proof landed** (`proof-SAFE`, payment [`e586395c…`](https://stellar.expert/explorer/testnet/tx/e586395cc261e9852e51d8ea9ce794dc90abb294772715ba4d9a8bef46620858)) — **168+33 tests green** |
| Dec 27 | market-fit receipts added to the submission text (five linked sources); a partial `cargo-mutants` run (11 of 120 completed; a hung mutant stopped it) flagged two untested wallet functions; two tests now pin `set_owner` ownership transfer and the `is_paused` view, and the full `cargo-mutants` run then completed — **120 mutants: 86 caught, 15 missed, 1 timeout, 18 unviable** (86/102 viable caught) — **168+35 tests green** |
| Dec 28 | six more contract tests (`set_agent` reset, `approve` through the risk gate, zero-amount transfer, negative/zero daily budget, zero-amount preview with negative remaining); targeted `cargo-mutants` reruns on the new tests: the 8 previously missed mutants caught (8/8), the remaining 7 re-tested and still missed — **94 of 102 viable mutants caught (92%)**, timeout counted not caught — **168+41 tests green** |

No prior work is claimed as hackathon work: everything in this repo was
committed during the window, and `git log` proves it.
