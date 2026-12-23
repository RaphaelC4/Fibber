import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { rpc } from '@stellar/stellar-sdk'
import type { Config } from './config.js'
import { adminInvoke, scorerAdminInvoke } from './admin.js'
import { chargeResource, type ChargeResult } from './agent.js'
import { policyScVal, readPolicyFile, type PolicyJson } from './policy.js'
import { viewCall, walletPaused } from './views.js'

/**
 * The full-demo arc: one click plays the whole story and resets itself.
 *
 *   fresh window → 4 payments settle → risk veto → over budget →
 *   scorer paused (fail-closed) → wallet paused → reset
 *
 * Every step is an on-ledger action (or a real MPP charge) executed by the
 * server with the same keys the CLI uses — nothing here is simulated in
 * application code. Each payment's outcome is checked against what the
 * contract *must* have answered; a mismatch stops the arc with the truth on
 * screen instead of carrying on with wrong assumptions.
 *
 * ## Why the first payment runs under a 1-second window
 *
 * The wallet's spend record is only pruned by the *next* payment's write, and
 * `set_policy` does not clear it — so a second arc run inside the window would
 * start with the previous run's spend and refuse payments 2+ as over-budget.
 * The arc therefore installs a 1-second window for payment 1: its budget check
 * sees every older entry as expired, passes, and the successful write prunes
 * them for good. The demo policy (5-minute window) is restored immediately
 * after. No contract change, two extra owner transactions, and the button
 * works back-to-back forever.
 */

/** One line of the NDJSON stream the `/api/demo` route renders. */
export interface ArcStep {
  /** 1-based position in the run. */
  n: number
  kind: 'setup' | 'paid' | 'refused' | 'reset' | 'error'
  label: string
  outcome: 'PAID' | 'REFUSED' | 'APPLIED' | 'FAILED'
  /** Exact contract reason, for refusals and failures. */
  reason?: string
  /** Scorer verdict read before the attempt (`null` = scorer paused). */
  score?: number | null
  reasons?: string[]
  /** Transaction hash when there is one. */
  tx?: string
}

/** What a payment in the arc must do for the choreography to hold. */
export type Expectation = { paid: true } | { paid: false; code: number }

/**
 * Did the chain answer what the arc claimed it would?
 *
 * Paid steps must settle; refused steps must carry the wallet's exact
 * contract error code in the reason — a refusal for some *other* reason
 * (an RPC hiccup, a policy left dirty by a crashed run) does not count,
 * because the next steps depend on this one's state changes.
 */
export function matchesExpectation(result: ChargeResult, expected: Expectation): boolean {
  if (expected.paid) return result.paid
  return !result.paid && (result.reason ?? '').includes(`contract error #${expected.code}`)
}

function paymentStep(n: number, label: string, result: ChargeResult): ArcStep {
  const verdict = result.context?.verdict ?? null
  const score = verdict ? verdict.score : null
  const reasons = verdict ? verdict.reasons : undefined
  if (result.paid)
    return { n, kind: 'paid', label, outcome: 'PAID', score, reasons, tx: result.txHash }
  return { n, kind: 'refused', label, outcome: 'REFUSED', reason: result.reason, score, reasons }
}

async function scorerPaused(cfg: Config, server: rpc.Server): Promise<boolean> {
  const value = await viewCall(cfg, server, cfg.scorer, 'is_paused', [])
  return value.type === 'scvBool' && value.b
}

/** Thrown when a step did not match expectations: stop, show it, reset. */
class ArcAbort extends Error {
  override readonly name = 'ArcAbort'
}

/**
 * Runs the arc, yielding one step at a time.
 *
 * Always resets (wallet unpaused, scorer unpaused, demo policy restored) —
 * on success, on failure, and when the consumer stops early (client
 * disconnect), so a crashed run cannot leave the shared demo wedged.
 */
export async function* runFullDemo(
  cfg: Config,
  server: rpc.Server,
  ownerSecret: string,
): AsyncGenerator<ArcStep> {
  const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts')
  const demo = readPolicyFile(path.join(scriptsDir, 'policy-demo.json'))
  const tight = readPolicyFile(path.join(scriptsDir, 'policy-tight.json'))
  const fresh: PolicyJson = { ...demo, window_secs: 1 }

  const paidUrl = `http://127.0.0.1:${cfg.port}/api/paid`
  let n = 0
  const next = (step: Omit<ArcStep, 'n'>): ArcStep => ({ n: ++n, ...step })

  const applyPolicy = async (policy: PolicyJson, label: string): Promise<ArcStep> => {
    const r = await adminInvoke(cfg, server, ownerSecret, { fn: 'set_policy', args: [policyScVal(policy)] })
    if (r.status !== 'SUCCESS') throw new ArcAbort(`${label}: set_policy ended as ${r.status}`)
    return next({ kind: 'setup', label, outcome: 'APPLIED', tx: r.hash })
  }

  const applyScorer = async (fn: 'pause' | 'unpause', label: string): Promise<ArcStep> => {
    const r = await scorerAdminInvoke(cfg, server, ownerSecret, fn)
    if (r.status !== 'SUCCESS') throw new ArcAbort(`${label}: scorer ${fn} ended as ${r.status}`)
    return next({ kind: 'setup', label, outcome: 'APPLIED', tx: r.hash })
  }

  const pay = async (label: string, expected: Expectation): Promise<{ step: ArcStep; ok: boolean }> => {
    const result = await chargeResource(cfg, server, paidUrl)
    const step = paymentStep(++n, label, result)
    return { step, ok: matchesExpectation(result, expected) }
  }

  const expect = async (label: string, expected: Expectation): Promise<ArcStep> => {
    const { step, ok } = await pay(label, expected)
    if (!ok)
      throw new ArcAbort(
        `${label}: expected ${expected.paid ? 'a settled payment' : `contract error #${expected.code}`}, got: ${step.reason ?? step.outcome}`,
      )
    return step
  }

  // Reset exactly once, best-effort, never throws — it runs from the normal
  // path, the error path, and the disconnect path (finally).
  let resetDone = false
  const doReset = async (): Promise<ArcStep | null> => {
    if (resetDone) return null
    resetDone = true
    const notes: string[] = []
    try {
      if (await walletPaused(cfg, server)) {
        const r = await adminInvoke(cfg, server, ownerSecret, { fn: 'unpause', args: [] })
        if (r.status !== 'SUCCESS') throw new ArcAbort(`reset: wallet unpause ended as ${r.status}`)
        notes.push('wallet unpaused')
      }
      if (await scorerPaused(cfg, server)) {
        const r = await scorerAdminInvoke(cfg, server, ownerSecret, 'unpause')
        if (r.status !== 'SUCCESS') throw new ArcAbort(`reset: scorer unpause ended as ${r.status}`)
        notes.push('scorer unpaused')
      }
      const r = await adminInvoke(cfg, server, ownerSecret, { fn: 'set_policy', args: [policyScVal(demo)] })
      if (r.status !== 'SUCCESS') throw new ArcAbort(`reset: set_policy ended as ${r.status}`)
      notes.push(`policy restored (${demo.window_secs}s window)`)
      return next({
        kind: 'reset',
        label: 'reset — the demo is ready to run again',
        outcome: 'APPLIED',
        reason: notes.join(' · '),
        tx: r.hash,
      })
    } catch (error) {
      return next({
        kind: 'reset',
        label: 'reset incomplete — state may be dirty',
        outcome: 'FAILED',
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  try {
    // 0. Known state: a previous run (or a stranger's click) may have left
    //    the scorer or the wallet paused.
    if (await scorerPaused(cfg, server)) yield await applyScorer('unpause', 'scorer unpaused (left by an earlier run)')
    if (await walletPaused(cfg, server))
      yield next({
        kind: 'setup',
        label: 'wallet unpaused (left by an earlier run)',
        outcome: 'APPLIED',
        tx: (await adminInvoke(cfg, server, ownerSecret, { fn: 'unpause', args: [] })).hash,
      })

    // 1. Fresh window: payment 1 runs under a 1-second policy so the spend
    //    record prunes, then the demo policy comes back.
    yield await applyPolicy(fresh, 'fresh window — 1s policy so the spend record prunes')
    yield await expect('payment 1 of 4', { paid: true })
    yield await applyPolicy(demo, `demo policy restored (${demo.window_secs}s rolling window)`)

    // 2–4. The agent pays; velocity builds (S3 fires from payment 3 on).
    yield await expect('payment 2 of 4', { paid: true })
    yield await expect('payment 3 of 4', { paid: true })
    yield await expect('payment 4 of 4', { paid: true })

    // 5. Remaining budget is 1× the price: S2 + S3 + S4 = 80 ≥ 50 (live
    //    policy threshold) → veto.
    yield await expect('payment 5 → risk veto', { paid: false, code: 2 })

    // 6. Budget below what is already spent → the cheap local check refuses
    //    first (contract error #7, even though the scorer would veto too).
    yield await applyPolicy(tight, 'tight policy — budget below what is already spent')
    yield await expect('payment → over budget', { paid: false, code: 7 })

    // 7. Scorer paused → fail-closed (contract error #1), no verdict to show.
    yield await applyPolicy(demo, 'demo policy restored')
    yield await applyScorer('pause', 'scorer paused by owner')
    yield await expect('payment → scorer paused', { paid: false, code: 1 })

    // 8. Wallet paused → every payment stops (contract error #10).
    yield await applyScorer('unpause', 'scorer unpaused')
    yield next({
      kind: 'setup',
      label: 'wallet paused by owner',
      outcome: 'APPLIED',
      tx: (await adminInvoke(cfg, server, ownerSecret, { fn: 'pause', args: [] })).hash,
    })
    yield await expect('payment → wallet paused', { paid: false, code: 10 })

    // Done: restore the starting state for the next judge.
    const reset = await doReset()
    if (reset) yield reset
  } catch (error) {
    // Server-side record: the stream only carries the message, so the stack
    // (which names the exact call that failed) lands in the server log.
    console.error('[fibber/arc] stopped:', error)
    yield next({
      kind: 'error',
      label: 'arc stopped — the step above did not match the contract',
      outcome: 'FAILED',
      reason: error instanceof Error ? error.message : String(error),
    })
    const reset = await doReset()
    if (reset) yield reset
  } finally {
    // Consumer stopped early (client disconnect): reset without yielding.
    await doReset()
  }
}
