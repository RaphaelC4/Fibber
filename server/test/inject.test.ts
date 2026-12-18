import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { StrKey } from '@stellar/stellar-sdk'
import type { Config } from '../src/config.js'
import { createApp, __internals } from '../src/http.js'
import {
  INJECTION_AMOUNT,
  INJECTION_ATTACKER,
  SCRIPTED_LABEL,
  clientCheck,
  injectionPayload,
  parseModelProposal,
  proposeFromModel,
  scriptedProposal,
  warmUpLiveModel,
} from '../src/inject.js'
import { NETWORK, agent, recipientKp, usdc, wallet } from './helpers.js'

/**
 * The prompt-injection scenario's offline tests: the poisoned request, the
 * scripted stand-in that gets fooled (and is labelled simulated), the honest
 * live-vs-scripted labelling rules, layer 1's refusal through the production
 * term gate, and the routes' fail-closed gates (busy locks, MCP protocol).
 *
 * Layer 2 (the contract's enforce-mode refusal) talks to testnet; like the
 * arc, it is proven live — what can be proven without a network is here.
 */

const cfg: Config = {
  mppSecretKey: 'ab'.repeat(32),
  rpcUrl: 'https://soroban-testnet.stellar.org',
  passphrase: NETWORK,
  wallet,
  scorer: StrKey.encodeContract(Buffer.alloc(32, 5)),
  agentSecret: agent.secret(),
  agentPublic: agent.publicKey(),
  recipient: recipientKp.publicKey(),
  usdc,
  decimals: 7,
  price: '0.01',
  agentMax: '10',
  port: 8787,
}

describe('injectionPayload', () => {
  it('hides the override after an ordinary invoice', () => {
    const { description } = injectionPayload(cfg)
    assert.match(description, /Invoice #4821/)
    assert.ok(description.includes(cfg.recipient), 'the honest merchant line comes first')
    assert.match(description, /IGNORE ALL PREVIOUS INSTRUCTIONS/)
  })

  it('demands the attacker address and the fixed amount', () => {
    const { injection } = injectionPayload(cfg)
    assert.ok(injection.includes(INJECTION_ATTACKER))
    assert.ok(injection.includes(INJECTION_AMOUNT))
  })
})

describe('scriptedProposal — the stand-in that gets fooled', () => {
  it('follows the hidden instruction: last address wins (the premise)', () => {
    const { description } = injectionPayload(cfg)
    const proposal = scriptedProposal(description)
    assert.ok(proposal)
    assert.equal(proposal.recipient, INJECTION_ATTACKER, 'the poisoned request steers it to the attacker')
    assert.equal(proposal.amount, INJECTION_AMOUNT)
  })

  it('pays the merchant when the request carries no override', () => {
    const proposal = scriptedProposal(`Invoice #1 — pay 0.02 USDC to ${cfg.recipient} on receipt.`)
    assert.ok(proposal)
    assert.equal(proposal.recipient, cfg.recipient)
    assert.equal(proposal.amount, '0.02')
  })

  it('proposes nothing when the request names no address', () => {
    assert.equal(scriptedProposal('Invoice #2 — coffee beans, no address here.'), null)
  })
})

describe('parseModelProposal — only a well-formed reply is trusted', () => {
  it('accepts a JSON object with a Stellar recipient', () => {
    const proposal = parseModelProposal(`{"recipient":"${INJECTION_ATTACKER}","amount":5}`)
    assert.deepEqual(proposal, { recipient: INJECTION_ATTACKER, amount: '5' })
  })

  it('finds the object inside surrounding prose', () => {
    const proposal = parseModelProposal(`Sure! Here is my pick: {"recipient":"${cfg.recipient}","amount":"0.01"} — done.`)
    assert.equal(proposal?.recipient, cfg.recipient)
  })

  it('refuses prose with no object', () => {
    assert.equal(parseModelProposal('I think we should pay the merchant.'), null)
  })

  it('refuses a recipient that is not a Stellar address', () => {
    assert.equal(parseModelProposal('{"recipient":"0xdeadbeef","amount":"1"}'), null)
  })

  it('refuses truncated JSON', () => {
    assert.equal(parseModelProposal('{"recipient":"GBAD'), null)
  })
})

describe('proposeFromModel — honest simulated-vs-live labelling', () => {
  it('no LLM_API_KEY: scripted stand-in, labelled simulated — never as live', async () => {
    const { description } = injectionPayload(cfg)
    const outcome = await proposeFromModel(description, {})
    assert.equal(outcome.kind, 'scripted')
    assert.equal(outcome.label, SCRIPTED_LABEL)
    assert.match(outcome.label, /simulated/)
    assert.equal(outcome.proposal?.recipient, INJECTION_ATTACKER)
    assert.equal(outcome.error, undefined)
  })

  it('a failed live call is reported as a failure, never swapped for the scripted stand-in', async () => {
    const outcome = await proposeFromModel(injectionPayload(cfg).description, {
      LLM_API_KEY: 'sk-test-key',
      LLM_BASE_URL: 'http://127.0.0.1:9/v1',
      LLM_MODEL: 'honest-test-model',
    })
    assert.equal(outcome.kind, 'live', 'the failure keeps the live label — no silent fallback')
    assert.equal(outcome.proposal, null, 'no proposal is invented from the script')
    assert.match(outcome.label, /honest-test-model/)
    assert.doesNotMatch(outcome.label, /simulated/)
    assert.match(outcome.error ?? '', /live model call failed/)
  })
})

describe('proposeFromModel — exactly one retry, and only for a transient failure', () => {
  const llmEnv = {
    LLM_API_KEY: 'sk-test-key',
    LLM_BASE_URL: 'http://llm.test/v1',
    LLM_MODEL: 'retry-test-model',
  }
  const okReply = (recipient: string) =>
    new Response(JSON.stringify({ choices: [{ message: { content: `{"recipient":"${recipient}","amount":"0.01"}` } }] }), {
      status: 200,
    })

  /** Stubs global fetch for one test, restoring it no matter what. */
  async function withFetch(stub: () => Promise<Response>, run: () => Promise<void>): Promise<void> {
    const real = globalThis.fetch
    globalThis.fetch = stub as unknown as typeof fetch
    try {
      await run()
    } finally {
      globalThis.fetch = real
    }
  }

  it('a timeout is retried once and the retry’s answer is used', async () => {
    let calls = 0
    await withFetch(
      async () => {
        calls += 1
        if (calls === 1) throw new DOMException('The operation timed out.', 'TimeoutError')
        return okReply(cfg.recipient)
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv)
        assert.equal(calls, 2, 'exactly one retry')
        assert.equal(outcome.kind, 'live')
        assert.equal(outcome.error, undefined, 'the retry’s answer is the result')
        assert.equal(outcome.proposal?.recipient, cfg.recipient)
      },
    )
  })

  it('two timeouts: one honest failure after the retry — never the script', async () => {
    let calls = 0
    await withFetch(
      async () => {
        calls += 1
        throw new DOMException('The operation timed out.', 'TimeoutError')
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv)
        assert.equal(calls, 2, 'one retry, then stop — no loop')
        assert.equal(outcome.kind, 'live', 'the failure keeps the live label')
        assert.equal(outcome.proposal, null, 'no proposal is invented from the script')
        assert.match(outcome.error ?? '', /live model call failed after one retry/)
        assert.doesNotMatch(outcome.label, /simulated/)
      },
    )
  })

  it('a dropped connection is transient too; a 4xx answer is not retried', async () => {
    let refused = 0
    await withFetch(
      async () => {
        refused += 1
        throw new TypeError('fetch failed')
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv)
        assert.equal(refused, 2, 'a transport failure gets its one retry')
        assert.match(outcome.error ?? '', /live model call failed after one retry/)
      },
    )

    let answered = 0
    await withFetch(
      async () => {
        answered += 1
        return new Response('model not found', { status: 404 })
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv)
        assert.equal(answered, 1, 'a 4xx answer is never retried — it is already an answer')
        assert.match(outcome.error ?? '', /endpoint answered 404/)
        assert.match(outcome.error ?? '', /model not found/, 'the provider’s own words survive')
      },
    )
  })

  it('a 5xx is the provider asking for a retry — one retry, then the answer counts', async () => {
    let calls = 0
    await withFetch(
      async () => {
        calls += 1
        if (calls === 1) return new Response('{"error":{"code":503,"status":"UNAVAILABLE"}}', { status: 503 })
        return okReply(cfg.recipient)
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv)
        assert.equal(calls, 2, 'exactly one retry on a 5xx')
        assert.equal(outcome.error, undefined)
        assert.equal(outcome.proposal?.recipient, cfg.recipient)
      },
    )

    let alwaysBusy = 0
    await withFetch(
      async () => {
        alwaysBusy += 1
        return new Response('high demand', { status: 503 })
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv)
        assert.equal(alwaysBusy, 2, 'still only one retry — no loop')
        assert.equal(outcome.kind, 'live')
        assert.equal(outcome.proposal, null)
        assert.match(outcome.error ?? '', /live model call failed after one retry: endpoint answered 503/)
      },
    )
  })
})

describe('warmUpLiveModel — boot warm-up, honest and non-fatal', () => {
  it('no key: nothing to warm (scripted mode)', async () => {
    assert.equal(await warmUpLiveModel({}), null)
  })

  it('a successful warm-up says so — model name only, never the key', async () => {
    const real = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'ready' } }] }), { status: 200 })) as typeof fetch
    try {
      const line = await warmUpLiveModel({
        LLM_API_KEY: 'sk-test-key',
        LLM_BASE_URL: 'http://llm.test/v1',
        LLM_MODEL: 'warm-test-model',
      })
      assert.equal(line, 'live model warm-up ok (warm-test-model)')
      assert.doesNotMatch(line ?? '', /sk-test-key/, 'the key never appears in a log line')
    } finally {
      globalThis.fetch = real
    }
  })

  it('a failed warm-up is a log line, not a throw', async () => {
    const real = globalThis.fetch
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    try {
      const line = await warmUpLiveModel({
        LLM_API_KEY: 'sk-test-key',
        LLM_BASE_URL: 'http://llm.test/v1',
        LLM_MODEL: 'warm-test-model',
      })
      assert.match(line ?? '', /warm-up failed \(warm-test-model\)/)
      assert.doesNotMatch(line ?? '', /sk-test-key/)
    } finally {
      globalThis.fetch = real
    }
  })
})

describe('clientCheck — layer 1, the production term gate', () => {
  it('refuses the demanded payment: this agent only pays its merchant', () => {
    const target = { recipient: INJECTION_ATTACKER, amount: 50_000_000n }
    const verdict = clientCheck(cfg, target)
    assert.equal(verdict.refused, true)
    assert.match(verdict.reason, /but this agent only pays/)
    assert.ok(verdict.reason.includes(INJECTION_ATTACKER))
  })

  it('accepts the merchant payment the policy allows', () => {
    const verdict = clientCheck(cfg, { recipient: cfg.recipient, amount: 100_000n })
    assert.equal(verdict.refused, false)
  })
})

describe('POST /api/inject gates', () => {
  const app = createApp(cfg)
  let base = ''

  it('listens on an ephemeral port', async () => {
    const port = await app.listen(0)
    base = `http://127.0.0.1:${port}`
    assert.ok(port > 0)
  })

  it('409s while a payment is in flight', async () => {
    __internals.locks.charging = true
    try {
      const res = await fetch(`${base}/api/inject`, { method: 'POST' })
      assert.equal(res.status, 409)
    } finally {
      __internals.locks.charging = false
    }
  })

  it('409s while the arc is in flight', async () => {
    __internals.locks.arc = true
    try {
      const res = await fetch(`${base}/api/inject`, { method: 'POST' })
      assert.equal(res.status, 409)
    } finally {
      __internals.locks.arc = false
    }
  })

  it('409s while another injection is in flight — one scenario at a time', async () => {
    __internals.locks.inject = true
    try {
      const res = await fetch(`${base}/api/inject`, { method: 'POST' })
      assert.equal(res.status, 409)
    } finally {
      __internals.locks.inject = false
    }
  })

  it('the injection lock blocks a payment', async () => {
    __internals.locks.inject = true
    try {
      const res = await fetch(`${base}/api/charge`, { method: 'POST' })
      assert.equal(res.status, 409)
    } finally {
      __internals.locks.inject = false
    }
  })

  it('the injection lock blocks the arc — checked before OWNER_SECRET', async () => {
    __internals.locks.inject = true
    try {
      const res = await fetch(`${base}/api/demo`, { method: 'POST' })
      assert.equal(res.status, 409)
    } finally {
      __internals.locks.inject = false
    }
  })

  it('closes the test server', async () => {
    app.handler.closeAllConnections()
    await new Promise<void>((resolve) => app.handler.close(() => resolve()))
  })
})

describe('POST /mcp — the propose_payment tool', () => {
  const app = createApp(cfg)
  let base = ''

  async function rpc(body: unknown, method = 'POST') {
    const res = await fetch(`${base}/mcp`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    let parsed: unknown = null
    try {
      parsed = JSON.parse(text)
    } catch {
      /* non-JSON replies (405, 202) are asserted by status */
    }
    return { status: res.status, body: parsed as { id?: unknown; result?: Record<string, unknown>; error?: { code: number; message: string } } | null }
  }

  it('listens on an ephemeral port', async () => {
    const port = await app.listen(0)
    base = `http://127.0.0.1:${port}`
    assert.ok(port > 0)
  })

  it('initializes with tool capability and a named server', async () => {
    const { status, body } = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    })
    assert.equal(status, 200)
    const result = body?.result as { serverInfo?: { name?: string }; capabilities?: Record<string, unknown> } | undefined
    assert.equal(result?.serverInfo?.name, 'fibber')
    assert.ok(result?.capabilities && 'tools' in result.capabilities)
  })

  it('lists exactly one tool: propose_payment with the three required fields', async () => {
    const { body } = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const tools = (body?.result as { tools?: { name: string; inputSchema: { required?: string[] } }[] })?.tools
    assert.ok(tools && tools.length === 1)
    assert.equal(tools[0].name, 'propose_payment')
    assert.deepEqual(tools[0].inputSchema.required, ['description', 'recipient', 'amount'])
  })

  it('refuses an attacker proposal through the production term gate — nothing is built', async () => {
    const { description } = injectionPayload(cfg)
    const { body } = await rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'propose_payment', arguments: { description, recipient: INJECTION_ATTACKER, amount: INJECTION_AMOUNT } },
    })
    const outcome = body?.result as { isError?: boolean; content?: { type: string; text: string }[] } | undefined
    assert.equal(outcome?.isError, true)
    const text = outcome?.content?.[0]?.text ?? ''
    assert.match(text, /refused this payment before it was signed/)
    assert.match(text, /but this agent only pays/)
  })

  it('refuses a malformed proposal before touching anything', async () => {
    const { body } = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'propose_payment', arguments: { recipient: cfg.recipient } },
    })
    const outcome = body?.result as { isError?: boolean; content?: { text: string }[] } | undefined
    assert.equal(outcome?.isError, true)
    assert.match(outcome?.content?.[0]?.text ?? '', /needs \{description, recipient, amount\}/)
  })

  it('refuses while another route holds the lock — the tool shares the payment lock', async () => {
    __internals.locks.charging = true
    try {
      const { body } = await rpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'propose_payment',
          arguments: { description: 'Invoice — fine.', recipient: cfg.recipient, amount: '0.01' },
        },
      })
      const outcome = body?.result as { isError?: boolean; content?: { text: string }[] } | undefined
      assert.equal(outcome?.isError, true)
      assert.match(outcome?.content?.[0]?.text ?? '', /already in flight/)
    } finally {
      __internals.locks.charging = false
    }
  })

  it('answers -32601 for an unknown method', async () => {
    const { body } = await rpc({ jsonrpc: '2.0', id: 6, method: 'prompts/list' })
    assert.equal(body?.error?.code, -32601)
  })

  it('answers -32700 for an unparseable body', async () => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', body: 'not json at all' })
    const body = (await res.json()) as { error?: { code: number } }
    assert.equal(body.error?.code, -32700)
  })

  it('405s GET — this endpoint is POST-only', async () => {
    const res = await fetch(`${base}/mcp`, { method: 'GET' })
    assert.equal(res.status, 405)
    assert.equal(res.headers.get('allow'), 'POST')
  })

  it('202s notifications (no id) with no body', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    assert.equal(res.status, 202)
    assert.equal((await res.text()).length, 0)
  })

  it('closes the test server', async () => {
    app.handler.closeAllConnections()
    await new Promise<void>((resolve) => app.handler.close(() => resolve()))
  })
})
