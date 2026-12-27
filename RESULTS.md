# Automated run results — dated snapshot

Generated **2026-12-27** at commit
[`7faaaeb`](https://github.com/RaphaelC4/Fibber/commit/7faaaeb4df23f7e5a8735473521517141cddcf66)
(`7faaaeb4df23f7e5a8735473521517141cddcf66`, HEAD at generation; the commit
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
| Full mutation check | see below | **120 mutants: 86 caught, 15 missed, 1 timeout, 18 unviable** — 86/102 viable mutants caught (84%); the timeout is counted as not caught |
| Deployed == repo | `node scripts/verify-wasm.mjs` | **PASS** — local build == deployment record == testnet RPC |

CI re-runs the server tests, typecheck, contract tests, clippy and the wasm
parity check on every push:
[CI workflow runs](https://github.com/RaphaelC4/Fibber/actions/workflows/ci.yml).
For `7faaaeb` the run was green:
[CI run 52145155920](https://github.com/RaphaelC4/Fibber/actions/runs/52145155920).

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

## Full mutation check (output)

Run 2026-12-27 17:40:37Z → 18:30:11Z against the workspace at `7faaaeb`:

```sh
cd contracts && cargo mutants --no-shuffle --jobs 1 --timeout 90
```

```
Found 120 mutants to test
ok       Unmutated baseline in 355s build + 45s test
120 mutants tested in 50m: 15 missed, 86 caught, 18 unviable, 1 timeouts
```

Raw counts: **86 caught, 15 missed, 1 timeout, 18 unviable** (unviable =
the mutated code did not build). That is 86 of 102 viable mutants caught
(84%), counting the timeout as not caught; the 18 unviable mutants are not
included in that ratio.

A targeted rerun earlier the same day had caught the three wallet mutants a
partial run flagged: `set_owner` → `()`, `is_paused` → `true`, `is_paused` →
`false` (all three also appear in the full run's caught list, along with the
scorer's `is_paused` mutants).

Not caught by the full run (`contracts/mutants.out/missed.txt` +
`timeout.txt`):

```
fibber-account/src/lib.rs:170:9: replace FibberAccount::set_agent with ()
fibber-account/src/lib.rs:282:24: delete ! in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:321:12: delete ! in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:321:37: replace > with == in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:321:37: replace > with < in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:321:37: replace > with >= in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:356:22: replace && with || in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:356:37: replace > with >= in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:368:9: replace || with && in is_payment
fibber-account/src/lib.rs:378:27: replace == with != in payment_args
fibber-account/src/lib.rs:390:15: replace < with <= in payment_args
fibber-account/src/lib.rs:410:55: replace < with == in validate_policy
fibber-account/src/lib.rs:410:55: replace < with <= in validate_policy
fibber-risk/src/lib.rs:325:15: replace > with >= in evaluate
fibber-risk/src/lib.rs:339:15: replace > with >= in evaluate
TIMEOUT fibber-account/src/lib.rs:440:5: replace record_spend -> Result<(), Error> with Ok(())
```

The missed set includes defense-in-depth checks (for example the budget
pre-check at `__check_auth` line 321 is re-checked in `record_spend`), an
untested `set_agent` reset, and boundary changes in `payment_args` /
`validate_policy` / `evaluate`. These are known gaps, not claimed as covered.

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
