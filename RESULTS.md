# Automated run results — dated snapshot

Generated **2026-12-27** at commit
[`7aecf95`](https://github.com/RaphaelC4/Fibber/commit/7aecf953429ea88c9c3cd15e822b41d3ce9bc43e)
(`7aecf953429ea88c9c3cd15e822b41d3ce9bc43e`, HEAD at generation; the commit
adding this snapshot is docs-only). `server/`
and the contract sources (`src/lib.rs`) are unchanged since
[`9032515`](https://github.com/RaphaelC4/Fibber/commit/9032515e64e133c50a29c88c31e0e7c082b73ca2)
(Dec 23); `7aecf95` adds two wallet tests in
`contracts/fibber-account/src/test.rs` (ownership transfer via `set_owner` and
the `is_paused` view) and updates the test counts; every other commit after
`9032515` touches docs, CI or the video only.

This is a dated snapshot, not a live status page. Re-run the commands or open
the CI run.

| check | command | result |
| ----- | ------- | ------ |
| Server tests | `cd server && npm test` | **168 passed, 0 failed** (39 suites, 45.0 s) |
| Typecheck | `cd server && npm run typecheck` | exit 0 — `tsc --noEmit` clean |
| Contract tests | `cd contracts && cargo test` | **35 passed, 0 failed** (25 wallet + 10 scorer) |
| Targeted mutation check | see below | **3 mutants tested, 3 caught** — a targeted rerun only; no full mutation score is claimed |
| Deployed == repo | `node scripts/verify-wasm.mjs` | **PASS** — local build == deployment record == testnet RPC |

CI re-runs the server tests, typecheck, contract tests, clippy and the wasm
parity check on every push:
[CI workflow runs](https://github.com/RaphaelC4/Fibber/actions/workflows/ci.yml).
For `7aecf95` the run was green:
[CI run 52144096569](https://github.com/RaphaelC4/Fibber/actions/runs/52144096569).

## Server tests + typecheck (output tail)

```
ℹ tests 168
ℹ suites 39
ℹ pass 168
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 45005.2145

> fibber-server@0.1.0 typecheck
> tsc --noEmit
```

## Contract tests (output summary)

```
fibber_account  running 25 tests — test result: ok. 25 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
fibber_risk     running 10 tests — test result: ok. 10 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
```

## Targeted mutation check (output)

After adding the two tests above, a targeted `cargo-mutants` rerun of the
three wallet mutants an earlier partial run had flagged:

```sh
cd contracts && cargo mutants --re 'set_owner|is_paused' \
  --file fibber-account/src/lib.rs --no-shuffle --jobs 1 --timeout 90
```

```
Found 3 mutants to test
ok       Unmutated baseline in 361s build + 6s test
3 mutants tested in 7m: 3 caught
```

Caught (`fibber-account/src/lib.rs`): `set_owner` replaced with `()`,
`is_paused` replaced with `true`, and `is_paused` replaced with `false`. The
earlier full-workspace run completed 11 of 120 mutants before a hung mutant
stopped it, so **no mutation score is claimed** — this is a targeted check of
those three mutants only.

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
