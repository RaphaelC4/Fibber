import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Account, Keypair, StrKey } from '@stellar/stellar-sdk'
import type { xdr } from '@stellar/stellar-sdk'
import type { Config } from '../src/config.js'
import type { TtlCheckResult, TtlKeeperRpc } from '../src/ttl-keeper.js'
import {
  TTL_EXTEND_TO_LEDGERS,
  TTL_KEEPER_INTERVAL_MS,
  TTL_MIN_REMAINING_LEDGERS,
  buildTtlKeys,
  contractCodeKey,
  needsExtension,
  runTtlCheck,
  startTtlKeeper,
  tokenBalanceKey,
  wasmHashOf,
} from '../src/ttl-keeper.js'

/**
 * The hosted-demo TTL keeper: contract entries are persistent and expire on
 * testnet after 7 days. A payment does not renew the wallet/scorer instances
 * or their WASM, so once they archive the next payment carries a restore fee
 * (or fails to build). The keeper reads the TTLs and extends only when the
 * nearest expiry is inside the safety window.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const WALLET_WASM = 'a1'.repeat(32)
const SCORER_WASM = 'b2'.repeat(32)
const signer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9))
const recipient = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 21))

function testConfig(): Config {
  return {
    mppSecretKey: 'x'.repeat(40),
    rpcUrl: 'https://rpc.invalid',
    passphrase: 'Test SDF Network ; September 2015',
    wallet: StrKey.encodeContract(Buffer.alloc(32, 1)),
    scorer: StrKey.encodeContract(Buffer.alloc(32, 2)),
    agentSecret: signer.secret(),
    agentPublic: signer.publicKey(),
    recipient: recipient.publicKey(),
    usdc: StrKey.encodeContract(Buffer.alloc(32, 3)),
    decimals: 7,
    price: '0.01',
    agentMax: '10',
    port: 8787,
  }
}

function keyOfWallet(cfg: Config): xdr.LedgerKey {
  return tokenBalanceKey(cfg.usdc, cfg.wallet)
}

type FakeRpcOptions = {
  latest: number
  /** Remaining ledgers per named key; omitted keys are missing from the RPC. */
  remaining?: Partial<Record<'wallet instance' | 'scorer instance' | 'wallet code' | 'scorer code' | 'wallet USDC balance', number>>
  sendStatus?: string
  pollStatus?: string
}

function fakeRpc(cfg: Config, options: FakeRpcOptions) {
  const specs = buildTtlKeys(cfg, { wallet: WALLET_WASM, scorer: SCORER_WASM })
  const remaining = options.remaining ?? {}
  const prepared: unknown[] = []
  const sent: unknown[] = []
  const polls: string[] = []

  const entries = specs.flatMap((spec) => {
    const left = remaining[spec.name as keyof typeof remaining]
    if (left === undefined) return []
    return [{ key: spec.key, liveUntilLedgerSeq: options.latest + left }]
  })

  const rpc = {
    async getLatestLedger() {
      return { sequence: options.latest }
    },
    async getContractInstance(id: string) {
      const wasm = id === cfg.wallet ? WALLET_WASM : id === cfg.scorer ? SCORER_WASM : null
      if (!wasm) throw new Error(`unknown contract ${id}`)
      return { executable: { type: 'contractExecutableWasm', wasmHash: { value: Buffer.from(wasm, 'hex') } } }
    },
    async getLedgerEntries(..._keys: xdr.LedgerKey[]) {
      return { entries, latestLedger: options.latest }
    },
    async getAccount(accountId: string) {
      return new Account(accountId, '1')
    },
    async prepareTransaction(tx: unknown) {
      prepared.push(tx)
      return tx
    },
    async sendTransaction(tx: unknown) {
      sent.push(tx)
      return { status: options.sendStatus ?? 'PENDING', hash: 'extend-tx-hash' }
    },
    async pollTransaction(hash: string) {
      polls.push(hash)
      return { status: options.pollStatus ?? 'SUCCESS', txHash: hash }
    },
  }

  return {
    rpc: rpc as unknown as TtlKeeperRpc,
    prepared,
    sent,
    polls,
    keys: specs.map((spec) => spec.key),
  }
}

describe('ttl-keeper helpers — keys, hashes, thresholds', () => {
  it('reads the RPC instance hashes and rejects non-WASM shapes', () => {
    assert.equal(
      wasmHashOf({ executable: { type: 'contractExecutableWasm', wasmHash: { value: Buffer.from(WALLET_WASM, 'hex') } } }),
      WALLET_WASM,
      'the real RPC shape wraps the 32-byte hash in an object with .value',
    )
    assert.equal(wasmHashOf({ executable: { wasm: SCORER_WASM } }), SCORER_WASM, 'serialized { wasm } shape')
    assert.equal(wasmHashOf({ executable: { type: 'contractExecutableStellarAsset' } }), null)
    assert.equal(wasmHashOf({}), null)
  })

  it('builds five distinct persistent TTL keys covering both instances, both WASM blobs and the wallet balance', () => {
    const cfg = testConfig()
    const specs = buildTtlKeys(cfg, { wallet: WALLET_WASM, scorer: SCORER_WASM })
    assert.deepEqual(
      specs.map((spec) => spec.name),
      ['wallet instance', 'scorer instance', 'wallet code', 'scorer code', 'wallet USDC balance'],
    )
    const encoded = specs.map((spec) => spec.key.toXDR('base64'))
    assert.equal(new Set(encoded).size, 5, 'every key is distinct')
    assert.equal(specs[2].key.toXDR('base64'), contractCodeKey(WALLET_WASM).toXDR('base64'))
    assert.equal(specs[4].key.toXDR('base64'), keyOfWallet(cfg).toXDR('base64'))
  })

  it('extends only when the nearest expiry is inside the safety window', () => {
    assert.equal(needsExtension(TTL_MIN_REMAINING_LEDGERS - 1, TTL_MIN_REMAINING_LEDGERS), true)
    assert.equal(needsExtension(TTL_MIN_REMAINING_LEDGERS, TTL_MIN_REMAINING_LEDGERS), false)
    assert.equal(needsExtension(TTL_MIN_REMAINING_LEDGERS + 1, TTL_MIN_REMAINING_LEDGERS), false)
  })

  it('pins the published testnet facts: 7-day cap, 3-day warning window, hourly checks', () => {
    assert.equal(TTL_EXTEND_TO_LEDGERS, 120_960, '120,960 ledgers × 5 s = 7 days')
    assert.equal(TTL_MIN_REMAINING_LEDGERS, 51_840, '3 days at 5 s per ledger')
    assert.ok(TTL_MIN_REMAINING_LEDGERS < TTL_EXTEND_TO_LEDGERS, 'warn well before the cap')
    assert.ok(TTL_KEEPER_INTERVAL_MS > 0 && TTL_KEEPER_INTERVAL_MS <= 6 * 60 * 60 * 1000)
  })
})

describe('runTtlCheck — reads TTLs, extends only when needed', () => {
  it('does nothing while every entry is comfortably alive', async () => {
    const cfg = testConfig()
    const fake = fakeRpc(cfg, {
      latest: 1_000,
      remaining: {
        'wallet instance': 80_000,
        'scorer instance': 80_001,
        'wallet code': 70_000,
        'scorer code': 70_001,
        'wallet USDC balance': 200_000,
      },
    })
    const lines: string[] = []
    const result = await runTtlCheck(cfg, fake.rpc, { log: (line) => lines.push(line) })

    assert.equal(result.extended, false)
    assert.equal(result.checkedAtLedger, 1_000)
    assert.equal(result.entries.length, 5)
    assert.equal(result.minRemainingLedgers, 70_000, 'the minimum across all monitored entries drives the decision')
    assert.equal(result.missing.length, 0)
    assert.equal(fake.prepared.length, 0, 'no transaction is built or sent when TTLs are healthy')
    assert.match(lines.join('\n'), /ttl keeper: ok/)
  })

  it('extends all TTL-bearing entries when any one is inside the window, signs with the agent, and waits for SUCCESS', async () => {
    const cfg = testConfig()
    const fake = fakeRpc(cfg, {
      latest: 2_000,
      remaining: {
        'wallet instance': 80_000,
        'scorer instance': 80_000,
        'wallet code': 1_000,
        'scorer code': 80_000,
        'wallet USDC balance': 200_000,
      },
    })
    const lines: string[] = []
    const result = await runTtlCheck(cfg, fake.rpc, { log: (line) => lines.push(line) })

    assert.equal(result.extended, true)
    assert.equal(result.minRemainingLedgers, 1_000)
    assert.equal(result.txHash, 'extend-tx-hash')
    assert.equal(result.txStatus, 'SUCCESS')
    assert.equal(fake.prepared.length, 1)
    assert.equal(fake.sent.length, 1)
    assert.deepEqual(fake.polls, ['extend-tx-hash'])
    assert.match(lines.join('\n'), /extending 5 entries/)

    const tx = fake.sent[0] as {
      operations: Array<{ type: string; extendTo?: number }>
      signatures: unknown[]
      toXDR(format: string): string
    }
    assert.equal(tx.operations.length, 1)
    assert.equal(tx.operations[0].type, 'extendFootprintTtl')
    assert.equal(tx.operations[0].extendTo, TTL_EXTEND_TO_LEDGERS, 'extendTo is a duration in ledgers, not an absolute ledger')
    assert.equal(tx.signatures.length, 1, 'the transaction is signed by the agent key')

    // The footprint must contain exactly the entries being extended, in read-only.
    const env = (tx as any).toEnvelope() as any
    const envTx = env.value.tx.value ?? env.value.tx
    const sd = envTx.ext.sorobanData ?? envTx.ext.value?.sorobanData
    const sdValue = sd.value ?? sd
    const resources = sdValue.resources.value ?? sdValue.resources
    const fp = resources.footprint.value ?? resources.footprint
    assert.equal(fp.readOnly.length, 5, 'all five monitored entries are in the read-only footprint')
    assert.equal(fp.readWrite.length, 0, 'extendFootprintTtl takes no read-write entries')
  })

  it('tolerates a missing balance entry but still extends the entries it found', async () => {
    const cfg = testConfig()
    const fake = fakeRpc(cfg, {
      latest: 3_000,
      remaining: {
        'wallet instance': 10_000,
        'scorer instance': 10_000,
        'wallet code': 10_000,
        'scorer code': 10_000,
        // wallet USDC balance omitted: the RPC returned no entry for it
      },
    })
    const lines: string[] = []
    const result = await runTtlCheck(cfg, fake.rpc, { log: (line) => lines.push(line) })

    assert.equal(result.entries.length, 4)
    assert.deepEqual(result.missing, ['wallet USDC balance'])
    assert.equal(result.extended, true)
    assert.equal(fake.sent.length, 1)
    assert.match(lines.join('\n'), /no TTL exposed for: wallet USDC balance/)
  })

  it('fails loudly when the RPC rejects the extension or the transaction does not succeed', async () => {
    const cfg = testConfig()
    const remaining = {
      'wallet instance': 1_000,
      'scorer instance': 1_000,
      'wallet code': 1_000,
      'scorer code': 1_000,
      'wallet USDC balance': 1_000,
    }
    await assert.rejects(
      runTtlCheck(cfg, fakeRpc(cfg, { latest: 1_000, remaining, sendStatus: 'ERROR' }).rpc, { log: () => {} }),
      /rejected the TTL extension \(ERROR\)/,
    )
    await assert.rejects(
      runTtlCheck(cfg, fakeRpc(cfg, { latest: 1_000, remaining, pollStatus: 'FAILED' }).rpc, { log: () => {} }),
      /ended with status FAILED/,
    )
  })

  it('fails loudly when a contract instance reports no WASM hash', async () => {
    const cfg = testConfig()
    const fake = fakeRpc(cfg, { latest: 1_000 })
    const broken = {
      ...fake.rpc,
      async getContractInstance() {
        return { executable: { type: 'contractExecutableStellarAsset' } }
      },
    } as unknown as TtlKeeperRpc
    await assert.rejects(runTtlCheck(cfg, broken), /wallet contract instance has no WASM hash/)
  })
})

describe('startTtlKeeper — scheduled checks, never fatal', () => {
  const cfg = testConfig()
  const healthy: TtlCheckResult = {
    checkedAtLedger: 1,
    entries: [],
    missing: [],
    minRemainingLedgers: 100_000,
    thresholdLedgers: TTL_MIN_REMAINING_LEDGERS,
    extended: false,
  }

  it('arms nothing unless explicitly enabled — local dev and tests send no transactions', () => {
    let calls = 0
    const keeper = startTtlKeeper(cfg, {} as TtlKeeperRpc, {
      runCheck: async () => {
        calls += 1
        return healthy
      },
    })
    assert.equal(keeper, null)
    assert.equal(calls, 0)
  })

  it('checks immediately, repeats on the interval, and stop() ends it', async () => {
    let calls = 0
    const keeper = startTtlKeeper(cfg, {} as TtlKeeperRpc, {
      enabled: true,
      intervalMs: 20,
      runCheck: async () => {
        calls += 1
        return healthy
      },
    })
    assert.ok(keeper)
    assert.equal(calls, 0, 'the first check is deferred through the promise queue')
    await sleep(5)
    assert.equal(calls, 1, 'the boot check runs immediately')
    await sleep(60)
    assert.ok(calls >= 2, 'the check repeats on the interval')
    keeper.stop()
    const settled = calls
    await sleep(50)
    assert.equal(calls, settled, 'stop() cancels the interval')
  })

  it('logs a failed check instead of throwing, and does not overlap slow checks', async () => {
    let calls = 0
    const lines: string[] = []
    let release: (() => void) | undefined
    const keeper = startTtlKeeper(cfg, {} as TtlKeeperRpc, {
      enabled: true,
      intervalMs: 10,
      log: (line) => lines.push(line),
      runCheck: async () => {
        calls += 1
        if (calls === 1) throw new Error('rpc unreachable')
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return healthy
      },
    })
    assert.ok(keeper)
    await sleep(5)
    assert.equal(calls, 1)
    assert.match(lines.join('\n'), /ttl keeper check failed: rpc unreachable/)

    await sleep(35)
    assert.equal(calls, 2, 'a slow check blocks the next tick instead of overlapping it')
    release?.()
    keeper.stop()
  })
})
