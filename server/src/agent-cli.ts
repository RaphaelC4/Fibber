import { loadConfig } from './config.js'
import { makeRpc } from './chain.js'
import { chargeResource } from './agent.js'

/**
 * One-command demo of the whole loop: propose → gate → execute → record.
 *
 *   npm run agent                       # pays the local server
 *   npm run agent -- <url>              # pays any charge-enabled URL
 *
 * Exit codes: 0 paid, 2 refused (with the exact reason), 1 could not run.
 */

const EXIT_PAID = 0
const EXIT_REFUSED = 2
const EXIT_ERROR = 1

function line(label: string, value: string): void {
  console.log(`  ${label.padEnd(10)} ${value}`)
}

function main(): Promise<number> {
  const cfg = loadConfig()
  const server = makeRpc(cfg.rpcUrl)
  const url = process.argv[2] ?? `http://localhost:${cfg.port}/api/paid`

  console.log('Fibber agent — Stellar testnet (no real funds)')
  line('wallet', cfg.wallet)
  line('agent', `${cfg.agentPublic}  (holds only its own key)`)
  line('merchant', cfg.recipient)
  line('token', `${cfg.usdc}  (${cfg.decimals} decimals)`)
  line('price', `${cfg.price}  · cap ${cfg.agentMax} per payment`)

  return chargeResource(cfg, server, url).then((result) => {
    const context = result.context
    if (context) {
      const { policy, spent, remaining, verdict, weights } = context
      console.log('\nPolicy — read from the wallet contract (get_policy, spent_in_window)')
      line('budget', `${policy.dailyBudget} base units / ${policy.windowSecs}s`)
      line('spent', `${spent} base units · remaining ${remaining}`)
      line('threshold', `risk >= ${policy.riskThreshold} vetoes`)
      line('tokens', `${policy.tokenAllowlist.length} allowlisted`)
      line('recipients', `${policy.recipientAllowlist.length} allowlisted`)
      line('weights', `S1 ${weights.s1} / S2 ${weights.s2} / S3 ${weights.s3} / S4 ${weights.s4}`)

      console.log('\nVerdict preview — scorer.preview, the same computation the gate runs')
      if (verdict === null) {
        line('verdict', 'NO VERDICT: the scorer is paused, so the wallet fails closed')
      } else {
        const decision = verdict.score >= policy.riskThreshold ? 'VETO' : 'ALLOW'
        line('score', `${verdict.score} / 100 → ${decision} (threshold ${policy.riskThreshold})`)
        line('reasons', verdict.reasons.length ? verdict.reasons.join(' · ') : 'none fired')
      }
    }

    console.log(`\nCharge ${url}`)
    if (result.paid) {
      const receipt = result.receipt
      console.log('\nPAID')
      if (receipt) {
        line('status', `${receipt.status} via ${receipt.method}`)
        line('reference', receipt.reference)
        line('timestamp', receipt.timestamp)
      }
      if (result.txHash)
        line('tx', `https://stellar.expert/explorer/testnet/tx/${result.txHash}`)
      console.log('\nThe payment cleared the in-contract gate: policy, budget, allowlists and the')
      console.log('risk scorer all ran inside __check_auth before the transaction was broadcast.')
      return EXIT_PAID
    }

    console.log('\nREFUSED')
    line('http', result.status === 0 ? 'not sent' : String(result.status))
    line('reason', result.reason ?? 'unknown')
    if (result.problem && typeof result.problem.type === 'string') line('type', result.problem.type)
    if (result.txHash) line('tx', `https://stellar.expert/explorer/testnet/tx/${result.txHash}`)
    console.log('\nNo funds moved. The wallet refuses before broadcast, so a veto costs nothing.')
    return EXIT_REFUSED
  })
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(`[fibber] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = EXIT_ERROR
}
