import {
  Address,
  BASE_FEE,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk'
import type { rpc } from '@stellar/stellar-sdk'
import type { Config } from './config.js'

/**
 * The TTL keeper for the hosted demo.
 *
 * Contract data and WASM code are persistent Soroban entries. On testnet a
 * restored entry lives for at most 120,960 ledgers (7 days at ~5 s per
 * ledger); once it expires, the next payment has to pay a restore fee and can
 * even fail to build when that fee exceeds the transaction fee's uint32
 * ceiling. A payment does not extend the wallet/scorer instances or their
 * code, so without help they would archive a week after the last restore.
 *
 * The keeper reads the TTL of every persistent entry a payment relies on and,
 * well before any of them gets close to expiry, submits one signed
 * `extendFootprintTtl` operation that pushes them back out to the 7-day cap.
 * It signs with the agent key (the same key that pays normal fees), never
 * touches the wallet's contract-controlled funds, and is armed on the hosted
 * instance only — local dev and tests read and send nothing.
 */

/** Testnet caps persistent entries at 7 days: 120,960 ledgers at 5 s each. */
export const TTL_EXTEND_TO_LEDGERS = 120_960

/** Extend once the nearest entry has fewer than 3 days left (~4 days' headroom). */
export const TTL_MIN_REMAINING_LEDGERS = 3 * 24 * 60 * 60 / 5

/** How often the hosted process checks. Entries live for days, so hourly is plenty. */
export const TTL_KEEPER_INTERVAL_MS = 60 * 60 * 1000

/** The RPC surface the keeper uses — a slice of `rpc.Server`, easy to stub. */
export type TtlKeeperRpc = Pick<
  rpc.Server,
  | 'getLatestLedger'
  | 'getContractInstance'
  | 'getLedgerEntries'
  | 'getAccount'
  | 'prepareTransaction'
  | 'sendTransaction'
  | 'pollTransaction'
>

export interface TtlKeySpec {
  name: string
  key: xdr.LedgerKey
}

export interface TtlEntryStatus {
  name: string
  liveUntilLedgerSeq: number
  remainingLedgers: number
}

export interface TtlCheckResult {
  checkedAtLedger: number
  entries: TtlEntryStatus[]
  /** Keys the RPC did not return (or returned without a TTL). */
  missing: string[]
  minRemainingLedgers: number
  thresholdLedgers: number
  extended: boolean
  txHash?: string
  txStatus?: string
}

export interface TtlCheckOptions {
  thresholdLedgers?: number
  extendToLedgers?: number
  log?: (line: string) => void
}

export interface TtlKeeperOptions extends TtlCheckOptions {
  /** Armed only when the caller opts in (the hosted server sets this). */
  enabled?: boolean
  intervalMs?: number
  /** Override for tests; defaults to `runTtlCheck(cfg, rpc, options)`. */
  runCheck?: () => Promise<TtlCheckResult>
}

export interface TtlKeeper {
  /** Cancels the interval (tests; a real server runs until the process ends). */
  stop: () => void
}

/** Reads the WASM hash out of the RPC's contract-instance shape. */
export function wasmHashOf(instance: unknown): string | null {
  const executable = (instance as { executable?: Record<string, unknown> } | null)?.executable
  if (!executable) return null
  const raw = executable.wasmHash
  const bytes =
    raw && typeof raw === 'object' && 'value' in raw
      ? (raw as { value?: unknown }).value
      : raw
  if (bytes instanceof Uint8Array && bytes.length === 32) return Buffer.from(bytes).toString('hex')
  const hex = raw ?? executable.wasm
  if (typeof hex === 'string' && /^[0-9a-f]{64}$/i.test(hex)) return hex.toLowerCase()
  return null
}

/** Ledger key for a contract's persistent instance entry. */
export function contractInstanceKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  )
}

/** Ledger key for a deployed WASM blob, by its hex hash. */
export function contractCodeKey(hashHex: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: Buffer.from(hashHex, 'hex') }),
  )
}

/** Ledger key for a SEP-41 contract balance: `(Balance, account)`. */
export function tokenBalanceKey(contractId: string, account: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol('Balance'),
        Address.fromString(account).toScVal(),
      ]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  )
}

/**
 * The persistent entries a payment relies on. Classic trustlines and account
 * entries have no TTL and are rejected by `extendFootprintTtl`, so they are
 * deliberately not here; the token's own contract instance has months of TTL
 * and is not on the payment's critical path either.
 */
export function buildTtlKeys(
  cfg: Pick<Config, 'wallet' | 'scorer' | 'usdc'>,
  wasm: { wallet: string; scorer: string },
): TtlKeySpec[] {
  return [
    { name: 'wallet instance', key: contractInstanceKey(cfg.wallet) },
    { name: 'scorer instance', key: contractInstanceKey(cfg.scorer) },
    { name: 'wallet code', key: contractCodeKey(wasm.wallet) },
    { name: 'scorer code', key: contractCodeKey(wasm.scorer) },
    { name: 'wallet USDC balance', key: tokenBalanceKey(cfg.usdc, cfg.wallet) },
  ]
}

/** True when the nearest expiry is inside the keeper's safety window. */
export function needsExtension(minRemainingLedgers: number, thresholdLedgers: number): boolean {
  return minRemainingLedgers < thresholdLedgers
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * One keeper pass: read TTLs, and only if something is close to expiring,
 * simulate-price and submit the `extendFootprintTtl` transaction. Throws on
 * an RPC or submission failure so the caller can log it; never called
 * directly from a request path.
 */
export async function runTtlCheck(
  cfg: Config,
  rpc: TtlKeeperRpc,
  options: TtlCheckOptions = {},
): Promise<TtlCheckResult> {
  const threshold = options.thresholdLedgers ?? TTL_MIN_REMAINING_LEDGERS
  const extendTo = options.extendToLedgers ?? TTL_EXTEND_TO_LEDGERS
  const log = options.log ?? console.log

  const walletWasm = wasmHashOf(await rpc.getContractInstance(cfg.wallet))
  if (!walletWasm) throw new Error('wallet contract instance has no WASM hash')
  const scorerWasm = wasmHashOf(await rpc.getContractInstance(cfg.scorer))
  if (!scorerWasm) throw new Error('scorer contract instance has no WASM hash')

  const specs = buildTtlKeys(cfg, { wallet: walletWasm, scorer: scorerWasm })
  const latest = await rpc.getLatestLedger()
  const response = await rpc.getLedgerEntries(...specs.map((spec) => spec.key))

  const byKey = new Map<string, { liveUntilLedgerSeq?: number }>()
  for (const entry of response.entries ?? []) {
    if (entry.key) byKey.set(entry.key.toXDR('base64'), entry)
  }

  const entries: TtlEntryStatus[] = []
  const missing: string[] = []
  const keysByStatusName = new Map<string, xdr.LedgerKey>()
  for (const spec of specs) {
    const found = byKey.get(spec.key.toXDR('base64'))
    if (!found || typeof found.liveUntilLedgerSeq !== 'number') {
      missing.push(spec.name)
      continue
    }
    entries.push({
      name: spec.name,
      liveUntilLedgerSeq: found.liveUntilLedgerSeq,
      remainingLedgers: found.liveUntilLedgerSeq - latest.sequence,
    })
    keysByStatusName.set(spec.name, spec.key)
  }

  if (entries.length === 0) {
    throw new Error('no monitored contract entries found with a live-until ledger')
  }
  if (missing.length > 0) {
    log(`[fibber] ttl keeper: no TTL exposed for: ${missing.join(', ')}`)
  }

  const minRemainingLedgers = Math.min(...entries.map((entry) => entry.remainingLedgers))
  const base: Omit<TtlCheckResult, 'extended'> = {
    checkedAtLedger: latest.sequence,
    entries,
    missing,
    minRemainingLedgers,
    thresholdLedgers: threshold,
  }

  if (!needsExtension(minRemainingLedgers, threshold)) {
    log(
      `[fibber] ttl keeper: ok — nearest expiry is ${minRemainingLedgers} ledgers away (~${(minRemainingLedgers * 5 / 86400).toFixed(1)} days)`,
    )
    return { ...base, extended: false }
  }

  log(
    `[fibber] ttl keeper: nearest expiry is ${minRemainingLedgers} ledgers away, under the ${threshold}-ledger threshold — extending ${entries.length} entries to ${extendTo} ledgers`,
  )

  const signer = Keypair.fromSecret(cfg.agentSecret)
  const account = await rpc.getAccount(signer.publicKey())
  const data = new SorobanDataBuilder()
    .setReadOnly([...keysByStatusName.values()])
    .build()
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: cfg.passphrase })
    .addOperation(Operation.extendFootprintTtl({ extendTo }))
    .setSorobanData(data)
    .setTimeout(60)
    .build()

  let prepared
  try {
    prepared = await rpc.prepareTransaction(tx)
  } catch (error) {
    throw new Error(`preparing the TTL extension failed: ${describeError(error)}`)
  }
  prepared.sign(signer)

  const sent = await rpc.sendTransaction(prepared)
  if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER' || !sent.hash) {
    throw new Error(`the network rejected the TTL extension (${sent.status})`)
  }

  const done = await rpc.pollTransaction(sent.hash, { attempts: 20 })
  if (done.status !== 'SUCCESS') {
    throw new Error(`the TTL extension ${sent.hash} ended with status ${String(done.status)}`)
  }
  log(`[fibber] ttl keeper: extended ${entries.length} entries — tx ${sent.hash} (${String(done.status)})`)
  return { ...base, extended: true, txHash: sent.hash, txStatus: String(done.status) }
}

/**
 * Arms the keeper when `enabled` is true; returns `null` otherwise (local dev,
 * tests). The first check fires immediately, then every `intervalMs`. A check
 * never overlaps itself, and a failure is logged, never thrown: an RPC hiccup
 * must not take the demo server down, and the next hourly pass retries.
 */
export function startTtlKeeper(
  cfg: Config,
  rpc: TtlKeeperRpc,
  options: TtlKeeperOptions = {},
): TtlKeeper | null {
  if (!options.enabled) return null

  const intervalMs = options.intervalMs ?? TTL_KEEPER_INTERVAL_MS
  const log = options.log ?? console.log
  const runCheck =
    options.runCheck ??
    (() =>
      runTtlCheck(cfg, rpc, {
        thresholdLedgers: options.thresholdLedgers,
        extendToLedgers: options.extendToLedgers,
        log,
      }))

  let inFlight = false
  const tick = (): void => {
    if (inFlight) return
    inFlight = true
    void Promise.resolve()
      .then(runCheck)
      .catch((error: unknown) => {
        log(`[fibber] ttl keeper check failed: ${describeError(error)}`)
      })
      .finally(() => {
        inFlight = false
      })
  }

  const timer = setInterval(tick, intervalMs)
  timer.unref()
  tick()
  return { stop: () => clearInterval(timer) }
}
