# Automated run results — dated snapshot

Generated **2026-12-25** from a clean working tree at commit
[`bdcfade`](https://github.com/RaphaelC4/Fibber/commit/bdcfade738ebddd94b17c15b6a3cc577c82a0f8f)
(`bdcfade738ebddd94b17c15b6a3cc577c82a0f8f`, HEAD at generation). `server/` and
`contracts/` are unchanged since
[`9032515`](https://github.com/RaphaelC4/Fibber/commit/9032515e64e133c50a29c88c31e0e7c082b73ca2)
(Dec 23); every commit after it touches docs, CI or the video only.

This is a dated snapshot, not a live status page. Re-run the commands or open
the CI run.

| check | command | result |
| ----- | ------- | ------ |
| Server tests | `cd server && npm test` | **168 passed, 0 failed** (39 suites, 20.6 s) |
| Typecheck | `cd server && npm run typecheck` | exit 0 — `tsc --noEmit` clean |
| Contract tests | `cd contracts && cargo test` | **33 passed, 0 failed** (23 wallet + 10 scorer) |
| Deployed == repo | `node scripts/verify-wasm.mjs` | **PASS** — local build == deployment record == testnet RPC |

CI re-runs the server tests, typecheck, contract tests, clippy and the wasm
parity check on every push:
[CI workflow runs](https://github.com/RaphaelC4/Fibber/actions/workflows/ci.yml).
For `bdcfade` the run was green:
[CI run 51471712357](https://github.com/RaphaelC4/Fibber/actions/runs/51471712357).

## Server tests + typecheck (output tail)

```
ℹ tests 168
ℹ suites 39
ℹ pass 168
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 20566.2738

> fibber-server@0.1.0 typecheck
> tsc --noEmit
```

## Contract tests (output summary)

```
fibber_account  running 23 tests — test result: ok. 23 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
fibber_risk     running 10 tests — test result: ok. 10 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
```

## Wasm parity — deployed == repo (output)

```
[2/3] local wasm SHA-256 vs scripts/DEPLOYMENT.md
      fibber_account.wasm  MATCH    6a29b11c5137d406ab0457a1717e98482bbaafe1397336fd9da1557ff6dfdd61
      fibber_risk.wasm  MATCH    f70e892a5e6558d51b60a816a395d880eab02976afcf57294878447f7df0d3c0
[3/3] wasm hash of the deployed contracts (testnet RPC)
      fibber_account  MATCH    6a29b11c5137d406ab0457a1717e98482bbaafe1397336fd9da1557ff6dfdd61
      fibber_risk  MATCH    f70e892a5e6558d51b60a816a395d880eab02976afcf57294878447f7df0d3c0

PASS — the contracts running on testnet are byte-for-byte this repository.
```

Toolchain reported by the script: `stellar-cli 30.0.1`, `rustc 1.99.1`.

Live state (wallet USDC balance, TTLs, hosted health, the 16-step arc) changes
over time and is not part of this snapshot; on-ledger receipts and the
deployment record are in [`scripts/DEPLOYMENT.md`](scripts/DEPLOYMENT.md).
