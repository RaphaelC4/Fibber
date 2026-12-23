import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Errors } from 'mppx'
import { Address, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk'
import { GATE_REASONS, RISK_REASONS, mapSimulationError, mapSimulationFailure } from '../src/chain.js'
import { fromBaseUnits, toBaseUnits } from '../src/descriptor.js'
import { challengeExpirySeconds, checkTransferEvents, expectedTransfer } from '../src/settle.js'
import { inspectTransfer, requireWalletDid } from '../src/verify.js'
import type { Config } from '../src/config.js'
import {
  AMOUNT,
  MAX_TIME,
  NETWORK,
  NOW,
  agent,
  baseExpected,
  buildFeeBumpPayload,
  buildPayload,
  otherToken,
  otherWallet,
  recipientKp,
  stranger,
  usdc,
  wallet,
} from './helpers.js'

/**
 * Refusal-first suite for the static credential inspector.
 *
 * Every refusal test starts from the envelope the honest agent submits and
 * breaks exactly one property, then asserts three things: the error is a 402
 * `verification-failed` problem, its `detail` names the specific reason, and
 * the reason matches the branch that should have fired. A gate that refuses
 * for the wrong reason is as much a bug as one that accepts.
 */

function refused(run: () => unknown, pattern: RegExp): void {
  let thrown: unknown
  try {
    run()
  } catch (error) {
    thrown = error
  }
  assert.ok(
    thrown instanceof Errors.VerificationFailedError,
    `expected a 402 VerificationFailedError, got: ${String(thrown)}`,
  )
  const problem = thrown.toProblemDetails()
  assert.equal(problem.status, 402)
  assert.equal(problem.type, 'https://paymentauth.org/problems/verification-failed')
  assert.match(problem.detail, pattern)
  assert.match(problem.detail, /^Payment verification failed: .*\.$/)
}

/** The testnet USDC contract as the32-byte contract id inside an event. */
function contractIdOf(contract: string): xdr.ContractId {
  return xdr.ContractId.fromXdrObject(StrKey.decodeContract(contract))
}

function transferEvent(
  overrides: { contract?: string; from?: string; to?: string; amount?: bigint } = {},
): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: contractIdOf(overrides.contract ?? usdc),
      type: xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [
            xdr.ScVal.scvSymbol('transfer'),
            Address.fromString(overrides.from ?? wallet).toScVal(),
            Address.fromString(overrides.to ?? recipientKp.publicKey()).toScVal(),
          ],
          data: nativeToScVal(overrides.amount ?? AMOUNT, { type: 'i128' }),
        }),
      ),
    }),
  })
}

/** A synthetic Config for the route-level expectation checks (no env needed). */
const cfg = {
  wallet,
  agentPublic: agent.publicKey(),
  recipient: recipientKp.publicKey(),
  usdc,
  passphrase: NETWORK,
} as unknown as Config

describe('inspectTransfer: accepts exactly one shape', () => {
  it('accepts the honest agent payment and reports what settlement needs', async () => {
    const info = inspectTransfer(await buildPayload(), baseExpected())
    assert.equal(info.source, agent.publicKey())
    assert.equal(info.maxTime, MAX_TIME)
    assert.equal(info.authEntries, 1)
    assert.equal(info.signatureExpirationLedger, 1_000)
    assert.equal(info.hash.length, 64) // sha256, hex-encoded
    assert.match(info.hash, /^[0-9a-f]+$/)
    assert.ok(info.nonce > 0n, 'nonce must be positive')
    assert.ok(info.nonce < 2n ** 62n, 'nonce must fit the protocol limit')
  })

  it('accepts a challenge with no expiry when the transaction still has bounds', async () => {
    const payload = await buildPayload({ timebounds: [0, NOW + 9_999] })
    const info = inspectTransfer(payload, baseExpected({ challengeExpiresSeconds: undefined }))
    assert.equal(info.maxTime, NOW + 9_999)
  })
})

describe('inspectTransfer: refuses malformed envelopes', () => {
  it('refuses a payload that is not a transaction envelope', () => {
    refused(() => inspectTransfer('this-is-not-xdr', baseExpected()), /not a decodable transaction envelope/)
  })

  it('refuses a fee-bump envelope', async () => {
    const payload = await buildFeeBumpPayload()
    refused(() => inspectTransfer(payload, baseExpected()), /fee-bump transactions are not accepted/)
  })
})

describe('inspectTransfer: refuses transactions without a live deadline', () => {
  it('refuses an envelope with no time bounds at all', async () => {
    const payload = await buildPayload({ timebounds: null })
    refused(() => inspectTransfer(payload, baseExpected()), /has no time bounds/)
  })

  it('refuses an envelope whose deadline already passed', async () => {
    const payload = await buildPayload({ timebounds: [0, NOW] })
    refused(() => inspectTransfer(payload, baseExpected()), /already expired: timeBounds\.maxTime/)
  })

  it('refuses an envelope that outlives the challenge', async () => {
    const payload = await buildPayload({ timebounds: [0, MAX_TIME + 100] })
    refused(() => inspectTransfer(payload, baseExpected()), /outlives the challenge expiry/)
  })
})

describe('inspectTransfer: refuses value mismatches', () => {
  it('refuses an amount other than the issued charge', async () => {
    const payload = await buildPayload({ amount: AMOUNT + 1n })
    refused(
      () => inspectTransfer(payload, baseExpected()),
      /transfer amount 100001 base units does not match the issued charge of 100000/,
    )
  })

  it('refuses a payment to anyone other than the route merchant', async () => {
    const payload = await buildPayload({ to: stranger.publicKey() })
    refused(() => inspectTransfer(payload, baseExpected()), /but this route pays only/)
  })

  it('refuses a debit from any account other than the wallet', async () => {
    const payload = await buildPayload({ from: otherWallet })
    refused(() => inspectTransfer(payload, baseExpected()), /but this route pays from the wallet/)
  })

  it('refuses a transfer on a token the route does not charge for', async () => {
    const payload = await buildPayload({ token: otherToken })
    refused(
      () => inspectTransfer(payload, baseExpected()),
      /transfer is on token .* but this route charges only/,
    )
  })

  it('refuses a contract function that is not transfer', async () => {
    const payload = await buildPayload({ functionName: 'approve' })
    refused(() => inspectTransfer(payload, baseExpected()), /not "transfer"/)
  })

  it('refuses an envelope carrying more than one operation', async () => {
    const payload = await buildPayload({ operations: 2 })
    refused(
      () => inspectTransfer(payload, baseExpected()),
      /must contain exactly one operation, got 2/,
    )
  })
})

describe('inspectTransfer: refuses fee and identity tricks', () => {
  it('refuses the sponsored all-zero source account', async () => {
    const allZero = StrKey.encodeEd25519PublicKey(Buffer.alloc(32))
    const payload = await buildPayload({ source: allZero, signWith: null })
    refused(() => inspectTransfer(payload, baseExpected()), /sponsored all-zero source account/)
  })

  it('refuses an unsigned envelope', async () => {
    const payload = await buildPayload({ signWith: null })
    refused(() => inspectTransfer(payload, baseExpected()), /carries no signature/)
  })

  it('refuses an envelope signed by a key that does not hold the source', async () => {
    const payload = await buildPayload({ signWith: stranger })
    refused(
      () => inspectTransfer(payload, baseExpected()),
      /signature does not verify against its source account/,
    )
  })
})

describe('inspectTransfer: refuses authorization that is not the agent for this wallet', () => {
  it('refuses a transaction with no authorization entry', async () => {
    const payload = await buildPayload({ auth: 'none' })
    refused(
      () => inspectTransfer(payload, baseExpected()),
      /carries 0 authorization entries, expected exactly 1/,
    )
  })

  it('refuses plain address credentials instead of CAP-71 delegates', async () => {
    const payload = await buildPayload({ auth: 'plain' })
    refused(() => inspectTransfer(payload, baseExpected()), /requires CAP-71 delegated credentials/)
  })

  it('refuses an authorization rooted at any other contract', async () => {
    const payload = await buildPayload({ auth: 'wrong-root' })
    refused(() => inspectTransfer(payload, baseExpected()), /authorization is rooted at .* but the paying wallet/)
  })

  it('refuses a delegate entry the agent never signed', async () => {
    const payload = await buildPayload({ auth: 'unsigned' })
    refused(() => inspectTransfer(payload, baseExpected()), /did not sign this authorization entry/)
  })

  it('refuses a delegate that is not the configured agent', async () => {
    const payload = await buildPayload({ auth: 'wrong-delegate' })
    refused(
      () => inspectTransfer(payload, baseExpected()),
      /but only the agent .* may propose a spend/,
    )
  })

  it('refuses an authorization that covers a different call than the charge', async () => {
    const payload = await buildPayload({ auth: 'approve' })
    refused(
      () => inspectTransfer(payload, baseExpected()),
      /does not cover exactly the issued transfer/,
    )
  })
})

describe('requireWalletDid: the credential names the paying wallet', () => {
  const did = `did:pkh:stellar:testnet:${wallet}`

  it('accepts the DID of this route\u2019s wallet', () => {
    requireWalletDid(did, wallet, 'testnet')
  })

  it('refuses a credential with no source at all', () => {
    refused(() => requireWalletDid(undefined, wallet, 'testnet'), /missing `source`/)
  })

  it('refuses a DID that is not did:pkh:stellar', () => {
    refused(() => requireWalletDid('did:pkh:eip155:1:0xabc', wallet, 'testnet'), /not a did:pkh:stellar DID/)
    refused(() => requireWalletDid('not-a-did', wallet, 'testnet'), /not a did:pkh:stellar DID/)
  })

  it('refuses a DID for a different network', () => {
    refused(
      () => requireWalletDid(`did:pkh:stellar:pubnet:${wallet}`, wallet, 'testnet'),
      /names network "pubnet" but this server runs on "testnet"/,
    )
  })

  it('refuses a DID naming a different wallet', () => {
    refused(
      () => requireWalletDid(`did:pkh:stellar:testnet:${otherWallet}`, wallet, 'testnet'),
      /but the paying wallet for this route is/,
    )
  })
})

describe('units: display amounts and base units agree', () => {
  it('converts the demo price to base units', () => {
    assert.equal(toBaseUnits('0.01', 7), '100000')
    assert.equal(toBaseUnits('1', 7), '10000000')
    assert.equal(toBaseUnits('1.5', 7), '15000000')
    assert.equal(toBaseUnits('-1.5', 7), '-15000000')
  })

  it('round-trips display amounts without drift', () => {
    for (const amount of ['0', '0.01', '12.3456789', '1000']) {
      assert.equal(fromBaseUnits(toBaseUnits(amount, 7), 7), amount)
    }
  })

  it('converts base units back to display amounts', () => {
    assert.equal(fromBaseUnits(100_000n, 7), '0.01')
    assert.equal(fromBaseUnits(0n, 7), '0')
    assert.equal(fromBaseUnits(123_456_789n, 7), '12.3456789')
  })

  it('refuses amounts that would lose precision', () => {
    assert.throws(() => toBaseUnits('0.000000001', 7), /Precision loss/)
    assert.throws(() => toBaseUnits('1.2.3', 7), /multiple decimal points/)
  })
})

describe('mapSimulationError: every contract refusal becomes a human sentence', () => {
  const phrases: Record<number, RegExp> = {
    1: /risk scorer unavailable/,
    2: /risk veto/,
    3: /malformed payment/,
    4: /no delegated signers/,
    5: /unknown delegate/,
    6: /agent scope exceeded/,
    7: /daily budget exceeded/,
    8: /token not allowlisted/,
    9: /recipient not allowlisted/,
    10: /wallet paused/,
    11: /invalid policy/,
  }

  it('pins the fibber_account error codes 1 through 11', () => {
    assert.deepEqual(Object.keys(GATE_REASONS).map(Number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    for (const [code, phrase] of Object.entries(phrases)) {
      assert.match(GATE_REASONS[Number(code)], phrase, `gate reason #${code}`)
    }
  })

  it('maps each contract error to its reason and keeps the raw code', () => {
    for (const code of Object.keys(phrases).map(Number)) {
      const mapped = mapSimulationError(`host invocation failed: Error(Contract, #${code})`)
      assert.match(mapped, phrases[code])
      assert.match(mapped, new RegExp(`\\(contract error #${code}\\)$`))
    }
  })

  it('maps the risk contract\u2019s paused error', () => {
    assert.match(RISK_REASONS[1], /scorer is paused/)
  })

  it('reports an unknown contract error with the raw text instead of guessing', () => {
    assert.match(mapSimulationError('Error(Contract, #99)'), /contract refused the payment with error #99/)
  })

  it('explains missing wallet state', () => {
    assert.match(
      mapSimulationError('invoke host function failed: Error(Storage, Missing, Contract)'),
      /wallet state missing for Contract/,
    )
  })

  it('explains a context rejection', () => {
    assert.match(mapSimulationError('Error(Context, InvalidAction)'), /invalid action/)
  })

  it('falls back to the raw simulation text for anything else', () => {
    assert.match(mapSimulationError('host function trap'), /simulation refused the payment: host function trap/)
  })
})

describe('mapSimulationFailure: the host masks the veto, diagnostics tell the truth', () => {
  // Trimmed from a real testnet enforce-mode simulation of a vetoed payment:
  // the RPC error string says only `Error(Auth, InvalidAction)`, while the
  // diagnostics carry the wallet's `contract #2` and the scorer's verdict.
  const WALLET = 'CAI43NYELRN2HZO7PVEBIJDEQ2NYBNVPVWENMDT2XKX7GUXVXZ565HZJ'
  const RAW = 'HostError: Error(Auth, InvalidAction)'
  const simulation = {
    latestLedger: 6261490,
    error: RAW,
    events: [
      {
        event: {
          contract_id: 'CAC5LOVGIS24KFMBQAJU2WIE4BWF4ERHFHGTIEGMNFNA7P6VIPB2CXNC',
          type: 'diagnostic',
          body: {
            v0: {
              topics: [{ symbol: 'fn_return' }, { symbol: 'score' }],
              data: {
                map: [
                  { key: { symbol: 'reasons' }, val: { vec: [{ symbol: 'S2' }, { symbol: 'S3' }, { symbol: 'S4' }] } },
                  { key: { symbol: 'score' }, val: { u32: 80 } },
                ],
              },
            },
          },
        },
      },
      {
        event: {
          contract_id: WALLET,
          type: 'diagnostic',
          body: {
            v0: {
              topics: [{ symbol: 'error' }, { error: { contract: 2 } }],
              data: { vec: [{ string: 'escalating Ok(ScErrorType::Contract) frame-exit to Err' }] },
            },
          },
        },
      },
      {
        event: {
          contract_id: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
          type: 'diagnostic',
          body: {
            v0: {
              topics: [{ symbol: 'error' }, { error: { auth: 'invalid_action' } }],
              data: {
                vec: [
                  { string: 'failed account authentication with error' },
                  { address: WALLET },
                  { error: { contract: 2 } },
                ],
              },
            },
          },
        },
      },
    ],
  }

  it('recovers the wallet\u2019s exact contract error from the diagnostics', () => {
    const mapped = mapSimulationFailure(RAW, simulation, WALLET)
    assert.match(mapped, /risk veto/)
    assert.match(mapped, /\(contract error #2\)/)
    assert.match(mapped, /80\/100/)
    assert.match(mapped, /S2, S3, S4/)
    assert.doesNotMatch(mapped, /simulation refused the payment/)
  })

  it('prefers the wallet\u2019s own error event over the host\u2019s wrap event', () => {
    const clone = JSON.parse(JSON.stringify(simulation)) as typeof simulation
    // The host's wrap repeats an error under its own contract id; the wallet
    // (passed in) is the authority for which code is the refusal.
    clone.events[2].event.body.v0.topics[1] = { error: { contract: 7 } } as never
    const mapped = mapSimulationFailure(RAW, clone, WALLET)
    assert.match(mapped, /risk veto/)
    assert.doesNotMatch(mapped, /daily budget exceeded/)
  })

  it('falls back to the raw error string when there are no diagnostics', () => {
    assert.match(mapSimulationFailure(RAW, { error: RAW }, WALLET), /simulation refused the payment/)
    // A raw contract code alone never says which contract produced it — the
    // token's #10 and the wallet's #10 are the same number — so it must not
    // be rendered as the wallet's pause.
    const neutral = mapSimulationFailure('host invocation failed: Error(Contract, #10)', { error: 'x' }, WALLET)
    assert.match(neutral, /contract error #10/)
    assert.doesNotMatch(neutral, /wallet paused/)
  })
})

describe('mapSimulationFailure: only the wallet’s own error earns a wallet gate reason', () => {
  const WALLET = 'CAI43NYELRN2HZO7PVEBIJDEQ2NYBNVPVWENMDT2XKX7GUXVXZ565HZJ'
  const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
  const RAW = 'HostError: Error(Contract, #10)'

  /** The scorer ran and passed (score 0 < 50); the gate never refused. */
  const scorePassed = {
    event: {
      contract_id: WALLET,
      type: 'diagnostic',
      body: {
        v0: {
          topics: [{ symbol: 'fn_return' }, { symbol: 'score' }],
          data: { map: [{ key: { symbol: 'reasons' }, val: { vec: [] } }, { key: { symbol: 'score' }, val: { u32: 0 } }] },
        },
      },
    },
  }

  /** The token’s own error event, captured from the Dec 23 balance-exhausted run. */
  function tokenError(topic: unknown, data: unknown) {
    return {
      event: {
        contract_id: USDC,
        type: 'diagnostic',
        body: { v0: { topics: [{ symbol: 'error' }, topic], data } },
      },
    }
  }
  const tokenWords = { vec: [{ string: 'balance is not sufficient to spend' }, { i128: '100000' }] }

  it('shows the token’s refusal, not the wallet’s pause, when the token carries the code', () => {
    const mapped = mapSimulationFailure(RAW, { error: RAW, events: [scorePassed, tokenError({ error: { contract: 10 } }, tokenWords)] }, WALLET)
    assert.match(mapped, /balance is not sufficient to spend/)
    assert.match(mapped, /\(contract error #10\)/)
    assert.doesNotMatch(mapped, /wallet paused/)
    // The scorer passed — naming its score next to a token failure would
    // imply the verdict caused the refusal.
    assert.doesNotMatch(mapped, /scorer returned/)
  })

  it('shows the token’s refusal even when its event carries no numeric code', () => {
    const mapped = mapSimulationFailure(
      RAW,
      { error: RAW, events: [scorePassed, tokenError({ error: { auth: 'invalid_action' } }, tokenWords)] },
      WALLET,
    )
    assert.match(mapped, /balance is not sufficient to spend/)
    assert.match(mapped, /\(contract error #10\)/)
    assert.doesNotMatch(mapped, /wallet paused/)
  })

  it('still names the wallet’s own gate when the wallet emitted the error', () => {
    const walletError = {
      event: {
        contract_id: WALLET,
        type: 'diagnostic',
        body: { v0: { topics: [{ symbol: 'error' }, { error: { contract: 7 } }], data: { string: 'escalating frame-exit' } } },
      },
    }
    const mapped = mapSimulationFailure(RAW, { error: RAW, events: [walletError] }, WALLET)
    assert.match(mapped, /daily budget exceeded/)
    assert.match(mapped, /\(contract error #7\)/)
  })
})

describe('expectedTransfer: the route prices only its own charge', () => {
  const request = { amount: '100000', currency: usdc, recipient: recipientKp.publicKey() }

  it('accepts the charge this route issues', () => {
    const expected = expectedTransfer(cfg, request, MAX_TIME)
    assert.equal(expected.amount, 100_000n)
    assert.equal(expected.wallet, wallet)
    assert.equal(expected.agent, agent.publicKey())
    assert.equal(expected.networkName, 'testnet')
    assert.equal(expected.challengeExpiresSeconds, MAX_TIME)
  })

  it('refuses a charge for a different token', () => {
    refused(
      () => expectedTransfer(cfg, { ...request, currency: otherToken }, undefined),
      /only sells for/,
    )
  })

  it('refuses a charge paying a different recipient', () => {
    refused(
      () => expectedTransfer(cfg, { ...request, recipient: stranger.publicKey() }, undefined),
      /only pays the configured merchant/,
    )
  })

  it('refuses an amount that is not an integer number of base units', () => {
    refused(() => expectedTransfer(cfg, { ...request, amount: 'abc' }, undefined), /not an integer/)
  })

  it('refuses a non-positive amount', () => {
    refused(() => expectedTransfer(cfg, { ...request, amount: '0' }, undefined), /must be positive/)
  })
})

describe('challengeExpirySeconds: an unreadable expiry is a refusal', () => {
  it('passes through a challenge with no expiry', () => {
    assert.equal(challengeExpirySeconds(undefined), undefined)
  })

  it('reads a real timestamp', () => {
    assert.equal(challengeExpirySeconds(new Date(NOW * 1000).toISOString()), NOW)
  })

  it('refuses a timestamp it cannot read', () => {
    refused(() => challengeExpirySeconds('never o\u2019clock'), /not a readable timestamp/)
  })
})

describe('checkTransferEvents: the event must prove the transfer it claims', () => {
  it('accepts exactly one matching transfer event', () => {
    checkTransferEvents([transferEvent()], baseExpected())
  })

  it('refuses when the simulation produced no events', () => {
    refused(() => checkTransferEvents(undefined, baseExpected()), /no contract events/)
    refused(() => checkTransferEvents([], baseExpected()), /no contract events/)
  })

  it('refuses when there is no transfer event among the others', () => {
    const mint = new xdr.DiagnosticEvent({
      inSuccessfulContractCall: true,
      event: new xdr.ContractEvent({
        ext: xdr.ExtensionPoint.v0(),
        contractId: contractIdOf(usdc),
        type: xdr.ContractEventType.contract,
        body: xdr.ContractEventBody.v0(
          new xdr.ContractEventV0({
            topics: [xdr.ScVal.scvSymbol('mint'), Address.fromString(stranger.publicKey()).toScVal()],
            data: nativeToScVal(AMOUNT, { type: 'i128' }),
          }),
        ),
      }),
    })
    refused(() => checkTransferEvents([mint], baseExpected()), /emitted 0 transfer events/)
  })

  it('refuses an ambiguous number of transfer events', () => {
    refused(
      () => checkTransferEvents([transferEvent(), transferEvent()], baseExpected()),
      /emitted 2 transfer events, expected exactly 1/,
    )
  })

  it('refuses a transfer event from another token', () => {
    refused(
      () => checkTransferEvents([transferEvent({ contract: otherToken })], baseExpected()),
      /came from token .* not the charged token/,
    )
  })

  it('refuses a transfer event moving funds to the wrong places', () => {
    refused(
      () => checkTransferEvents([transferEvent({ from: stranger.publicKey() })], baseExpected()),
      /moved funds .* not/,
    )
  })

  it('refuses a transfer event for the wrong amount', () => {
    refused(
      () => checkTransferEvents([transferEvent({ amount: AMOUNT + 1n })], baseExpected()),
      /moved 100001 base units, not the charged 100000/,
    )
  })
})
