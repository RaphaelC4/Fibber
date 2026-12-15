import {
  Account,
  Address,
  BASE_FEE,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToBigInt,
  xdr,
} from '@stellar/stellar-sdk'
import type { Config } from './config.js'
import { mapSimulationFailure } from './chain.js'

/**
 * Read-only contract views.
 *
 * The demo shows its work: before paying, the agent reads the wallet's policy
 * and asks the scorer for the verdict it *would* reach, so the UI can display
 * the computation next to the payment it authorises. These calls are
 * simulations — they change nothing.
 */

/** The wallet's owner-set spending policy, as stored by `get_policy()`. */
export interface PolicyView {
  /** Max units the agent may move inside one window. */
  dailyBudget: bigint
  /** Rolling window length in seconds. */
  windowSecs: number
  /** Tokens the agent may pay from. */
  tokenAllowlist: string[]
  /** Recipients the agent may pay. */
  recipientAllowlist: string[]
  /** A scorer verdict at or above this value vetoes the payment. */
  riskThreshold: number
}

/** A scorer verdict: 0–100 plus the signal symbols that fired. */
export interface VerdictView {
  score: number
  reasons: string[]
}

/** Reads one field out of a contract struct (an `ScVal` map keyed by symbol). */
function field(map: xdr.ScVal, key: string): xdr.ScVal {
  if (map.type !== 'scvMap' || !map.map)
    throw new Error(`[fibber/views] expected a struct map, got ${map.type}`)
  const entry = map.map.find((e) => e.key.type === 'scvSymbol' && e.key.sym.toString() === key)
  if (!entry) throw new Error(`[fibber/views] struct has no field "${key}"`)
  return entry.val
}

/** Decodes an `Option<Address>`: `scvVoid` is `None`. */
function optionalAddress(value: xdr.ScVal): string | undefined {
  if (value.type === 'scvVoid') return undefined
  return Address.fromScVal(value).toString()
}

/**
 * Simulates a no-auth contract call and returns its `retval`.
 *
 * Uses the funded agent account as the transaction source so the simulation
 * runs against real ledger state; nothing is signed or submitted.
 */
export async function viewCall(
  cfg: Config,
  server: rpc.Server,
  contract: string,
  fn: string,
  args: xdr.ScVal[],
): Promise<xdr.ScVal> {
  const source = await server.getAccount(cfg.agentPublic)
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: cfg.passphrase })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args }))
    .setTimeout(0)
    .build()

  const sim = await server.simulateTransaction(tx)
  if (!rpc.Api.isSimulationSuccess(sim)) {
    const raw = rpc.Api.isSimulationError(sim) ? sim.error : 'simulation returned no result'
    throw new Error(`[fibber/views] ${contract}.${fn} failed: ${mapSimulationFailure(raw, sim, cfg.wallet)}`)
  }
  const retval = sim.result?.retval
  if (!retval) throw new Error(`[fibber/views] ${contract}.${fn} returned no value`)
  return retval
}

/** Reads the wallet's spending policy. */
export async function getPolicy(cfg: Config, server: rpc.Server): Promise<PolicyView> {
  const value = await viewCall(cfg, server, cfg.wallet, 'get_policy', [])
  const tokens = field(value, 'token_allowlist')
  const recipients = field(value, 'recipient_allowlist')
  const addresses = (scval: xdr.ScVal): string[] =>
    scval.type === 'scvVec' && scval.vec ? scval.vec.map((item) => Address.fromScVal(item).toString()) : []

  return {
    dailyBudget: scValToBigInt(field(value, 'daily_budget')),
    windowSecs: Number(scValToBigInt(field(value, 'window_secs'))),
    tokenAllowlist: addresses(tokens),
    recipientAllowlist: addresses(recipients),
    riskThreshold: Number(scValToBigInt(field(value, 'risk_threshold'))),
  }
}

/** Units the agent has already spent inside the live policy window. */
export async function spentInWindow(cfg: Config, server: rpc.Server): Promise<bigint> {
  return scValToBigInt(await viewCall(cfg, server, cfg.wallet, 'spent_in_window', []))
}

/** Whether the owner has paused agent payments. */
export async function walletPaused(cfg: Config, server: rpc.Server): Promise<boolean> {
  const value = await viewCall(cfg, server, cfg.wallet, 'is_paused', [])
  return value.type === 'scvBool' && value.b
}

/** The scorer's weights, shown alongside the verdict. */
export async function getWeights(
  cfg: Config,
  server: rpc.Server,
): Promise<{ s1: number; s2: number; s3: number; s4: number }> {
  const value = await viewCall(cfg, server, cfg.scorer, 'get_weights', [])
  const num = (key: string): number => Number(scValToBigInt(field(value, key)))
  return { s1: num('s1'), s2: num('s2'), s3: num('s3'), s4: num('s4') }
}

/**
 * The verdict the scorer would reach for this payment right now.
 *
 * Returns `null` when the scorer is paused: the wallet maps that to
 * `ScorerUnavailable` and fails closed, so "no verdict" is itself the answer
 * the demo must show.
 */
export async function previewVerdict(
  cfg: Config,
  server: rpc.Server,
  payment: { amount: bigint; recipient: string | undefined; remaining: bigint; windowSecs: number },
): Promise<VerdictView | null> {
  const args = [
    nativeToScVal(payment.amount, { type: 'i128' }),
    payment.recipient ? Address.fromString(payment.recipient).toScVal() : xdr.ScVal.scvVoid(),
    nativeToScVal(payment.remaining, { type: 'i128' }),
    nativeToScVal(payment.windowSecs, { type: 'u32' }),
  ]
  let value: xdr.ScVal
  try {
    value = await viewCall(cfg, server, cfg.scorer, 'preview', args)
  } catch (error) {
    // `preview` returns `Err(Paused)` when the scorer is paused; the wallet
    // turns that into ScorerUnavailable, so report "no verdict" rather than
    // pretending a score exists.
    if (/contract error #1\b|scorer is paused/i.test(String(error))) return null
    throw error
  }
  const reasons = field(value, 'reasons')
  return {
    score: Number(scValToBigInt(field(value, 'score'))),
    reasons:
      reasons.type === 'scvVec' && reasons.vec
        ? reasons.vec.map((item) => (item.type === 'scvSymbol' ? item.sym.toString() : String(item.type)))
        : [],
  }
}

/** How much budget the agent still has in the current window. */
export async function remainingBudget(cfg: Config, server: rpc.Server): Promise<bigint> {
  const policy = await getPolicy(cfg, server)
  const spent = await spentInWindow(cfg, server)
  const remaining = policy.dailyBudget - spent
  return remaining > 0n ? remaining : 0n
}

/** Exposed for tests: the raw `Option<Address>` decoder. */
export const __internals = { field, optionalAddress }
