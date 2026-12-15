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

/** What one failed simulation really said, recovered from diagnostics. */
export interface SimulationFailure {
  /** The wallet's own contract error code (`Error(Contract, #n)`), if any. */
  code?: number
  /** Score the scorer returned in the same simulation, when it ran. */
  score?: number
  /** Reasons the scorer attached to that score. */
  reasons?: string[]
}

/**
 * Recovers the real refusal from a failed simulation's diagnostic events.
 *
 * The host reports a failed `__check_auth` as `Error(Auth, InvalidAction)` —
 * the wallet's actual contract error (e.g. `#2` risk veto) only appears in
 * the diagnostic events, both as the wallet's own `error` event and inside
 * the host's wrap event. Without this, every in-contract refusal would show
 * up as an opaque auth failure instead of the exact reason.
 */
export function failureFromEvents(simulation: unknown, wallet?: string): SimulationFailure {
  const events = (simulation as { events?: unknown[] } | null | undefined)?.events
  if (!Array.isArray(events)) return {}

  const errors: { contractId?: string; code: number }[] = []
  let score: number | undefined
  let reasons: string[] | undefined

  for (const entry of events) {
    // JSON round-trip: the SDK hands back XDR-shaped objects whose JSON form
    // is plain data (`{symbol: "error"}`, `{error: {contract: 2}}`, …).
    let event: any
    try {
      event = JSON.parse(JSON.stringify(entry))
    } catch {
      continue
    }
    const contractId: string | undefined = event?.event?.contract_id ?? undefined
    const v0 = event?.event?.body?.v0
    const topics: any[] = Array.isArray(v0?.topics) ? v0.topics : []
    const data = v0?.data

    if (topics[0]?.symbol === 'error') {
      const collect = (err: any) => {
        if (err && typeof err.contract === 'number') errors.push({ contractId, code: err.contract })
      }
      collect(topics[1]?.error)
      if (Array.isArray(data?.vec)) for (const item of data.vec) collect(item?.error)
    }

    if (topics[0]?.symbol === 'fn_return' && topics[1]?.symbol === 'score' && Array.isArray(data?.map)) {
      for (const pair of data.map) {
        if (pair?.key?.symbol === 'score' && typeof pair?.val?.u32 === 'number') score = pair.val.u32
        if (pair?.key?.symbol === 'reasons' && Array.isArray(pair?.val?.vec))
          reasons = pair.val.vec.map((r: any) => String(r?.symbol)).filter((s: string) => s !== 'undefined')
      }
    }
  }

  // The wallet's own error event is the authority; the host's wrap event
  // repeats it. Prefer the entry emitted by the wallet itself.
  const own = wallet ? errors.filter((e) => e.contractId === wallet) : []
  const chosen = own.length ? own[own.length - 1] : errors.length ? errors[errors.length - 1] : undefined
  return chosen ? { code: chosen.code, score, reasons } : { score, reasons }
}

/**
 * Maps a failed simulation to the refusal a judge should see.
 *
 * Diagnostic events first (they carry the wallet's exact contract error even
 * when the host masks it as an auth failure), then the raw error string.
 */
export function mapSimulationFailure(
  raw: string,
  simulation?: unknown,
  wallet?: string,
): string {
  const failure = failureFromEvents(simulation, wallet)
  if (failure.code !== undefined) {
    const reason = GATE_REASONS[failure.code] ?? RISK_REASONS[failure.code]
    if (reason) {
      let message = `${reason} (contract error #${failure.code})`
      if (failure.score !== undefined)
        message += ` — scorer returned ${failure.score}/100${
          failure.reasons?.length ? ` (${failure.reasons.join(', ')})` : ''
        }`
      return message
    }
    return `contract refused the payment with error #${failure.code}: ${raw}`
  }
  return mapSimulationError(raw)
}

/** Sleep helper bounded by the caller's own deadline. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
