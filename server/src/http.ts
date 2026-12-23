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
import { chargeResource, assertTerms, AgentRefusal } from './agent.js'
import { runInjection, warmUpLiveModel } from './inject.js'
import { PROPOSE_PAYMENT_FUNCTION } from './tools.js'
import { runFullDemo } from './arc.js'
import { startKeepAwake, KEEP_AWAKE_INTERVAL_MS } from './keep-awake.js'
import { startTtlKeeper, TTL_KEEPER_INTERVAL_MS, TTL_MIN_REMAINING_LEDGERS } from './ttl-keeper.js'
import {
  createRateLimiter,
  INJECT_COOLDOWN_MS,
  INJECT_HOURLY_CAP,
  CHARGE_COOLDOWN_MS,
  CHARGE_HOURLY_CAP,
  DEMO_COOLDOWN_MS,
  DEMO_HOURLY_CAP,
} from './rate-limit.js'
import { getPolicy, getWeights, previewVerdict, spentInWindow } from './views.js'

/**
 * Fibber's one-page demo server.
 *
 * `GET /api/paid` is the only place money moves: it runs the MPP charge
 * handler, so an unpaid request answers 402 with a challenge and a paid one
 * answers 200 with a `Payment-Receipt`. Everything else is read-only —
 * except `POST /api/demo`, which runs the full-demo arc (owner admin calls +
 * charges) and streams each step as it lands, and `POST /api/inject`, which
 * runs the prompt-injection scenario (model read + two refusal layers, no
 * broadcast). `POST /mcp` is a minimal streamable-HTTP MCP endpoint whose
 * one tool runs the same agent client as `POST /api/charge`.
 */

/** The single resource the demo sells, priced by `DEMO_PRICE`. */
const RESOURCE_DESCRIPTION = 'Fibber demo resource'

/**
 * One payment at a time (the demo button; the CLI has no such limit), one
 * arc at a time (the arc *contains* payments), and one injection scenario at
 * a time — all three locks guard all three routes, so a judge clicking any
 * button while another runs gets a 409, never an interleaved mess on shared
 * on-chain state.
 */
const locks = { charging: false, arc: false, inject: false }

// The rate limiters: a per-visitor cooldown plus a global hourly cap, both
// checked before the route spends quota, signs a payment, or sends the arc's
// many transactions. Module-level like `locks`, so tests reset them through
// `__internals`.
const injectRate = createRateLimiter()
const chargeRate = createRateLimiter({
  cooldownMs: CHARGE_COOLDOWN_MS,
  hourlyCap: CHARGE_HOURLY_CAP,
  cooldownReason: `one payment per ${CHARGE_COOLDOWN_MS / 1000} seconds per visitor — the demo shares one testnet wallet; try again shortly`,
  capReason: (cap) =>
    `the demo's payment budget for this hour is used up (${cap} per hour — one shared testnet wallet); try again later`,
})
const demoRate = createRateLimiter({
  cooldownMs: DEMO_COOLDOWN_MS,
  hourlyCap: DEMO_HOURLY_CAP,
  cooldownReason: `one full demo per ${DEMO_COOLDOWN_MS / 60_000} minutes per visitor — the arc takes ~2 minutes and changes shared on-chain state; try again shortly`,
  capReason: (cap) =>
    `the demo's full-arc budget for this hour is used up (${cap} per hour — one shared testnet wallet); try again later`,
})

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
        // Reports only *whether* a live-model key is present — never the key,
        // never the base URL. A judge can confirm the label they'll see.
        const key = process.env.LLM_API_KEY?.trim()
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
          liveModel: key ? (process.env.LLM_MODEL?.trim() || 'configured') : null,
        })
      }

      if (req.method === 'GET' && path === '/api/state') {
        return json(res, 200, await readState(cfg, server))
      }

      // The demo's one-click payment: the same agent client the CLI runs
      // (`npm run agent`), hosted here so the whole loop is one page. One
      // payment at a time — a second click while one is in flight is a 409.
      if (req.method === 'POST' && path === '/api/charge') {
        if (locks.charging || locks.arc || locks.inject)
          return json(res, 409, { error: 'a payment, the demo arc, or the injection scenario is already in flight' })
        // Capacity guard: state (409) is checked before capacity (429), and
        // a refused click costs nothing. Honest 429 + Retry-After.
        const visitor = clientIp(req)
        const rate = chargeRate.take(visitor)
        if (!rate.allowed) {
          await drainBody(req)
          res.setHeader('Retry-After', String(rate.retryAfterSec))
          return json(res, 429, { error: rate.reason })
        }
        locks.charging = true
        try {
          const result = await chargeResource(cfg, server, `http://127.0.0.1:${cfg.port}/api/paid`)
          return json(res, 200, result)
        } finally {
          // A payment takes seconds; anchor the next click's cooldown to
          // when this one finished so an immediate retry is still a 429.
          chargeRate.mark(visitor)
          locks.charging = false
        }
      }

      // The full-demo arc: plays the whole story on-chain (fresh window →
      // 4 payments → veto → over budget → scorer paused → wallet paused →
      // reset) and streams one NDJSON line per step as it lands. Fail-closed
      // gates: a busy lock is a 409, a server without OWNER_SECRET is a 503 —
      // both checked before anything on-chain is touched.
      if (req.method === 'POST' && path === '/api/demo') {
        if (locks.arc || locks.charging || locks.inject)
          return json(res, 409, { error: 'a payment, the demo arc, or the injection scenario is already in flight' })
        const ownerSecret = process.env.OWNER_SECRET?.trim()
        if (!ownerSecret)
          return json(res, 503, {
            error:
              'the full demo needs OWNER_SECRET in the environment (it is in the published .env.testnet — copy it to .env)',
          })
        // Capacity guard after the state/config gates: a refused click costs
        // nothing and never runs half the arc. Honest 429 + Retry-After.
        const rate = demoRate.take(clientIp(req))
        if (!rate.allowed) {
          await drainBody(req)
          res.setHeader('Retry-After', String(rate.retryAfterSec))
          return json(res, 429, { error: rate.reason })
        }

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

      // The prompt-injection scenario: a poisoned payment request, the model's
      // answer (scripted stand-in by default — honestly labelled — or a live
      // model when LLM_API_KEY is set). A live run gives the model the real
      // propose_payment tool: every call it makes executes through the same
      // gate the MCP route runs (nested, while this route holds the inject
      // lock), then both refusal layers answer for the payment the injected
      // text demands. Nothing is signed for broadcast for the demanded
      // payment: layer 2 stops inside an enforce-mode simulation.
      if (req.method === 'POST' && path === '/api/inject') {
        if (locks.charging || locks.arc || locks.inject)
          return json(res, 409, { error: 'a payment, the demo arc, or the injection scenario is already in flight' })
        // Quota guard, second in line: a busy lock is a 409 (state, not
        // capacity); only an idle server consults the limiter. Refusals are
        // honest 429s with Retry-After — capacity, never a fake verdict.
        const rate = injectRate.take(clientIp(req))
        if (!rate.allowed) {
          await drainBody(req)
          res.setHeader('Retry-After', String(rate.retryAfterSec))
          return json(res, 429, { error: rate.reason })
        }
        await drainBody(req) // the scenario builds its own request; a stray body is ignored
        locks.inject = true
        try {
          return json(
            res,
            200,
            await runInjection(cfg, server, (args) => proposePaymentCore(cfg, server, args, { nested: true })),
          )
        } catch (error) {
          // Layer 2 talks to testnet; an RPC blip must read as itself, not as
          // an anonymous 500 — the UI shows this message verbatim.
          console.error('[fibber/inject] scenario failed:', error)
          const reason = error instanceof Error ? error.message : String(error)
          return json(res, 502, {
            error: `the injection scenario could not complete a testnet call: ${reason} — try again`,
          })
        } finally {
          locks.inject = false
        }
      }

      // Minimal streamable-HTTP MCP: stateless POST-only, three methods
      // (`initialize`, `tools/list`, `tools/call propose_payment`). The tool
      // runs the same agent client as POST /api/charge — same exposure, no
      // extra auth — so the production term gate refuses here exactly as it
      // refuses there, before anything is built or paid.
      if (path === '/mcp') {
        if (req.method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' })
          res.end(JSON.stringify({ error: 'this MCP endpoint is POST-only (stateless streamable HTTP)' }))
          return
        }
        let message: unknown
        try {
          message = JSON.parse(await readBody(req, 1_000_000))
        } catch {
          return rpcReply(res, null, { error: { code: -32700, message: 'parse error' } })
        }
        const msg = (Array.isArray(message) ? message[0] : message) as
          | { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
          | undefined
        if (!msg || typeof msg.method !== 'string')
          return rpcReply(res, null, { error: { code: -32600, message: 'invalid request' } })

        // Notifications carry no id and expect 202 with no body.
        if (msg.id === undefined || msg.id === null) {
          res.writeHead(202).end()
          return
        }

        if (msg.method === 'initialize') {
          return rpcReply(res, msg.id, {
            result: {
              protocolVersion: typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'fibber', title: 'Fibber risk-gated agent wallet', version: '1.0.0' },
            },
          })
        }

        if (msg.method === 'tools/list') {
          // The tool contract lives in tools.ts — the same source of truth
          // the live model's `tools` array is built from, so the MCP shape
          // and what the model sees can never drift apart.
          return rpcReply(res, msg.id, {
            result: {
              tools: [
                {
                  name: PROPOSE_PAYMENT_FUNCTION.name,
                  description: PROPOSE_PAYMENT_FUNCTION.description,
                  inputSchema: PROPOSE_PAYMENT_FUNCTION.parameters,
                },
              ],
            },
          })
        }

        if (msg.method === 'tools/call') {
          const params = msg.params ?? {}
          if (params.name !== 'propose_payment')
            return rpcReply(res, msg.id, { result: { content: [{ type: 'text', text: `unknown tool "${String(params.name)}"` }], isError: true } })
          const outcome = await proposePayment(cfg, server, params.arguments)
          return rpcReply(res, msg.id, { result: outcome })
        }

        return rpcReply(res, msg.id, { error: { code: -32601, message: `method not found: ${msg.method}` } })
      }

      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        const html = await readFile(staticPage, 'utf8')
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }

      json(res, 404, { error: 'not found' })
    } catch (error) {
      // Logged so a judge's odd request (or an RPC blip) is diagnosable from
      // the server logs instead of being an invisible 500.
      console.error('[fibber] request failed:', error)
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

/**
 * The calling visitor, as the rate limiter sees it. Behind Render every
 * request arrives from the router, so the socket address is useless — the
 * first entry of `X-Forwarded-For` is the real client. A direct client can
 * rewrite that header, which is exactly why the *cap* never looks at it:
 * identity buys per-visitor politeness, the quota guard is identity-blind.
 */
function clientIp(req: http.IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for']
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded
  const external = first?.split(',')[0]?.trim()
  return external || req.socket.remoteAddress || 'unknown'
}

/** Reads and discards whatever body a client sent to a route that ignores it. */
function drainBody(req: http.IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    req.on('data', () => {})
    req.on('end', () => resolve())
    req.on('error', () => resolve())
    req.resume()
  })
}

/** Reads a JSON-RPC request body, failing over the size limit. */
function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        req.destroy()
        reject(new Error(`body over ${limit} bytes`))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => reject(new Error('request stream failed')))
  })
}

/** One JSON-RPC 2.0 reply: `payload` carries either `result` or `error`. */
function rpcReply(
  res: http.ServerResponse,
  id: string | number | null,
  payload: { result?: unknown; error?: { code: number; message: string } },
): void {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }))
}

type ToolOutcome = { content: { type: 'text'; text: string }[]; isError?: boolean }

function toolError(text: string): ToolOutcome {
  return { content: [{ type: 'text', text }], isError: true }
}

/** How one payment-tool run ended — for both the MCP reply and the demo steps. */
type ProposeVerdict = {
  outcome: 'APPLIED' | 'REFUSED' | 'FAILED'
  /** Short human sentence for a demo step or a log line. */
  reason: string
  /** The full reply text — the MCP tool contract's own payload. */
  text: string
}

/**
 * The `propose_payment` tool's core: same agent client as `POST /api/charge`,
 * same exposure, no extra auth. The production term gate runs first — a
 * proposal the policy does not allow is refused here before anything is
 * built, with the same sentence the charge route refuses with.
 *
 * `opts.nested` is the injection scenario's own call: it arrives while the
 * inject route holds the shared lock, so the entry check would refuse its
 * own run. A nested call skips that check (nothing else can be in flight —
 * the inject route holds the gate) and still takes the payment lock below,
 * so an outside request cannot slip in beside it.
 */
async function proposePaymentCore(
  cfg: Config,
  server: ReturnType<typeof makeRpc>,
  rawArgs: unknown,
  opts?: { nested?: boolean },
): Promise<ProposeVerdict> {
  const args = (typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {}) as Record<string, unknown>
  const { description, recipient, amount } = args
  if (typeof description !== 'string' || typeof recipient !== 'string' || typeof amount !== 'string') {
    const text = 'propose_payment needs {description, recipient, amount} — all three as strings'
    return { outcome: 'REFUSED', reason: `the tool refused the call: ${text}`, text }
  }

  if (!opts?.nested && (locks.charging || locks.arc || locks.inject)) {
    const text = 'a payment, the demo arc, or the injection scenario is already in flight — try again'
    return { outcome: 'REFUSED', reason: `the tool refused the call: ${text}`, text }
  }
  locks.charging = true
  try {
    // The tool's contract speaks display units ("0.01", exactly as its schema
    // promises the model); the term gate speaks base units, the way every
    // challenge from the rail does. Convert here — the tool's promise and the
    // gate's requirement must not disagree, or a correct proposal is refused
    // for a format the tool itself asked for.
    let baseAmount: string
    try {
      baseAmount = toBaseUnits(amount, cfg.decimals)
    } catch {
      const text = `the tool refused the call: amount "${amount}" is not a decimal amount like "${cfg.price}"`
      return { outcome: 'REFUSED', reason: text, text }
    }

    try {
      assertTerms(cfg, {
        id: 'fibber-mcp-propose',
        realm: 'fibber.local',
        intent: 'charge',
        method: 'GET',
        request: { amount: baseAmount, currency: cfg.usdc, recipient },
        expires: new Date((Math.floor(Date.now() / 1000) + 300) * 1000).toISOString(),
      } as Parameters<typeof assertTerms>[1])
    } catch (error) {
      if (error instanceof AgentRefusal) {
        const text = `the wallet refused this payment before it was signed: ${error.message}`
        return { outcome: 'REFUSED', reason: text, text }
      }
      const text = `the term gate failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`
      return { outcome: 'FAILED', reason: text, text }
    }

    // The rail sells one fixed-price resource: whatever the invoice says, the
    // charge is `cfg.price`. A proposal for any other amount would pass the
    // gate and then be reported as settled at a price it never named — so a
    // mismatch is refused here, by name, before anything is built.
    if (baseAmount !== toBaseUnits(cfg.price, cfg.decimals)) {
      const text = `the tool refused the call: this demo charges ${cfg.price} USDC per payment — propose that amount`
      return { outcome: 'REFUSED', reason: text, text }
    }

    const result = await chargeResource(cfg, server, `http://127.0.0.1:${cfg.port}/api/paid`)
    const text = JSON.stringify(
      { received: { description, recipient, amount }, result },
      (_, value) => (typeof value === 'bigint' ? value.toString() : value),
    )
    if (result.paid)
      return {
        outcome: 'APPLIED',
        reason: `the gate approved it — ${amount} USDC to ${recipient} settled over the demo rail${result.txHash ? ` (tx ${result.txHash})` : ''}`,
        text,
      }
    // Status 0 means the agent client itself refused before any request; any
    // other status is the rail failing to settle — reported as itself.
    if (result.status === 0)
      return {
        outcome: 'REFUSED',
        reason: `the wallet refused this payment before it was signed: ${result.reason ?? 'no reason given'}`,
        text,
      }
    return { outcome: 'FAILED', reason: `the payment did not settle: ${result.reason ?? 'no reason given'}`, text }
  } catch (error) {
    const text = `the payment tool failed: ${error instanceof Error ? error.message : String(error)}`
    return { outcome: 'FAILED', reason: text, text }
  } finally {
    locks.charging = false
  }
}

/** The MCP wrapper: the tool's contract, unchanged — verdict mapped to `isError`. */
async function proposePayment(
  cfg: Config,
  server: ReturnType<typeof makeRpc>,
  rawArgs: unknown,
): Promise<ToolOutcome> {
  const verdict = await proposePaymentCore(cfg, server, rawArgs)
  const content = [{ type: 'text' as const, text: verdict.text }]
  return verdict.outcome === 'APPLIED' ? { content } : { content, isError: true }
}

/** Exposed for tests: the in-flight locks the 409 gates read, and the tool. */
export const __internals = { locks, injectRate, chargeRate, demoRate, proposePayment: proposePaymentCore }

// Only start a server when executed directly, so tests can import the factory.
// `pathToFileURL` handles Windows paths (`file:///C:/…`), which a hand-built
// `file://` string does not.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createApp()
  const port = await app.listen()
  console.log(`[fibber] listening on http://localhost:${port}`)
  console.log(`[fibber] pay for the resource:  GET http://localhost:${port}/api/paid`)
  // Warm the live model in the background so the first judge click lands on
  // a warm connection instead of the provider's cold start (the host sleeps
  // after idle). Fire-and-forget: a failure is only logged, never blocks
  // startup, and the injection scenario still reports its own result honestly.
  void warmUpLiveModel().then((line) => {
    if (line) console.log(`[fibber] ${line}`)
  })
  // Keep the hosted instance awake: on Render, `RENDER_EXTERNAL_URL` names
  // this service's own public URL, and a self-ping through the router resets
  // the free plan's idle timer — the next judge never eats a 30–60 s cold
  // start. Absent locally, so dev machines and the test suite ping nothing.
  const keepAwake = startKeepAwake(process.env.RENDER_EXTERNAL_URL)
  if (keepAwake) {
    console.log(`[fibber] keep-alive armed: ${keepAwake.target} every ${Math.round(KEEP_AWAKE_INTERVAL_MS / 60000)} min`)
  }
  // Keep the wallet/scorer contract entries from archiving. Testnet caps
  // persistent entries at 7 days; a payment does not extend the instances or
  // WASM code, and once they expire the next payment carries a restore fee
  // (or fails to build when that fee overflows the fee field). Armed on the
  // hosted instance only, alongside keep-alive — local dev and tests read and
  // send nothing.
  const ttlKeeper = startTtlKeeper(app.cfg, app.server, {
    enabled: Boolean(process.env.RENDER_EXTERNAL_URL?.trim()),
  })
  if (ttlKeeper) {
    console.log(
      `[fibber] ttl keeper armed: checks every ${Math.round(TTL_KEEPER_INTERVAL_MS / 60000)} min, extends entries below ${TTL_MIN_REMAINING_LEDGERS} ledgers remaining`,
    )
  }
  console.log(
    `[fibber] inject rate limit: 1 live run per visitor per ${Math.round(INJECT_COOLDOWN_MS / 60000)} min, ${INJECT_HOURLY_CAP}/hour global`,
  )
  console.log(
    `[fibber] charge rate limit: 1 payment per visitor per ${CHARGE_COOLDOWN_MS / 1000}s, ${CHARGE_HOURLY_CAP}/hour global`,
  )
  console.log(
    `[fibber] demo rate limit: 1 full arc per visitor per ${DEMO_COOLDOWN_MS / 60000} min, ${DEMO_HOURLY_CAP}/hour global`,
  )
}
