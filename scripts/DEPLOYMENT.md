# Fibber — testnet deployment record

Network: **Stellar testnet** (`Test SDF Network ; September 2015`), Protocol 30.
No real funds are involved anywhere in this project.

## Identities

Generated with `stellar keys generate <name> --network testnet --fund`.
Secrets live in the CLI keystore and (agent/owner) in `server/.env` — never in git.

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
| **payment 1 (Scenario 1, 0.01 USDC, ALLOW)**  | `374232c18755aea6d4a829f8ad2c84ac14aae9d9a83ecd879f2ea90a5d50a1dc` |

Explorer: `https://stellar.expert/explorer/testnet/tx/<hash>`.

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

- `daily_budget`: **300 000** base units (0.03 USDC = three 0.01 payments; the fourth is
  the over-budget refusal demo)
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

# 2. build
cd contracts && cargo build --release --target wasm32v1-none

# 3. upload + deploy (scorer is a placeholder until step 5)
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
