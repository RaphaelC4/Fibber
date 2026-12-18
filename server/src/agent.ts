import {
  Address,
  BASE_FEE,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from '@stellar/stellar-sdk'
import { Challenge, Credential, Receipt } from 'mppx'
import type { Config } from './config.js'
import { epochSeconds, mapSimulationFailure } from './chain.js'
import { networkName, toBaseUnits } from './descriptor.js'
import { buildAgentAuthEntry, randomNonce } from './authentry.js'
import type { PolicyView, VerdictView } from './views.js'
import { getPolicy, getWeights, previewVerdict, spentInWindow } from './views.js'

/**
 * The agent side of the rail.
 *
 * The agent holds one key and can do exactly one thing with it: authorize a
 * single SEP-41 `transfer` from the wallet to the configured merchant, for an
 * amount the route asked for, inside the challenge's lifetime. It never holds
 * the wallet's key — it cannot, the wallet is a contract — and it never builds
 * an invocation the server did not price.
 *
 * The order below is deliberate: re-check the terms, read the policy and the
 * verdict so the caller can show them, *then* sign, then let the server's
 * enforce-mode simulation decide whether the contract actually allows it.
 */

/** Client-side refusal, raised before anything is sent to the server. */
export class AgentRefusal extends Error {
  override readonly name = 'AgentRefusal'
}

/** The state the demo displays next to a payment. */
export interface ChargeContext {
  policy: PolicyView
  spent: bigint
  remaining: bigint
  /** The scorer's verdict for this payment, or `null` when it is paused. */
  verdict: VerdictView | null
  weights: { s1: number; s2: number; s3: number; s4: number }
}

/** Outcome of one charge attempt. */
export interface ChargeResult {
  paid: boolean
  /** HTTP status, or `0` when the agent refused before making a request. */
  status: number
  /** Exact reason the payment did not happen, in judge-facing words. */
  reason?: string
  /** RFC 9457 problem returned by the server, when there is one. */
  problem?: Record<string, unknown>
  receipt?: Receipt.Receipt
  /** Context read before the attempt, for display. */
  context?: ChargeContext
  /** Transaction hash from the receipt, when the payment settled. */
  txHash?: string
}

function refuse(message: string): never {
  throw new AgentRefusal(message)
}

/** Re-checks the challenge's terms against this deployment before signing. */
export function assertTerms(cfg: Config, challenge: Challenge.Challenge): { amount: bigint; expiresSeconds: number } {
  const request = challenge.request as { amount?: unknown; currency?: unknown; recipient?: unknown }
  if (!challenge.expires) refuse('challenge carries no expiry: a payment without a deadline could be replayed')

  const expiresSeconds = Math.floor(new Date(challenge.expires).getTime() / 1000)
  if (!Number.isFinite(expiresSeconds)) refuse(`challenge expiry "${challenge.expires}" is unreadable`)
  if (expiresSeconds - epochSeconds() < 10)
    refuse(`challenge expires in ${expiresSeconds - epochSeconds()}s: too late to build and simulate a payment`)

  if (request.currency !== cfg.usdc)
    refuse(`challenge is for token ${String(request.currency)} but this agent only pays in ${cfg.usdc}`)
  if (request.recipient !== cfg.recipient)
    refuse(`challenge pays ${String(request.recipient)} but this agent only pays ${cfg.recipient}`)

  let amount: bigint
  try {
    amount = BigInt(String(request.amount))
  } catch {
    refuse(`challenge amount "${String(request.amount)}" is not an integer number of base units`)
  }
  if (amount <= 0n) refuse(`challenge amount must be positive, got ${amount}`)

  // The agent enforces its own cap before it signs anything, independently of
  // the contract's budget check. Two gates, not one.
  const cap = BigInt(toBaseUnits(cfg.agentMax, cfg.decimals))
  if (amount > cap)
    refuse(
      `payment of ${amount} base units exceeds this agent's per-payment cap of ${cap} base units (${cfg.agentMax} display): the agent refuses to sign`,
    )

  return { amount, expiresSeconds }
}

/** Reads the policy, the spend so far, and the verdict the gate would reach. */
export async function readChargeContext(
  cfg: Config,
  server: rpc.Server,
  payment: { amount: bigint; recipient: string },
): Promise<ChargeContext> {
  const policy = await getPolicy(cfg, server)
  const spent = await spentInWindow(cfg, server)
  const remaining = policy.dailyBudget > spent ? policy.dailyBudget - spent : 0n
  const [verdict, weights] = await Promise.all([
    previewVerdict(cfg, server, {
      amount: payment.amount,
      recipient: payment.recipient,
      remaining,
      windowSecs: policy.windowSecs,
    }),
    getWeights(cfg, server),
  ])
  return { policy, spent, remaining, verdict, weights }
}

/**
 * Builds, signs and returns the `Payment` credential for one challenge.
 *
 * The envelope is assembled from a simulation so it carries the resource fee
 * and footprint the network requires, then signed by the agent — the only key
 * this process ever touches.
 */
async function createCredential(
  cfg: Config,
  server: rpc.Server,
  challenge: Challenge.Challenge,
  amount: bigint,
  expiresSeconds: number,
): Promise<string> {
  const request = challenge.request as { currency: string; recipient: string }
  const agentKeypair = Keypair.fromSecret(cfg.agentSecret)

  const [latest, account] = await Promise.all([
    server.getLatestLedger(),
    server.getAccount(cfg.agentPublic),
  ])

  // The delegate signature must outlive the challenge but not by much: it is
  // exclusive, and ledgers close roughly every 5 seconds.
  const signatureExpirationLedger =
    latest.sequence + Math.ceil((expiresSeconds - epochSeconds()) / 5) + 2

  const entry = await buildAgentAuthEntry({
    wallet: cfg.wallet,
    agent: cfg.agentPublic,
    token: request.currency,
    recipient: request.recipient,
    amount,
    nonce: randomNonce(),
    signatureExpirationLedger,
    networkPassphrase: cfg.passphrase,
    agentKeypair,
  })

  const operation = Operation.invokeContractFunction({
    contract: request.currency,
    function: 'transfer',
    args: [
      Address.fromString(cfg.wallet).toScVal(),
      Address.fromString(request.recipient).toScVal(),
      nativeToScVal(amount, { type: 'i128' }),
    ],
    auth: [entry],
  })

  const unsigned = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: cfg.passphrase,
  })
    .addOperation(operation)
    .setTimebounds(0, expiresSeconds)
    .build()

  // Fail fast, and fail here rather than at the server: an enforce-mode
  // simulation runs the wallet's gate, so a veto is visible before any
  // credential leaves this process.
  const simulation = await server.simulateTransaction(unsigned, undefined, 'enforce')
  if (!rpc.Api.isSimulationSuccess(simulation)) {
    const raw = rpc.Api.isSimulationError(simulation) ? simulation.error : 'simulation returned no result'
    refuse(`the wallet refused this payment before it was signed: ${mapSimulationFailure(raw, simulation, cfg.wallet)}`)
  }

  const prepared = rpc.assembleTransaction(unsigned, simulation).build()
  prepared.sign(agentKeypair)

  return Credential.serialize({
    challenge,
    payload: { type: 'transaction', transaction: prepared.toXdr() },
    source: `did:pkh:stellar:${networkName(cfg.passphrase)}:${cfg.wallet}`,
  })
}

/**
 * Buys one resource from `url` over the charge rail.
 *
 * Never throws for a refusal: a refused payment is a first-class outcome with
 * an exact reason, which is what the CLI and the UI need to display.
 */
export async function chargeResource(cfg: Config, server: rpc.Server, url: string): Promise<ChargeResult> {
  let challenge: Challenge.Challenge
  let amount: bigint
  let expiresSeconds: number
  let context: ChargeContext

  try {
    const offered = await fetch(url)
    if (offered.status !== 402) {
      return {
        paid: false,
        status: offered.status,
        reason: `server answered ${offered.status} instead of 402: this route is not offering a charge`,
      }
    }
    const header = offered.headers.get('WWW-Authenticate')
    if (!header) return { paid: false, status: 402, reason: '402 response carries no WWW-Authenticate challenge' }

    challenge = Challenge.deserialize(header)
    const terms = assertTerms(cfg, challenge)
    amount = terms.amount
    expiresSeconds = terms.expiresSeconds

    context = await readChargeContext(cfg, server, {
      amount,
      recipient: String((challenge.request as { recipient?: unknown }).recipient ?? cfg.recipient),
    })
  } catch (error) {
    if (error instanceof AgentRefusal) return { paid: false, status: 0, reason: error.message }
    return {
      paid: false,
      status: 0,
      reason: `could not obtain or read a challenge: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  let credential: string
  try {
    credential = await createCredential(cfg, server, challenge, amount, expiresSeconds)
  } catch (error) {
    // Log the real object with its stack: a dependency can throw a plain
    // object, and String(object) alone made failed runs undiagnosable.
    console.error('[fibber/agent] credential build failed:', error)
    if (error instanceof AgentRefusal) return { paid: false, status: 0, reason: error.message, context }
    return {
      paid: false,
      status: 0,
      reason: `could not build the payment credential: ${error instanceof Error ? error.message : String(error)}`,
      context,
    }
  }

  const paid = await fetch(url, { headers: { Authorization: credential } })
  if (paid.status === 200) {
    let receipt: Receipt.Receipt | undefined
    try {
      receipt = Receipt.fromResponse(paid)
    } catch {
      // A 200 without a parseable receipt is not a payment we can prove.
      return {
        paid: false,
        status: 200,
        reason: 'server answered 200 but sent no readable Payment-Receipt: refusing to call this paid',
        context,
      }
    }
    return { paid: true, status: 200, receipt, context, txHash: receipt.reference }
  }

  let problem: Record<string, unknown> | undefined
  let reason: string | undefined
  try {
    problem = (await paid.json()) as Record<string, unknown>
    reason = typeof problem.detail === 'string' ? problem.detail : JSON.stringify(problem)
  } catch {
    reason = `server answered ${paid.status} with an unreadable body`
  }
  return { paid: false, status: paid.status, reason, problem, context }
}

/** Exposed so tests can exercise the term re-check without the network. */
export const __internals = { assertTerms }
