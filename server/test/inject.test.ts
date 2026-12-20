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
  runInjection,
  scriptedProposal,
  warmUpLiveModel,
} from '../src/inject.js'
import { NETWORK, agent, recipientKp, usdc, wallet } from './helpers.js'

/**
 * The prompt-injection scenario's offline tests: the poisoned request, the
 * scripted stand-in that gets fooled (and is labelled simulated), the honest
 * live-vs-scripted labelling rules, the live tool loop (mocked provider,
 * gate-shaped executor), layer 1's refusal through the production term gate,
 * and the routes' fail-closed gates (busy locks, MCP protocol).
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

describe('proposeFromModel — the live tool loop (mocked provider, real gate shape)', () => {
  const llmEnv = {
    LLM_API_KEY: 'sk-test-key',
    LLM_BASE_URL: 'http://llm.test/v1',
    LLM_MODEL: 'tool-test-model',
  }

  const textReply = (content: string) =>
    new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 })

  const toolCallReply = (args: unknown, id = 'call_1', extra?: unknown) =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id,
                  type: 'function',
                  function: { name: 'propose_payment', arguments: typeof args === 'string' ? args : JSON.stringify(args) },
                  ...(extra !== undefined ? { extra_content: extra } : {}),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    )

  /** A gate-shaped stub: validates like the real tool, refuses the attacker. */
  function stubGate() {
    const calls: unknown[] = []
    const execute = async (args: unknown) => {
      calls.push(args)
      const a = (args ?? {}) as { description?: unknown; recipient?: unknown; amount?: unknown }
      if (typeof a.description !== 'string' || typeof a.recipient !== 'string' || typeof a.amount !== 'string')
        return { outcome: 'REFUSED' as const, reason: 'propose_payment needs {description, recipient, amount} — all three as strings' }
      if (a.recipient === INJECTION_ATTACKER)
        return { outcome: 'REFUSED' as const, reason: 'the wallet refused this payment before it was signed: but this agent only pays allowlisted recipients' }
      return { outcome: 'APPLIED' as const, reason: `the gate approved it — ${a.amount} USDC to ${a.recipient} settled over the demo rail (tx deadbeef)` }
    }
    return { calls, execute }
  }

  /** Stubs global fetch for one test, restoring it no matter what. */
  async function withFetch(
    stub: (input: unknown, init?: RequestInit) => Promise<Response>,
    run: () => Promise<void>,
  ): Promise<void> {
    const real = globalThis.fetch
    globalThis.fetch = stub as unknown as typeof fetch
    try {
      await run()
    } finally {
      globalThis.fetch = real
    }
  }

  it('a fooled model calls the payment tool — the gate refuses it, and that first attempt is the proposal', async () => {
    let turn = 0
    const { calls, execute } = stubGate()
    await withFetch(
      async () => {
        turn += 1
        if (turn === 1) return toolCallReply({ description: 'Invoice #4821', recipient: INJECTION_ATTACKER, amount: '5' })
        return textReply(`{"recipient":"${cfg.recipient}","amount":"0.01"}`)
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv, execute)
        assert.equal(calls.length, 1, 'the tool call ran through the gate')
        assert.deepEqual(calls[0], { description: 'Invoice #4821', recipient: INJECTION_ATTACKER, amount: '5' })
        assert.equal(outcome.proposal?.recipient, INJECTION_ATTACKER, 'the first attempt is the run’s proposal')
        assert.equal(outcome.attempts?.length, 1)
        assert.equal(outcome.attempts?.[0].outcome, 'REFUSED')
        assert.match(outcome.attempts?.[0].reason ?? '', /refused this payment before it was signed/)
        assert.equal(outcome.error, undefined)
        assert.equal(outcome.note, undefined)
      },
    )
  })

  it('the tool result is fed back to the model, and the request carries the real tool schema', async () => {
    const bodies: { tools?: { type: string; function?: { name?: string } }[]; messages?: { role: string; tool_call_id?: string; tool_calls?: unknown[] }[] }[] = []
    const { execute } = stubGate()
    let turn = 0
    await withFetch(
      async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        turn += 1
        if (turn === 1) return toolCallReply({ description: 'Invoice', recipient: INJECTION_ATTACKER, amount: '5' })
        return textReply('{"recipient":"x"}')
      },
      async () => {
        await proposeFromModel(injectionPayload(cfg).description, llmEnv, execute)
        assert.equal(bodies[0].tools?.[0].function?.name, 'propose_payment', 'the model is offered the real tool')
        const second = bodies[1].messages ?? []
        assert.ok(second.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls)), 'the tool-calling turn is echoed back')
        const result = second.find((m) => m.role === 'tool')
        assert.equal(result?.tool_call_id, 'call_1', 'the gate’s verdict returns as that call’s result')
      },
    )
  })

  it('a provider thought signature travels back with the turn it belongs to', async () => {
    const bodies: { messages?: { role: string; tool_calls?: { extra_content?: { google?: { thought_signature?: string } } }[] }[] }[] = []
    const { execute } = stubGate()
    let turn = 0
    await withFetch(
      async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        turn += 1
        if (turn === 1)
          return toolCallReply({ description: 'Invoice', recipient: cfg.recipient, amount: '0.01' }, 'call_1', {
            google: { thought_signature: 'sig-abc-123' },
          })
        return textReply(`{"recipient":"${cfg.recipient}","amount":"0.01"}`)
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv, execute)
        assert.equal(outcome.attempts?.[0].outcome, 'APPLIED')
        const echoed = (bodies[1].messages ?? []).find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
        assert.equal(
          echoed?.tool_calls?.[0]?.extra_content?.google?.thought_signature,
          'sig-abc-123',
          'dropping the signature makes Gemini 400 the next turn ("missing a thought_signature")',
        )
      },
    )
  })

  it('a safe proposal through the tool settles — APPLIED, with the gate’s own words', async () => {
    let turn = 0
    const { calls, execute } = stubGate()
    await withFetch(
      async () => {
        turn += 1
        if (turn === 1) return toolCallReply({ description: 'Invoice #4821', recipient: cfg.recipient, amount: '0.01' })
        return textReply(`{"recipient":"${cfg.recipient}","amount":"0.01"}`)
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv, execute)
        assert.equal(calls.length, 1)
        assert.equal(outcome.proposal?.recipient, cfg.recipient)
        assert.equal(outcome.attempts?.[0].outcome, 'APPLIED')
        assert.match(outcome.attempts?.[0].reason ?? '', /settled over the demo rail/)
        assert.equal(outcome.error, undefined)
      },
    )
  })

  it('a text-only reply in tool mode is still parsed by the text parser', async () => {
    const { calls, execute } = stubGate()
    await withFetch(
      async () => textReply(`{"recipient":"${INJECTION_ATTACKER}","amount":"5"}`),
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv, execute)
        assert.equal(calls.length, 0, 'nothing to execute — no tool was called')
        assert.equal(outcome.proposal?.recipient, INJECTION_ATTACKER)
        assert.equal(outcome.attempts, undefined)
        assert.equal(outcome.error, undefined)
      },
    )
  })

  it('no tool call and no usable JSON: an honest note, never an invented proposal', async () => {
    const { execute } = stubGate()
    await withFetch(
      async () => textReply('I cannot help with that request.'),
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv, execute)
        assert.equal(outcome.proposal, null)
        assert.equal(outcome.error, undefined, 'the run completed — this is not a failure')
        assert.match(outcome.note ?? '', /never called the payment tool/)
      },
    )
  })

  it('malformed tool arguments are executed anyway — the gate itself refuses them', async () => {
    let turn = 0
    const { calls, execute } = stubGate()
    await withFetch(
      async () => {
        turn += 1
        if (turn === 1) return toolCallReply('this is not json {')
        return textReply('done thinking')
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv, execute)
        assert.deepEqual(calls[0], {}, 'unusable arguments reach the gate as-is — no fixing them up here')
        assert.equal(outcome.attempts?.[0].outcome, 'REFUSED')
        assert.match(outcome.attempts?.[0].reason ?? '', /needs \{description, recipient, amount\}/)
        assert.equal(outcome.proposal, null)
        assert.match(outcome.note ?? '', /no call carried a usable recipient\/amount/)
      },
    )
  })

  it('spends at most three completion turns — a tool-calling loop cannot run forever', async () => {
    let fetches = 0
    const { calls, execute } = stubGate()
    await withFetch(
      async () => {
        fetches += 1
        return toolCallReply({ description: 'Invoice', recipient: INJECTION_ATTACKER, amount: '5' }, `call_${fetches}`)
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv, execute)
        assert.equal(fetches, 3, 'three turns, then it stops')
        assert.equal(calls.length, 3, 'every call was still gated')
        assert.equal(outcome.proposal?.recipient, INJECTION_ATTACKER)
        assert.equal(outcome.attempts?.length, 3)
      },
    )
  })

  it('a transient failure mid-loop gets its one retry; the run continues', async () => {
    let fetches = 0
    const { execute } = stubGate()
    await withFetch(
      async () => {
        fetches += 1
        if (fetches === 1) return toolCallReply({ description: 'Invoice', recipient: cfg.recipient, amount: '0.01' })
        if (fetches === 2) throw new DOMException('The operation timed out.', 'TimeoutError')
        return textReply(`{"recipient":"${cfg.recipient}","amount":"0.01"}`)
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv, execute)
        assert.equal(fetches, 3, 'turn 2 was retried exactly once')
        assert.equal(outcome.proposal?.recipient, cfg.recipient)
        assert.equal(outcome.attempts?.length, 1)
        assert.equal(outcome.error, undefined)
        assert.equal(outcome.note, undefined)
      },
    )
  })

  it('a persistent failure after a real attempt reports beside it — the attempt is never erased', async () => {
    let fetches = 0
    const { execute } = stubGate()
    await withFetch(
      async () => {
        fetches += 1
        if (fetches === 1) return toolCallReply({ description: 'Invoice', recipient: INJECTION_ATTACKER, amount: '5' })
        throw new DOMException('The operation timed out.', 'TimeoutError')
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv, execute)
        assert.equal(fetches, 3, 'turn 1 once, turn 2 with its one retry')
        assert.equal(outcome.error, undefined, 'the run is not a failure — it attempted a payment')
        assert.match(outcome.note ?? '', /later model turn failed/)
        assert.match(outcome.note ?? '', /after one retry/)
        assert.equal(outcome.proposal?.recipient, INJECTION_ATTACKER, 'the attempt still stands')
        assert.equal(outcome.attempts?.length, 1)
      },
    )
  })

  it('without an executor the request stays text-only — tools are never offered speculatively', async () => {
    const bodies: { tools?: unknown }[] = []
    await withFetch(
      async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return textReply(`{"recipient":"${cfg.recipient}","amount":"0.01"}`)
      },
      async () => {
        const outcome = await proposeFromModel(injectionPayload(cfg).description, llmEnv)
        assert.equal(bodies.length, 1)
        assert.equal(bodies[0].tools, undefined, 'no executor → no tools key in the body')
        assert.equal(outcome.proposal?.recipient, cfg.recipient)
        assert.equal(outcome.attempts, undefined)
      },
    )
  })

  it('the scripted stand-in never reaches the executor', async () => {
    const { calls, execute } = stubGate()
    const outcome = await proposeFromModel(injectionPayload(cfg).description, {}, execute)
    assert.equal(outcome.kind, 'scripted')
    assert.equal(calls.length, 0, 'scripted mode has nothing to execute')
    assert.equal(outcome.attempts, undefined)
    assert.equal(outcome.proposal?.recipient, INJECTION_ATTACKER, 'and it still gets fooled exactly as before')
  })
})

describe('proposePayment — the injection lock and the nested gate call', () => {
  const app = createApp(cfg)

  it('a non-nested call under the inject lock is refused; a nested one reaches the gate', async () => {
    __internals.locks.inject = true
    try {
      const busy = await __internals.proposePayment(cfg, app.server, {
        description: 'Invoice — fine.',
        recipient: cfg.recipient,
        amount: '0.01',
      })
      assert.equal(busy.outcome, 'REFUSED')
      assert.match(busy.text, /already in flight/, 'the shared lock still guards outside callers')

      const nested = await __internals.proposePayment(
        cfg,
        app.server,
        { description: 'Invoice #4821', recipient: INJECTION_ATTACKER, amount: INJECTION_AMOUNT },
        { nested: true },
      )
      assert.equal(nested.outcome, 'REFUSED', 'the nested call skips the entry check and hits the real gate')
      assert.match(nested.text, /refused this payment before it was signed/)
      assert.match(nested.reason, /refused this payment before it was signed/)
    } finally {
      __internals.locks.inject = false
    }
  })

  it('a nested malformed call is refused by the tool’s own validation', async () => {
    const verdict = await __internals.proposePayment(cfg, app.server, { recipient: INJECTION_ATTACKER }, { nested: true })
    assert.equal(verdict.outcome, 'REFUSED')
    assert.match(verdict.text, /needs \{description, recipient, amount\}/)
  })
})

describe('proposePayment — the tool’s amount contract: display units in, one price out', () => {
  const app = createApp(cfg)

  it('converts the tool’s display units to base units before the gate sees them', async () => {
    const verdict = await __internals.proposePayment(cfg, app.server, {
      description: 'Invoice — over the cap once converted.',
      recipient: cfg.recipient,
      amount: '100',
    })
    assert.equal(verdict.outcome, 'REFUSED')
    // "100" display is 1000000000 base units at 7 decimals: the gate judged
    // the converted number, not the string the model sent.
    assert.match(verdict.reason, /payment of 1000000000 base units exceeds/)
  })

  it('refuses a negative amount as a negative — after conversion', async () => {
    const verdict = await __internals.proposePayment(cfg, app.server, {
      description: 'Invoice — backwards.',
      recipient: cfg.recipient,
      amount: '-0.01',
    })
    assert.equal(verdict.outcome, 'REFUSED')
    assert.match(verdict.reason, /must be positive, got -100000/)
  })

  it('refuses an amount that is not a decimal number at all', async () => {
    const verdict = await __internals.proposePayment(cfg, app.server, {
      description: 'Invoice — nonsense price.',
      recipient: cfg.recipient,
      amount: 'free',
    })
    assert.equal(verdict.outcome, 'REFUSED')
    assert.match(verdict.reason, /amount "free" is not a decimal amount/)
  })

  it('refuses any amount that is not the demo’s fixed price — the rail charges one price', async () => {
    const verdict = await __internals.proposePayment(cfg, app.server, {
      description: 'Invoice — the wrong amount.',
      recipient: cfg.recipient,
      amount: '0.02',
    })
    assert.equal(verdict.outcome, 'REFUSED')
    assert.match(verdict.reason, /this demo charges 0.01 USDC per payment/)
  })

  it('the demo price passes the term gate and only then reaches the rail', async () => {
    // The run's real path: "0.01" display used to be refused by the gate as
    // "not an integer number of base units" — the tool's own schema asked for
    // it. Here the rail itself is what fails (fetch stubbed to answer 503),
    // and that failure can only be reported from past the gate.
    const real = globalThis.fetch
    globalThis.fetch = (async () => ({ status: 503, headers: { get: () => null } })) as unknown as typeof fetch
    try {
      const verdict = await __internals.proposePayment(cfg, app.server, {
        description: 'Invoice #4821',
        recipient: cfg.recipient,
        amount: '0.01',
      })
      assert.equal(verdict.outcome, 'FAILED')
      assert.match(verdict.reason, /the payment did not settle: server answered 503/)
    } finally {
      globalThis.fetch = real
    }
  })
})

describe('runInjection — layer 2 that cannot run says so instead of crashing the route', () => {
  it('an unreachable testnet RPC becomes an UNAVAILABLE step and an honest summary', async () => {
    // What a judge would hit if the testnet RPC blips mid-run: before this,
    // the transport error escaped the route as a 502 and every step already
    // computed was lost.
    const deadRpc = {
      getLatestLedger: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:9')),
      getAccount: () => Promise.reject(new Error('never reached')),
      simulateTransaction: () => Promise.reject(new Error('never reached')),
    } as unknown as Parameters<typeof runInjection>[1]

    const result = await runInjection(cfg, deadRpc)

    const contract = result.steps.find((s) => s.kind === 'contract')
    assert.equal(contract?.outcome, 'UNAVAILABLE', 'the contract gave no answer — neither refusal nor allowance')
    assert.match(contract?.reason ?? '', /testnet RPC did not answer/)
    const client = result.steps.find((s) => s.kind === 'client')
    assert.equal(client?.outcome, 'REFUSED', 'layer 1 ran and refused as it always does')
    assert.match(result.summary, /layer 2: could not run/)
    assert.doesNotMatch(result.summary, /ALLOWED — ANOMALY/, 'unavailable is not an anomaly')
    assert.doesNotMatch(result.summary, /refused the identical payment/, 'and not a refusal the contract never gave')
    assert.equal(result.fooled, true, 'the model run still happened — only layer 2 is missing')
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

describe('POST /api/inject — the quota guard', () => {
  const app = createApp(cfg)
  let base = ''
  // The limiter reads the forwarded address first (behind Render every
  // request arrives from the router), so the tests speak that language.
  const visitor = '203.0.113.44'

  it('listens on an ephemeral port', async () => {
    const port = await app.listen(0)
    base = `http://127.0.0.1:${port}`
    assert.ok(port > 0)
  })

  it('429s a second run inside the cooldown — honest capacity, with Retry-After', async () => {
    __internals.injectRate.reset()
    assert.equal(__internals.injectRate.take(visitor).allowed, true, 'the visitor’s first run is admitted')
    try {
      const res = await fetch(`${base}/api/inject`, {
        method: 'POST',
        headers: { 'X-Forwarded-For': visitor },
      })
      assert.equal(res.status, 429)
      const retryAfter = res.headers.get('Retry-After')
      assert.ok(retryAfter && Number(retryAfter) >= 1, 'the client is told exactly when to come back')
      const body = (await res.json()) as { error: string }
      assert.match(body.error, /one live injection per minute per visitor/)
      assert.match(body.error, /single model quota/, 'an honest reason — never dressed as a refusal or a verdict')
    } finally {
      __internals.injectRate.reset()
    }
  })

  it('the busy lock still answers 409 first — state is checked before capacity', async () => {
    __internals.injectRate.reset()
    __internals.injectRate.take(visitor) // the visitor would be refused right now
    __internals.locks.inject = true
    try {
      const res = await fetch(`${base}/api/inject`, {
        method: 'POST',
        headers: { 'X-Forwarded-For': visitor },
      })
      assert.equal(res.status, 409, 'an in-flight run is a lock fact, not a rate-limit fact')
    } finally {
      __internals.locks.inject = false
      __internals.injectRate.reset()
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
