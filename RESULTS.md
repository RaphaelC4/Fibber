# Automated run results — dated snapshot

Generated **2026-12-28** at commit
[`1cc1227`](https://github.com/RaphaelC4/Fibber/commit/1cc12270f6e1afa1a663850a01816fe9fa968205)
(`1cc12270f6e1afa1a663850a01816fe9fa968205`, HEAD at generation; the commit
adding this snapshot is docs-only). `server/`
and the contract sources (`src/lib.rs`) are unchanged since
[`9032515`](https://github.com/RaphaelC4/Fibber/commit/9032515e64e133c50a29c88c31e0e7c082b73ca2)
(Dec 23); `1cc1227` adds six contract tests (five wallet, one scorer) in
`contracts/fibber-account/src/test.rs` and `contracts/fibber-risk/src/test.rs`
and updates the test counts; every commit after `9032515` touches tests,
docs, CI or the video only.

This is a dated snapshot, not a live status page. Re-run the commands or open
the CI run.

| check | command | result |
| ----- | ------- | ------ |
| Server tests | `cd server && npm test` | **168 passed, 0 failed** (39 suites, 14.7 s) |
| Typecheck | `cd server && npm run typecheck` | exit 0 — `tsc --noEmit` clean |
| Contract tests | `cd contracts && cargo test` | **41 passed, 0 failed** (30 wallet + 11 scorer) |
| Mutation check (full run + targeted reruns) | see below | full run: **120 mutants — 86 caught, 15 missed, 1 timeout, 18 unviable**; targeted reruns on the current tests: 8 previously missed → **8 caught**, remaining 7 → **7 still missed**. On current tests: **94 of 102 viable mutants caught (92%)**; 7 missed, 1 timeout (not re-tested, counted not caught), 18 unviable |
| Deployed == repo | `node scripts/verify-wasm.mjs` | **PASS** — local build == deployment record == testnet RPC |

CI re-runs the server tests, typecheck, contract tests, clippy and the wasm
parity check on every push:
[CI workflow runs](https://github.com/RaphaelC4/Fibber/actions/workflows/ci.yml).
For `1cc1227` the run was green:
[CI run 52184087397](https://github.com/RaphaelC4/Fibber/actions/runs/52184087397).

## Server tests + typecheck (output tail)

```
ℹ tests 168
ℹ suites 39
ℹ pass 168
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 14672.8069

> fibber-server@0.1.0 typecheck
> tsc --noEmit
```

## Contract tests (output summary)

```
fibber_account: running 30 tests
test result: ok. 30 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.90s
fibber_risk: running 11 tests
test result: ok. 11 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 64.14s
```

## Mutation check (output)

### 1. Full workspace run (2026-12-27 17:40:37Z → 18:30:11Z, commit `7faaaeb`)

Run when the workspace had 35 contract tests; the contract sources
(`src/lib.rs`) are identical to `1cc1227`:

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

### 2. Targeted reruns on the current tests (commit `1cc1227`)

The full run's 15 missed mutants were split into two targeted reruns
(`cargo mutants --re '<regex>' --no-shuffle --jobs 1 --timeout 90`):

**The 8 mutants the six new tests were written for — 8 caught:**

```sh
--re '170:9: .*set_agent|368:9: .*is_payment|378:27: .*payment_args|390:15: .*replace < with <= in payment_args|410:55: .*replace < with (==|<=) in validate_policy|325:15: .*replace > with >= in evaluate|339:15: .*replace > with >= in evaluate'
```

```
Found 8 mutants to test
ok       Unmutated baseline in 334s build + 66s test
8 mutants tested in 10m: 8 caught
```

```
fibber-account/src/lib.rs:170:9: replace FibberAccount::set_agent with ()
fibber-account/src/lib.rs:368:9: replace || with && in is_payment
fibber-account/src/lib.rs:378:27: replace == with != in payment_args
fibber-account/src/lib.rs:390:15: replace < with <= in payment_args
fibber-account/src/lib.rs:410:55: replace < with == in validate_policy
fibber-account/src/lib.rs:410:55: replace < with <= in validate_policy
fibber-risk/src/lib.rs:325:15: replace > with >= in evaluate
fibber-risk/src/lib.rs:339:15: replace > with >= in evaluate
```

**The remaining 7 missed mutants — re-tested, still 7 missed:**

```
Found 7 mutants to test
ok       Unmutated baseline in 296s build + 5s test
7 mutants tested in 7m: 7 missed
```

### 3. Current status on `1cc1227` tests

| status | count |
| ------ | ----- |
| caught in the full run | 86 |
| caught in the targeted rerun of 8 previously missed mutants | 8 |
| **caught total** | **94 of 102 viable (92%)** |
| still missed (re-tested on the current tests) | 7 |
| timeout (not re-tested; counted as not caught) | 1 |
| unviable (did not build) | 18 |

This is not a second full run: the 86 caught mutants were tested once in the
full run, and the 15 missed mutants were re-tested individually in the two
targeted reruns. Together the full run and the targeted reruns cover all
102 viable mutants; the one timeout was not re-tested and is counted as not
caught.

Still not caught on the current tests (7 missed + 1 timeout):

```
fibber-account/src/lib.rs:282:24: delete ! in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:321:12: delete ! in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:321:37: replace > with == in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:321:37: replace > with < in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:321:37: replace > with >= in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:356:22: replace && with || in <impl CustomAccountInterface for FibberAccount>::__check_auth
fibber-account/src/lib.rs:356:37: replace > with >= in <impl CustomAccountInterface for FibberAccount>::__check_auth
TIMEOUT fibber-account/src/lib.rs:440:5: replace record_spend -> Result<(), Error> with Ok(())
```

These are known gaps, not claimed as covered: the auth-context arm at line
282, the agent budget pre-check at line 321 (the same limit is re-checked
in `record_spend` at line 441), the `record_spend` call guard at line 356,
and the `record_spend` timeout at line 440.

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
