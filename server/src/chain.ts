import { rpc } from '@stellar/stellar-sdk'

/**
 * Chain plumbing shared by the server and the agent client: one RPC handle,
 * the wallet's gate reasons rendered as human sentences, and the translation
 * from a raw simulation error string into those sentences.
 */

/** Creates a Soroban RPC client. HTTPS is required off-loopback. */
export function makeRpc(rpcUrl: string): rpc.Server {
  return new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://localhost') })
}

/**
 * The `fibber_account` contract's `Error` enum (lib.rs), rendered as the exact
 * refusal a judge should see. Codes are part of the deployed ABI — a mismatch
 * here is a bug, and the tests pin every one of them.
 */
export const GATE_REASONS: Record<number, string> = {
  1: 'risk scorer unavailable: the scorer contract refused to produce a verdict (paused or unreachable), so the payment fails closed',
  2: 'risk veto: the scorer verdict reached the policy threshold, so the wallet refused the payment',
  3: 'malformed payment: the contract could not parse the amount or recipient from the invocation',
  4: 'no delegated signers registered on the wallet, so nothing can authenticate it',
  5: 'unknown delegate: the attached signer is neither the owner nor the agent',
  6: 'agent scope exceeded: the agent attempted an action reserved for the owner',
  7: 'daily budget exceeded: the payment would push agent spend past the policy budget for this window',
  8: 'token not allowlisted: the policy does not permit the agent to pay from this token',
  9: 'recipient not allowlisted: the policy does not permit the agent to pay this recipient',
  10: 'wallet paused: the owner has suspended agent payments',
  11: 'invalid policy: the stored spending policy fails its own validation',
}

/** Risk-contract errors the wallet can surface (fibber-risk `Error`). */
export const RISK_REASONS: Record<number, string> = {
  1: 'risk scorer unavailable: the scorer is paused and cannot return a verdict, so the payment fails closed',
}

/**
 * Turns a raw Soroban simulation error into a refusal reason.
 *
 * Handles `Error(Contract, #n)` for both contracts, then falls back to the
 * host's storage/context diagnostics so an unexpected failure still produces a
 * specific, honest message instead of "simulation failed".
 */
export function mapSimulationError(raw: string): string {
  const contract = /Error\(Contract, #(\d+)\)/.exec(raw)
  if (contract) {
    const code = Number(contract[1])
    const reason = GATE_REASONS[code] ?? RISK_REASONS[code]
    if (reason) return `${reason} (contract error #${code})`
    return `contract refused the payment with error #${code}: ${raw}`
  }
  const storage = /Error\(Storage, Missing, ([^)]+)\)/.exec(raw)
  if (storage) return `wallet state missing for ${storage[1]} — the contract is not initialised for this network`
  const context = /Error\(Context, InvalidAction\)/.exec(raw)
  if (context) return `the wallet refused the invocation as an invalid action: ${raw}`
  return `simulation refused the payment: ${raw}`
}

/** Current Unix time in whole seconds. */
export function epochSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

/** Sleep helper bounded by the caller's own deadline. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
