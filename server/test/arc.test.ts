import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { scValToBigInt, StrKey, xdr } from '@stellar/stellar-sdk'
import { matchesExpectation } from '../src/arc.js'
import type { ChargeResult } from '../src/agent.js'
import type { Config } from '../src/config.js'
import { createApp, __internals } from '../src/http.js'
import { INJECTION_ATTACKER } from '../src/inject.js'
import { policyScVal, readPolicyFile, type PolicyJson } from '../src/policy.js'
import { NETWORK, agent, recipientKp, usdc, wallet } from './helpers.js'

/**
 * The full-demo arc's offline tests: the policy builder it swaps on-chain,
 * the expectation check that decides whether a step matched the contract,
 * and the route's fail-closed gates (busy lock, missing owner key).
 *
 * The arc itself talks to testnet; what can be proven without a network is
 * proven here — every refusal path of the pure logic has a case.
 */

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts')

const goodPolicy: PolicyJson = {
  daily_budget: '500000',
  window_secs: 300,
  token_allowlist: [usdc],
  recipient_allowlist: [recipientKp.publicKey()],
  risk_threshold: 70,
}

function field(map: xdr.ScVal, key: string): xdr.ScVal {
  assert.equal(map.type, 'scvMap')
  const entry = map.map?.find((e) => e.key.type === 'scvSymbol' && e.key.sym.toString() === key)
  assert.ok(entry, `struct has no field "${key}"`)
  return entry.val
}

describe('policyScVal', () => {
  it('builds the struct with lexically-sorted keys (Soroban rejects unsorted maps)', () => {
    const val = policyScVal(goodPolicy)
    assert.equal(val.type, 'scvMap')
    const keys = val.map?.map((e) => (e.key.type === 'scvSymbol' ? e.key.sym.toString() : '')) ?? []
    assert.deepEqual(keys, ['daily_budget', 'recipient_allowlist', 'risk_threshold', 'token_allowlist', 'window_secs'])
    assert.deepEqual(keys, [...keys].sort())
  })

  it('encodes the field types the contract reads', () => {
    const val = policyScVal(goodPolicy)
    assert.equal(field(val, 'daily_budget').type, 'scvI128')
    assert.equal(field(val, 'window_secs').type, 'scvU32')
    assert.equal(field(val, 'risk_threshold').type, 'scvU32')
    assert.equal(field(val, 'token_allowlist').type, 'scvVec')
    assert.equal(field(val, 'recipient_allowlist').type, 'scvVec')
    assert.equal(scValToBigInt(field(val, 'daily_budget')), 500000n)
    assert.equal(Number(scValToBigInt(field(val, 'window_secs'))), 300)
  })

  it('refuses a policy that could never enforce (contract would trap as InvalidPolicy #11)', () => {
    assert.throws(() => policyScVal({ ...goodPolicy, window_secs: 0 }), /window_secs must be a positive integer/)
    assert.throws(() => policyScVal({ ...goodPolicy, daily_budget: '0' }), /daily_budget must be positive/)
    assert.throws(() => policyScVal({ ...goodPolicy, daily_budget: '-5' }), /daily_budget must be positive/)
    assert.throws(
      () => policyScVal({ ...goodPolicy, risk_threshold: 101 }),
      /risk_threshold must be an integer between 0 and 100/,
    )
    assert.throws(
      () => policyScVal({ ...goodPolicy, risk_threshold: 70.5 }),
      /risk_threshold must be an integer between 0 and 100/,
    )
    assert.throws(() => policyScVal({ ...goodPolicy, token_allowlist: [] }), /token_allowlist must list at least one/)
    assert.throws(
      () => policyScVal({ ...goodPolicy, recipient_allowlist: [] }),
      /recipient_allowlist must list at least one/,
    )
    assert.throws(() => policyScVal({ ...goodPolicy, daily_budget: 'lots' }), SyntaxError)
  })
})

describe('policy files', () => {
  it('names a missing file instead of failing obscurely', () => {
    assert.throws(() => readPolicyFile(path.join(scriptsDir, 'does-not-exist.json')), /could not read policy file/)
  })

  it('every shipped policy parses and builds a valid struct', () => {
    for (const name of ['policy.json', 'policy-demo.json', 'policy-tight.json', 'policy-wide.json']) {
      const policy = readPolicyFile(path.join(scriptsDir, name))
      assert.doesNotThrow(() => policyScVal(policy), name)
    }
  })

  it('demo policies self-heal: 5-minute window, never the 24h trap', () => {
    for (const name of ['policy.json', 'policy-demo.json', 'policy-tight.json', 'policy-wide.json']) {
      const policy = readPolicyFile(path.join(scriptsDir, name))
      assert.equal(policy.window_secs, 300, `${name} must use the 300s demo window`)
    }
  })

  it('the demo policy allowlists three merchants, primary first — never the attacker', () => {
    const policy = readPolicyFile(path.join(scriptsDir, 'policy-demo.json'))
    assert.equal(policy.recipient_allowlist.length, 3, 'several merchants so the allowlist reads as owner policy, not a hardcode')
    // The arc pays cfg.recipient (= this primary entry), so the scorer has
    // already seen it: S1 stays silent and the arc's 80 ≥ 70 math is unchanged.
    assert.equal(policy.recipient_allowlist[0], 'GD7AFNRJPWN5VQYWMXULUCJHTHUNJBK7WKRJX7HKCR6L3GSCZJ5SDKYM')
    assert.ok(
      !policy.recipient_allowlist.includes(INJECTION_ATTACKER),
      'the injection attacker must never be allowlisted',
    )
  })
})

describe('matchesExpectation — did the chain answer what the arc claimed', () => {
  const reason = (code: number): ChargeResult => ({
    paid: false,
    status: 0,
    reason: `some gate text (contract error #${code})`,
  })

  it('accepts a settled payment when the arc expects one', () => {
    assert.equal(matchesExpectation({ paid: true, status: 200 }, { paid: true }), true)
  })

  it('rejects a refusal where the arc expected a settlement', () => {
    assert.equal(matchesExpectation(reason(2), { paid: true }), false)
    assert.equal(matchesExpectation({ paid: false, status: 0, reason: 'no reason' }, { paid: true }), false)
  })

  it('accepts a refusal only for the exact contract error the step names', () => {
    assert.equal(matchesExpectation(reason(2), { paid: false, code: 2 }), true)
    assert.equal(matchesExpectation(reason(7), { paid: false, code: 2 }), false)
    assert.equal(matchesExpectation(reason(1), { paid: false, code: 10 }), false)
  })

  it('rejects a settlement where the arc expected a refusal', () => {
    assert.equal(matchesExpectation({ paid: true, status: 200 }, { paid: false, code: 2 }), false)
  })

  it('rejects a reasonless refusal — an unexplained failure proves nothing', () => {
    assert.equal(matchesExpectation({ paid: false, status: 0 }, { paid: false, code: 7 }), false)
  })
})

describe('POST /api/demo gates', () => {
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

  const app = createApp(cfg)
  let base = ''

  it('listens on an ephemeral port', async () => {
    const port = await app.listen(0)
    base = `http://127.0.0.1:${port}`
    assert.ok(port > 0)
  })

  it('503s without OWNER_SECRET — no arc starts half-configured', async () => {
    const saved = process.env.OWNER_SECRET
    delete process.env.OWNER_SECRET
    try {
      const res = await fetch(`${base}/api/demo`, { method: 'POST' })
      assert.equal(res.status, 503)
      const body = (await res.json()) as { error: string }
      assert.match(body.error, /OWNER_SECRET/)
    } finally {
      if (saved !== undefined) process.env.OWNER_SECRET = saved
    }
  })

  it('409s while an arc is already in flight — one arc at a time', async () => {
    __internals.locks.arc = true
    try {
      const res = await fetch(`${base}/api/demo`, { method: 'POST' })
      assert.equal(res.status, 409)
    } finally {
      __internals.locks.arc = false
    }
  })

  it('409s a single payment while the arc holds the lock', async () => {
    __internals.locks.arc = true
    try {
      const res = await fetch(`${base}/api/charge`, { method: 'POST' })
      assert.equal(res.status, 409)
    } finally {
      __internals.locks.arc = false
    }
  })

  it('closes the test server', async () => {
    app.handler.closeAllConnections()
    await new Promise<void>((resolve) => app.handler.close(() => resolve()))
  })
})
