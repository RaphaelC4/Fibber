# Fibber — testnet deployment record

Network: **Stellar testnet** (`Test SDF Network ; September 2015`), Protocol 30.
No real funds are involved anywhere in this project.

## Identities

Generated with `stellar keys generate <name> --network testnet --fund`.
Secrets live in the CLI keystore and (agent/owner) in `server/.env` (gitignored).
Exception, deliberate: `server/.env.testnet` **is** published — same testnet-only
keys, zero value, and it is what makes the demo one command (see README).

| role     | address                                        | used for                                        |
| -------- | ---------------------------------------------- | ----------------------------------------------- |
| deployer | `GBHIJN76TNTD745C7YCMKAZH2AUGDR7AKEMCB3POKA674AJVMIHWW4FH` | pays WASM upload + deploy fees          |
| owner    | `GAYLUIHCNDPY567BHIXPJJSTPXN5IQGS5OZT5RDUBLXXPHKLEIP6JWEU` | wallet administration (delegate on `__check_auth`) |
| agent    | `GBXQ343GDZ3YTG6H5TML65FAIED4LVFYPVN4IHKZU7PMQ2GJHBQFRRFO` | proposes payments; pays tx fees           |
| merchant | `GD7AFNRJPWN5VQYWMXULUCJHTHUNJBK7WKRJX7HKCR6L3GSCZJ5SDKYM` | the only allowlisted recipient           |

## Contracts

| contract     | id                                                          |
| ------------ | ----------------------------------------------------------- |
| fibber_account (smart wallet) | `CAI43NYELRN2HZO7PVEBIJDEQ2NYBNVPVWENMDT2XKX7GUXVXZ565HZJ` |
| fibber_risk (scorer)          | `CAQDU6NRFEWHXDBL6QUE3UAMV4UQCL2LZT6DFYVEQ622L27QCT5ZSVQW` |
| testnet USDC (SEP-41)         | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

WASM hashes: account `6a29b11c5137d406ab0457a1717e98482bbaafe1397336fd9da1557ff6dfdd61`,
risk `70201bdd62ad60acd6d788c60bf92765853e012640ca40478627f72de4f5c9de`.

**Parity proof (2026-12-15):** rebuilding this repo from a clean checkout with
`stellar contract build` produces both wasm files **byte-for-byte identical**
to the hashes above (SHA-256 verified) — the code deployed on testnet *is*
the code in this repository.

## Transaction hashes

| what                                          | hash                                                            |
| --------------------------------------------- | --------------------------------------------------------------- |
| upload fibber_account.wasm                    | `82de9fb6d5840fd7d6aafd9e8db70e22982547704179c3e3bcad9f2a8fb3bcaa` |
| create fibber_account (constructor)           | `3828355ff675f94cb88a967e69f9c652655fc55405a5d10cee519f95e80a0108` |
| upload fibber_risk.wasm                       | `88ac4b19d0d31390f2940f50ea89a8e548c1d9083890d1d1ac18c251d58c5fcb` |
| create fibber_risk (constructor)              | `59a21c106b87b78a9733e454a7fa0d3484ab992cc94ebf48173907b0d4bcdc0d` |
| owner `set_scorer` → fibber_risk              | `c39ea56c8e6d1268f77ab5e907d0e7f20424df47fd6bb4cea4c2a63a169ff2df` |
| deployer USDC trustline (changeTrust)         | `0aba595d6b938ccc0bcaf14f26178f2c1abdc1f0ecc42a9a73290c639c6183d9` |
| merchant USDC trustline (changeTrust)         | `ee075aafc25c360375e8a728035f335c3a12d4da3aace30b398af3b619a5cd00` |
| faucet drip → merchant (20 USDC, Circle)       | web request, no tx hash (delivered async) |
| merchant → wallet contract, 1 USDC            | `151e1fd22bbb27d3d3d6d346e3e894f15dcfef0c20c8d2a1be54b0e804ab8283` |
| **payment 1 (ALLOW, settled)**                | `374232c18755aea6d4a829f8ad2c84ac14aae9d9a83ecd879f2ea90a5d50a1dc` |
| **payment 2 (ALLOW, settled)**                | `d02d646519f145d9d01f7ebb39d5c5fb0ffd9802917a9c24d01d1edf27d37420` |
| owner `set_policy` tighten (budget 150000)    | `37ae282b9834c7da73550b410d157dee332fc394a55dfe6ec477db90401c6477` |
| owner `set_policy` restore (budget 300000)    | `691b121c5fddbe7af8af91555a5f25b4d75a746bf5be8841c41d658f8ea49b1e` |
| owner `pause` (wallet, scenario #10)          | `f3e0f4681cd95453cd0a754cb1e85c3d4b3b4fc84ed19ffd87334794972ba568` |
| owner `unpause` (wallet)                      | `ecdc6305e8738154915bdfee9468f2f21a6bb8162fa48019c58e79685871cc5f` |
| owner `set_policy` demo (budget 1000000)      | `3113d29a1914910e9593b782d3797b8b6bc22acd69e29864ab9d8346c0a50315` |
| **payment 3 (UI button, ALLOW)**              | `44af50eac71d2557c1e055b17456aa583d39416400f4bd7e5a2a74463a7de702` |
| owner `set_policy` threshold 100 (fail-tx prep) | `8800a992ca65f20a4a75d3249479b22ea9e48d0c6a6c9d482751dbc2d95a7c89` |
| payment 4 (fail-tx attempt, gate-approved under threshold 100) | `0f8069310dbf9f7c12ecfdcc67803a021d7ba786b26b4a280c1e828f069417bc` |
| owner `set_policy` restore (threshold 70)      | `2f468cdc59dfe1618be5d0730301cf39553e58d046009cb6f79204d4fd76c3df` |
| payment 5 (fail-tx attempt, gate-approved: 30 < 70) | `cd79fd05f80ca7ff5e960bc85911d83524eb10f7363b2ba0482270fb1a8ee6fd` |
| owner `set_policy` veto demo (budget 600000)  | `0d588e46ada250ac0c9e4cb5e2e9e7d54c0b61f1b908c479fcdc351f48825ac0` |
| **refusal tx broadcast (FAILED, contract #2)** | `ef37cff212465ed4d36d20149259f32dccacfc474718eda74c10f447236535b5` |
| owner `set_policy` final restore (demo policy) | `355bd31fef3e0c12f5134a6ff7dec0c89b895880a11f6c7d2cec3ef7bc16b980` |
| owner `set_policy` demo v2 (budget 500000)    | `6769656049e6671cb6fcf288354e8f2ac6f6c66747e513e104c28b5d90240ca3` |
| owner `set_policy` fast window 1800s (arc verification) | `24c06721aeda78804a6cc77c0a29bf00a0ce9dee2996659321acb38616f535c6` |
| **payment 6 (arc click 1, ALLOW)**            | `2551d1bad74296875809632968150b1e58f8ccab9c3cf55322e7cf350bcdddae` |
| **payment 7 (arc click 2, ALLOW)**            | `3def05cadfb29f6c01691020c0fe036d0af9371b2a589f99f81225bd78d1925f` |
| **payment 8 (arc click 3, ALLOW)**            | `bbab462814a89a979cb676773f267f48fb9fc623ef73ce618851a91d0455d82d` |
| **payment 9 (arc click 4, ALLOW)**            | `8559f51ffbf8d3f274ae091418619d4e478a1a4c6fd610dad42b833164478f2e` |
| owner `set_policy` tighten (arc step 3)        | `eb912aee795b49016f165eebb20a02c80f192e1cd487eb3c9b60b8b29feff929` |
| owner `set_policy` final restore (demo policy, window 86400) | `db84a95230fe4e67767f7a3c4aa63d4025080565d64103c94f2aa752f073aa58` |

Explorer: `https://stellar.expert/explorer/testnet/tx/<hash>`.

Payments 4 and 5 were produced while engineering the broadcast refusal tx
(SPEC §4): the wallet's gate approved them under the policy that was live at
the time (threshold 100, then 30 < 70), so they are ordinary settled payments.
Counting: **nine payments settled in total** (1–9); payments 6–9 are the
demo-arc verification run below. Payments 1–5 have since rolled out of the
24 h window, so `spent_in_window = 400000` = payments 6–9.

## Demo scenarios (run 2026-12-15, all on testnet)

Every refusal below was produced by the deployed contracts, not by client-side
checks: the reason string is recovered from the enforce-mode simulation's
diagnostic events (the host masks `__check_auth` failures as
`Error(Auth, InvalidAction)`; `mapSimulationFailure` extracts the wallet's real
contract error and the scorer's verdict from the events).

| # | scenario | outcome | exact reason shown |
|---| ---------- | ------- | ------------------ |
| 1 | allowed payment (0.01 USDC) | **PAID** + receipt | tx `374232c1…`, payment 2 `d02d6465…`; wallet −0.01, merchant +0.01 verified on-chain |
| 2 | scorer veto (score ≥ 70) | REFUSED, no funds moved | `risk veto: … (contract error #2) — scorer returned 80/100 (S2, S3, S4)` |
| 3 | over daily budget | REFUSED, no funds moved | `daily budget exceeded: … (contract error #7)` (budget tightened to 150000 vs spent 200000, then restored) |
| 4 | scorer paused | REFUSED, no funds moved | `risk scorer unavailable: … (contract error #1)`; preview showed `NO VERDICT: the scorer is paused, so the wallet fails closed` |
| 5 | wallet paused by owner | REFUSED, no funds moved | `wallet paused: the owner has suspended agent payments (contract error #10)` |
| 6 | signed credential posted straight to `/api/paid` (agent client-side check bypassed) | **server** 402 `problem+json` | `Payment verification failed: risk veto: … (contract error #2) — scorer returned 80/100 (S2, S3, S4)` |
| 7 | malformed `Authorization` | 402 `payment-required` | standard challenge prompt (no credential presented) |
| 8 | **deliberately-failing broadcast tx** (SPEC §4: preflight skipped so it has a hash) | tx **FAILED** on-ledger, only a fee burned | tx `ef37cff2…` — committed diagnostics: scorer `score 80 (S2, S3, S4)` → wallet `error {contract: 2}` |

Scenario 6 is the one that proves the veto lives **in the contract auth path**:
the credential was valid, signed by the agent and passed every static check —
the server's enforce-mode simulation ran the wallet's `__check_auth`, the gate
refused inside the contract, and the server relayed the exact reason.

Scenario 8 gives the veto a **transaction hash**: the payment was signed and
broadcast with preflight skipped; the ledger ran the real gate (policy tightened
to budget 600000 first so the scorer returned 80 ≥ 70), `__check_auth`
returned `Error(Contract, #2)`, and the tx failed with the diagnostics above
visible on the explorer. No funds moved — only the transaction fee.

## Demo arc (what a judge sees, in order)

The live policy is `scripts/policy-demo.json` (budget 500 000 = five 0.01
payments, threshold 70, 24 h rolling window). Payments roll out of the window
after 24 h, so a fresh window plays out exactly as **verified 2026-12-15**:
a 30-minute window was applied, the whole arc was clicked through on the live
deployment, then the demo policy was restored:

1. clicks 1–4 → **PAID** (scores 0, 0, 30, 30 — S1 never fires for the
   already-seen merchant, S3 starts at the 3rd payment): `2551d1ba…`,
   `3def05ca…`, `bbab4628…`, `8559f51f…`
2. click 5 → **REFUSED** — remaining budget is now 1× the price (under 2×),
   so S2+S4 fire: `risk veto … (contract error #2) — scorer returned 80/100
   (S2, S3, S4)`. Further clicks keep vetoing: the scorer refuses while the
   budget still has room (400 000 + 100 000 ≤ 500 000), so #7 is reached the
   honest way — step 3.
3. `npm run admin -- set-policy scripts/policy-tight.json` → next click →
   `daily budget exceeded (contract error #7)` — the budget gate runs before
   the scorer, so it reports #7 even though the scorer would also have vetoed
4. `stellar contract invoke --id <risk-C> … -- pause` → next click →
   `risk scorer unavailable (contract error #1)` → `unpause`
5. `npm run admin -- pause` → next click → `wallet paused (contract error #10)`
   → `unpause`

Reset: `npm run admin -- set-policy scripts/policy-demo.json`.
For video capture a clean PAID can be forced immediately with
`npm run admin -- set-policy scripts/policy-wide.json` (budget 10 M units —
S2/S4 cannot fire) — always restore the demo policy afterwards.

State note: the arc-verification payments (6–9) sit inside the current 24 h
window, so `spent_in_window` = 400 000 right now and the next click vetoes
(#2) instead of settling. Once they roll out (24 h), the arc restarts from
click 1 — no on-chain reset needed, the window does it.

## Funding the wallet (demo setup)

Testnet only — no real funds anywhere.

1. **Trustlines**: an account must opt in (changeTrust) before it can hold
   USDC. Done with a small stellar-sdk script (changeTrust op, signed by the
   account itself); txs above.
2. **Faucet**: https://faucet.circle.com → network *Stellar Testnet* →
   address → *Send 20 USDC*. One request per address per ~2 hours; the drip
   fails silently if the destination has no trustline yet — create the
   trustline **first**.
3. **Into the contract**:

```sh
stellar contract invoke --id <usdc-C> --network testnet --source-account merchant -- \
  transfer --from <merchant-G> --to <wallet-C> --amount 10000000   # 1 USDC
```

## Policy (set at construction, `scripts/policy.json`)

- `daily_budget`: deployed at **300 000** base units (0.03 USDC = three 0.01
  payments). The over-budget demo was run by tightening to 150 000
  (`scripts/policy-tight.json`, tx `37ae282b…`) and restoring (tx `691b121c…`).
  **Currently live: `scripts/policy-demo.json` — budget 500 000, threshold 70**
  (applied tx `67696560…`, final restore tx `db84a952…`), sized so a fresh
  window plays the demo arc in exactly five clicks (4 × PAID, then the scorer
  veto — verified end-to-end, see Demo arc). Nine payments have settled in
  total; payments 6–9 are inside the current window
  (`spent_in_window` 400 000 as of 2026-12-15 — they roll out after 24 h and
  the arc restarts)
- `window_secs`: **86 400** (rolling 24 h)
- `risk_threshold`: **70** (verdict ≥ 70 vetoes)
- `token_allowlist`: testnet USDC only
- `recipient_allowlist`: merchant only

## Exact commands

```sh
# 1. identities (once)
stellar keys generate deployer --network testnet --fund
stellar keys generate owner    --network testnet --fund
stellar keys generate agent    --network testnet --fund
stellar keys generate merchant --network testnet --fund

# 2. build (SDK 30 rejects plain `cargo build` for wasm — needs the CLI)
cd contracts && stellar contract build

# 3. upload + deploy (scorer is a placeholder until step 4)
stellar contract deploy --wasm target/wasm32v1-none/release/fibber_account.wasm \
  --network testnet --source-account deployer -- \
  --owner <owner-G> --agent <agent-G> \
  --scorer CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA \
  --policy-file-path ../scripts/policy.json

stellar contract deploy --wasm target/wasm32v1-none/release/fibber_risk.wasm \
  --network testnet --source-account deployer -- \
  --admin <owner-G> --account <wallet-C>

# 4. wire the scorer (owner key, delegate entry built by `npm run admin`)
cd ../server && npm run admin -- set-scorer <risk-C>

# 5. verify
stellar contract invoke --id <wallet-C> --network testnet --source-account deployer -- get_scorer
```

## CLI quirks discovered (Windows / PowerShell)

- Constructor args: JSON values must be **file-based** (`--policy-file-path`) — PowerShell
  mangles inline JSON quotes; `i128` fields are JSON **strings** (`"300000"`).
- `Option<T>` args are parsed as JSON; PowerShell strips embedded quotes, so use the
  `--<arg>-file-path` form with a file containing the JSON value.
- `stellar keys show <name>` prints the **secret**; public addresses come from
  `stellar keys address <name>`.
- Wallet admin functions use `env.current_contract_address().require_auth()`, which the
  CLI cannot sign (contract roots are not signers). `npm run admin` builds the CAP-71
  owner-delegate entry instead — and that path doubles as proof that `__check_auth`
  runs for admin calls, not just payments.
- Hand-built `ScVal` maps must have their keys in **lexical order** — the host
  rejects an unsorted `ScMap` with `Error(Object, InvalidInput)` (the CLI's
  spec-driven parser sorts them for you; `admin-cli.ts` sorts explicitly).
- **Never pipe `npm run admin` through `Select-String`** — with that pipe the
  command exits 1 with no output at all; `Out-String` (or no pipe) works. The
  same applies to other `npm run … | Select-String` pipelines in this repo.
- The Soroban RPC's `GET /accounts/<G…>` intermittently answers 404 while
  Horizon still has the account (transient; retry). It surfaces as
  `[fibber/admin] Account not found: G…` — check Horizon before assuming an
  account is gone.
