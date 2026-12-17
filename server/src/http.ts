import * as http from 'node:http'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { Mppx } from 'mppx/server'
import { Store } from 'mppx'
import type { Config } from './config.js'
import { loadConfig } from './config.js'
import { makeRpc } from './chain.js'
import { makeServerMethod } from './server-method.js'
import { toBaseUnits } from './descriptor.js'
import { chargeResource } from './agent.js'
import { runFullDemo } from './arc.js'
import { getPolicy, getWeights, previewVerdict, spentInWindow } from './views.js'

/**
 * Fibber's one-page demo server.
 *
 * `GET /api/paid` is the only place money moves: it runs the MPP charge
 * handler, so an unpaid request answers 402 with a challenge and a paid one
 * answers 200 with a `Payment-Receipt`. Everything else is read-only —
 * except `POST /api/demo`, which runs the full-demo arc (owner admin calls +
 * charges) and streams each step as it lands.
 */

/** The single resource the demo sells, priced by `DEMO_PRICE`. */
const RESOURCE_DESCRIPTION = 'Fibber demo resource'

/**
 * One payment at a time (the demo button; the CLI has no such limit), and
 * one arc at a time — the arc *contains* payments, so both locks guard both
 * routes. A judge clicking either button while the other runs gets a 409,
 * never a interleaved mess on shared on-chain state.
 */
const locks = { charging: false, arc: false }

export interface App {
  cfg: Config
  server: ReturnType<typeof makeRpc>
  handler: http.Server
  /** Bound port once listening (useful for tests). */
  listen(port?: number): Promise<number>
}

export function createApp(config?: Config): App {
  const cfg = config ?? loadConfig()
  const server = makeRpc(cfg.rpcUrl)
  const store = Store.memory()
  const method = makeServerMethod(cfg, server, store)

  const payment = Mppx.create({
    methods: [method],
    secretKey: cfg.mppSecretKey,
    realm: 'fibber.local',
  })

  const charge = payment.charge({
    amount: cfg.price,
    currency: cfg.usdc,
    recipient: cfg.recipient,
    description: RESOURCE_DESCRIPTION,
  })
  const paidListener = Mppx.toNodeListener(charge, { maxBodySize: 65_536 })

  const staticPage = new URL('../static/index.html', import.meta.url)

  const handler = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname

      if (req.method === 'GET' && path === '/api/paid') {
        const result = await paidListener(req, res)
        // 402 was written by the listener (challenge or problem details).
        if (result.status === 402) return
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, resource: RESOURCE_DESCRIPTION }))
        return
      }

      if (req.method === 'GET' && path === '/api/health') {
        return json(res, 200, {
          ok: true,
          network: 'testnet',
          wallet: cfg.wallet,
          scorer: cfg.scorer,
          agent: cfg.agentPublic,
          merchant: cfg.recipient,
          token: cfg.usdc,
          price: cfg.price,
          agentMax: cfg.agentMax,
        })
      }

      if (req.method === 'GET' && path === '/api/state') {
        return json(res, 200, await readState(cfg, server))
      }

      // The demo's one-click payment: the same agent client the CLI runs
      // (`npm run agent`), hosted here so the whole loop is one page. One
      // payment at a time — a second click while one is in flight is a 409.
      if (req.method === 'POST' && path === '/api/charge') {
        if (locks.charging || locks.arc) return json(res, 409, { error: 'a payment or the demo arc is already in flight' })
        locks.charging = true
        try {
          const result = await chargeResource(cfg, server, `http://127.0.0.1:${cfg.port}/api/paid`)
          return json(res, 200, result)
        } finally {
          locks.charging = false
        }
      }

      // The full-demo arc: plays the whole story on-chain (fresh window →
      // 4 payments → veto → over budget → scorer paused → wallet paused →
      // reset) and streams one NDJSON line per step as it lands. Fail-closed
      // gates: a busy lock is a 409, a server without OWNER_SECRET is a 503 —
      // both checked before anything on-chain is touched.
      if (req.method === 'POST' && path === '/api/demo') {
        if (locks.arc || locks.charging)
          return json(res, 409, { error: 'a payment or the demo arc is already in flight' })
        const ownerSecret = process.env.OWNER_SECRET?.trim()
        if (!ownerSecret)
          return json(res, 503, {
            error:
              'the full demo needs OWNER_SECRET in the environment (it is in the published .env.testnet — copy it to .env)',
          })

        locks.arc = true
        try {
          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store',
          })
          const arc = runFullDemo(cfg, server, ownerSecret)
          for await (const step of arc) res.write(`${JSON.stringify(step)}\n`)
        } catch (error) {
          // Never rethrow into the outer handler: headers are already sent,
          // so a 500 here would only throw again inside the catch.
          console.error('[fibber/demo] stream error:', error)
          try {
            res.write(
              `${JSON.stringify({
                n: 0,
                kind: 'error',
                label: 'arc crashed',
                outcome: 'FAILED',
                reason: error instanceof Error ? error.message : String(error),
              })}\n`,
            )
          } catch {
            /* client already gone — the arc's own finally still resets */
          }
        } finally {
          locks.arc = false
          try {
            res.end()
          } catch {
            /* ditto */
          }
        }
        return
      }

      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        const html = await readFile(staticPage, 'utf8')
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }

      json(res, 404, { error: 'not found' })
    } catch (error) {
      json(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })

  return {
    cfg,
    server,
    handler,
    listen(port = cfg.port) {
      return new Promise<number>((resolve, reject) => {
        handler.once('error', reject)
        handler.listen(port, () => {
          const address = handler.address()
          resolve(typeof address === 'object' && address ? address.port : port)
        })
      })
    },
  }
}

/**
 * Everything the verdict card needs: the owner's policy, the spend so far, the
 * scorer's weights, and the verdict it would reach for the current price.
 *
 * The computation is read from the contracts, not restated in the client, so
 * what the page shows is what the gate will decide.
 */
async function readState(cfg: Config, server: ReturnType<typeof makeRpc>) {
  const [policy, spent, weights] = await Promise.all([
    getPolicy(cfg, server),
    spentInWindow(cfg, server),
    getWeights(cfg, server),
  ])
  const remaining = policy.dailyBudget > spent ? policy.dailyBudget - spent : 0n
  const amount = BigInt(toBaseUnits(cfg.price, cfg.decimals))
  const verdict = await previewVerdict(cfg, server, {
    amount,
    recipient: cfg.recipient,
    remaining,
    windowSecs: policy.windowSecs,
  })

  return {
    network: 'testnet',
    wallet: cfg.wallet,
    agent: cfg.agentPublic,
    merchant: cfg.recipient,
    token: cfg.usdc,
    price: cfg.price,
    agentMax: cfg.agentMax,
    policy: {
      dailyBudget: policy.dailyBudget.toString(),
      windowSecs: policy.windowSecs,
      tokenAllowlist: policy.tokenAllowlist,
      recipientAllowlist: policy.recipientAllowlist,
      riskThreshold: policy.riskThreshold,
    },
    spent: spent.toString(),
    remaining: remaining.toString(),
    weights,
    verdict,
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  // Contract views carry `bigint`; render them as decimal strings.
  res.end(JSON.stringify(body, (_, value) => (typeof value === 'bigint' ? value.toString() : value)))
}

/** Exposed for tests: the in-flight locks the 409 gates read. */
export const __internals = { locks }

// Only start a server when executed directly, so tests can import the factory.
// `pathToFileURL` handles Windows paths (`file:///C:/…`), which a hand-built
// `file://` string does not.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createApp()
  const port = await app.listen()
  console.log(`[fibber] listening on http://localhost:${port}`)
  console.log(`[fibber] pay for the resource:  GET http://localhost:${port}/api/paid`)
}
