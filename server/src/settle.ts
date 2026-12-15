import { Errors, Receipt, Store } from 'mppx'
import { Address, StrKey, Transaction, rpc, scValToBigInt, xdr } from '@stellar/stellar-sdk'
import type { Config } from './config.js'
import { epochSeconds, mapSimulationFailure, sleep } from './chain.js'
import { networkName } from './descriptor.js'
import type { ExpectedTransfer, TransferInfo } from './verify.js'
import { inspectTransaction, parseEnvelope, refuse } from './verify.js'

/**
 * The two-phase settlement path.
 *
 * `checkCredential` is the *gate*: it re-runs the static inspection and then
 * simulates the transaction in **enforce** auth mode, which makes the host
 * verify the delegate signature and execute the wallet's `__check_auth` —
 * policy, budget, allowlists and the risk scorer — before anything is
 * broadcast. A veto therefore surfaces here, as a 402 whose `detail` names the
 * exact contract error, instead of as a failed transaction after funds were
 * (not) moved.
 *
 * `settle` is the *record*: it claims the challenge and transaction hash with
 * an atomic compare-and-set, broadcasts the already-signed envelope unchanged,
 * and polls to a terminal state before issuing a receipt. Accepted is never
 * treated as paid.
 */

/** Key namespace for the replay-protection claims this server owns. */
const STORE_PREFIX = 'fibber:charge'

/** Poll cadence while waiting for the transaction to reach a terminal state. */
const POLL_DELAY_MS = 1_000

/**
 * A settlement that failed or whose outcome is unknown after the credential
 * passed verification (broadcast rejected, RPC unreachable, confirmation timed
 * out). Answers 500 rather than 402: the payment may still land on-chain, so
 * the client must not read it as a rejected credential and pay again.
 */
export class SettlementError extends Errors.PaymentError {
  override readonly name = 'SettlementError'
  override readonly status = 500
  override readonly type: string = 'https://paymentauth.org/problems/internal-payment-error'
  override readonly title: string = 'Internal Payment Error'

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message, { details })
  }

  override toProblemDetails(challengeId?: string): Errors.PaymentError.ProblemDetails {
    const base = new Errors.InternalPaymentError({ cause: this }).toProblemDetails(challengeId)
    // Keep our curated message: it is written for the operator, contains no
    // stack traces, and is the difference between a debuggable demo and a
    // generic 500.
    return { ...base, detail: this.message }
  }
}

/** The route's fixed expectations, derived from the challenge's request. */
export function expectedTransfer(
  cfg: Config,
  request: { amount: string; currency: string; recipient: string },
  challengeExpiresSeconds: number | undefined,
): ExpectedTransfer {
  if (request.currency !== cfg.usdc)
    return refuse(`charge is for token ${request.currency} but this route only sells for ${cfg.usdc}`)
  if (request.recipient !== cfg.recipient)
    return refuse(
      `charge pays ${request.recipient} but this route only pays the configured merchant ${cfg.recipient}`,
    )
  let amount: bigint
  try {
    amount = BigInt(request.amount)
  } catch {
    return refuse(`charge amount "${request.amount}" is not an integer number of base units`)
  }
  if (amount <= 0n) return refuse(`charge amount must be positive, got ${request.amount} base units`)

  return {
    wallet: cfg.wallet,
    agent: cfg.agentPublic,
    recipient: cfg.recipient,
    currency: cfg.usdc,
    amount,
    networkPassphrase: cfg.passphrase,
    networkName: networkName(cfg.passphrase),
    nowSeconds: epochSeconds(),
    challengeExpiresSeconds,
  }
}

/** Challenge expiry in epoch seconds, or `undefined` when the challenge has none. */
export function challengeExpirySeconds(expires: string | undefined): number | undefined {
  if (!expires) return undefined
  const ms = new Date(expires).getTime()
  if (!Number.isFinite(ms)) return refuse(`challenge expiry "${expires}" is not a readable timestamp`)
  return Math.floor(ms / 1000)
}

/**
 * Requires the simulation to have emitted exactly one SEP-41 `transfer` event
 * matching the issued charge, and emitted from the expected token contract.
 *
 * The operation's arguments say what was *asked* for; the event says what the
 * token actually *did*. Both must agree, or the credential is refused.
 */
export function checkTransferEvents(
  events: xdr.DiagnosticEvent[] | undefined,
  expected: ExpectedTransfer,
): void {
  if (!events || events.length === 0)
    return refuse(
      'simulation produced no contract events: the transfer did not execute, so there is nothing to settle',
    )

  const transfers: Array<{ from: string; to: string; amount: bigint; contract: string }> = []
  for (const diagnostic of events) {
    const contractEvent = diagnostic.event
    // Only contract events carry token activity; skip system and diagnostic.
    if (contractEvent.type.name !== 'contract') continue
    const body = contractEvent.body.v0
    const topics = body.topics
    if (topics.length < 3) continue
    const topicName = topics[0].type === 'scvSymbol' ? topics[0].sym.toString() : undefined
    if (topicName !== 'transfer') continue
    let from: string, to: string, amount: bigint
    try {
      from = Address.fromScVal(topics[1]).toString()
      to = Address.fromScVal(topics[2]).toString()
      amount = scValToBigInt(body.data)
    } catch {
      continue
    }
    const contract = contractEvent.contractId ? StrKey.encodeContract(contractEvent.contractId.toBytes()) : ''
    transfers.push({ from, to, amount, contract })
  }

  if (transfers.length !== 1)
    return refuse(
      `simulation emitted ${transfers.length} transfer events, expected exactly 1: refusing to settle a payment whose on-chain effect is ambiguous`,
      { transferEvents: transfers.length },
    )

  const [event] = transfers
  if (event.contract !== expected.currency)
    return refuse(`transfer event came from token ${event.contract}, not the charged token ${expected.currency}`)
  if (event.from !== expected.wallet || event.to !== expected.recipient)
    return refuse(
      `transfer event moved funds ${event.from} → ${event.to}, not ${expected.wallet} → ${expected.recipient}`,
    )
  if (event.amount !== expected.amount)
    return refuse(
      `transfer event moved ${event.amount} base units, not the charged ${expected.amount}`,
      { amount: event.amount.toString(), expected: expected.amount.toString() },
    )
}

/**
 * Runs the static inspection and the enforce-mode simulation for one
 * credential. Pure with respect to chain state: simulation commits nothing.
 *
 * @throws a `VerificationFailedError` (402) with the exact refusal reason.
 */
export async function checkCredential(
  cfg: Config,
  server: rpc.Server,
  credential: { challenge: { expires?: string | undefined; request: unknown }; payload: { transaction: string } },
): Promise<{ tx: Transaction; info: TransferInfo }> {
  const request = credential.challenge.request as {
    amount: string
    currency: string
    recipient: string
  }
  if (!request || typeof request.amount !== 'string')
    return refuse('challenge request is missing its amount: refusing to price this credential')

  const expected = expectedTransfer(cfg, request, challengeExpirySeconds(credential.challenge.expires))

  let tx: Transaction
  try {
    tx = parseEnvelope(credential.payload.transaction, cfg.passphrase)
  } catch (error) {
    if (error instanceof Errors.PaymentError) throw error
    return refuse('credential payload could not be decoded', {
      decodeError: error instanceof Error ? error.message : String(error),
    })
  }

  const info = inspectTransaction(tx, expected)

  // Enforce mode is the whole point: the host verifies the CAP-71 delegate
  // signature and runs the wallet's `__check_auth`, so the policy gate and the
  // risk scorer execute here — before any broadcast.
  const sim = await server.simulateTransaction(tx, undefined, 'enforce')
  if (!rpc.Api.isSimulationSuccess(sim)) {
    const raw = rpc.Api.isSimulationError(sim) ? sim.error : 'simulation returned no result'
    return refuse(mapSimulationFailure(raw, sim, cfg.wallet), { simulationError: raw })
  }
  checkTransferEvents(sim.events, expected)

  return { tx, info }
}

/** Terminal outcomes we can distinguish while polling. */
type TerminalStatus = 'SUCCESS' | 'FAILED' | 'NOT_FOUND' | 'EXPIRED'

/**
 * Polls until the transaction reaches a terminal state or its `timeBounds`
 * deadline passes. `NOT_FOUND` before the deadline is not terminal — the
 * transaction is still in the mempool.
 */
async function pollUntilTerminal(
  server: rpc.Server,
  hash: string,
  maxTime: number,
): Promise<TerminalStatus> {
  while (epochSeconds() < maxTime) {
    let response: rpc.Api.GetTransactionResponse
    try {
      response = await server.getTransaction(hash)
    } catch {
      // A transient RPC failure must not be read as a failure of the payment.
      await sleep(POLL_DELAY_MS)
      continue
    }
    if (response.status === 'SUCCESS' || response.status === 'FAILED') return response.status
    await sleep(POLL_DELAY_MS)
  }
  return 'EXPIRED'
}

export interface SettleParams {
  cfg: Config
  server: rpc.Server
  store: Store.AtomicStore
  /** Challenge id, claimed exactly once per server process. */
  challengeId: string
  tx: Transaction
  info: TransferInfo
}

/**
 * Claims, broadcasts, waits, and receipts.
 *
 * Both claims are taken with an atomic compare-and-set and are never released:
 * a challenge is single-use even when settlement fails, so a retry always
 * starts from a freshly issued challenge rather than reusing a credential that
 * may already have moved funds. Only a transaction that reaches `SUCCESS`
 * produces a receipt.
 */
export async function settle(params: SettleParams): Promise<Receipt.Receipt> {
  const { cfg, server, store, challengeId, tx, info } = params

  const challengeKey = `${STORE_PREFIX}:challenge:${challengeId}`
  const challengeClaim = await store.update(challengeKey, (current) =>
    current
      ? { op: 'noop', result: 'replay' as const }
      : {
          op: 'set',
          value: { state: 'pending', claimedAt: new Date().toISOString() },
          result: 'claimed' as const,
        },
  )
  if (challengeClaim === 'replay')
    throw new Errors.CredentialReplayedError({
      reason: 'this challenge has already been used to settle a payment',
    })

  const hashKey = `${STORE_PREFIX}:hash:${info.hash}`
  const hashClaim = await store.update(hashKey, (current) =>
    current
      ? { op: 'noop', result: 'replay' as const }
      : { op: 'set', value: { state: 'pending' }, result: 'claimed' as const },
  )
  if (hashClaim === 'replay')
    throw new Errors.CredentialReplayedError({
      reason: `transaction ${info.hash} has already been used to settle a payment`,
    })

  let sendResult: rpc.Api.SendTransactionResponse
  try {
    sendResult = await server.sendTransaction(tx)
  } catch (error) {
    // The request may have reached the network before failing: the payment can
    // still land, so the claims stay taken and the client must not retry.
    throw new SettlementError(
      `settlement outcome unknown: the transaction could not be broadcast (${error instanceof Error ? error.message : String(error)}). Do not retry this payment; check ${info.hash} on-chain.`,
      { hash: info.hash, phase: 'broadcast' },
    )
  }

  if (sendResult.hash !== info.hash)
    throw new SettlementError(
      `settlement aborted: the network acknowledged a different hash (${sendResult.hash}) than the one verified (${info.hash}).`,
      { expected: info.hash, acknowledged: sendResult.hash },
    )

  // Only PENDING means the transaction entered the mempool. Anything else is a
  // synchronous rejection: nothing can reach the chain, so the claims can be
  // released for a clean retry with a new challenge.
  if (sendResult.status !== 'PENDING') {
    await store.delete(challengeKey)
    await store.delete(hashKey)
    throw new SettlementError(
      `settlement failed: the network rejected the transaction (${sendResult.status}).`,
      { hash: info.hash, status: sendResult.status },
    )
  }

  const status = await pollUntilTerminal(server, info.hash, info.maxTime)

  if (status === 'FAILED' || status === 'NOT_FOUND') {
    await store.delete(challengeKey)
    await store.delete(hashKey)
    throw new SettlementError(
      status === 'FAILED'
        ? `settlement failed: the transaction was included but failed on-chain (${info.hash}).`
        : `settlement failed: the transaction was never included before its deadline (${info.hash}).`,
      { hash: info.hash, status },
    )
  }
  if (status === 'EXPIRED')
    throw new SettlementError(
      `settlement outcome unknown: no terminal result before the transaction deadline. Check ${info.hash} on-chain before retrying.`,
      { hash: info.hash, status },
    )

  await store.put(challengeKey, { state: 'used', usedAt: new Date().toISOString() })

  return Receipt.from({
    method: 'stellar',
    reference: info.hash,
    status: 'success',
    timestamp: new Date().toISOString(),
  })
}
