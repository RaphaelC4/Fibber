import {
  Account,
  Address,
  BASE_FEE,
  FeeBumpTransaction,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  buildWithDelegatesEntry,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk'
import { buildAgentAuthEntry, randomNonce, transferInvocation } from '../src/authentry.js'
import type { ExpectedTransfer } from '../src/verify.js'

/**
 * Fixtures for the refusal-first suite.
 *
 * Every test starts from a credential that the rail *would* accept, then breaks
 * exactly one thing. That is the only way to prove a gate refuses for the
 * reason it claims to: a test that only ever builds garbage proves nothing
 * about whether an honest payment gets through.
 */

export const NETWORK = 'Test SDF Network ; September 2015'

/** Deterministic keys — same shape as the contract tests, no randomness. */
export function seed(byte: number): Keypair {
  return Keypair.fromRawEd25519Seed(Buffer.alloc(32, byte))
}

export const owner = seed(7)
export const agent = seed(11)
export const recipientKp = seed(21)
export const stranger = seed(99)

export const wallet = StrKey.encodeContract(Buffer.alloc(32, 1))
export const otherWallet = StrKey.encodeContract(Buffer.alloc(32, 3))
export const usdc = StrKey.encodeContract(Buffer.alloc(32, 2))
export const otherToken = StrKey.encodeContract(Buffer.alloc(32, 4))

/** 0.01 USDC at 7 decimals — the demo price. */
export const AMOUNT = 100_000n

/** A fixed clock so time-bounds assertions never flake. */
export const NOW = 1_800_000_000
export const MAX_TIME = NOW + 300
export const SIGNATURE_EXPIRATION_LEDGER = 1_000

export function baseExpected(overrides: Partial<ExpectedTransfer> = {}): ExpectedTransfer {
  return {
    wallet,
    agent: agent.publicKey(),
    recipient: recipientKp.publicKey(),
    currency: usdc,
    amount: AMOUNT,
    networkPassphrase: NETWORK,
    networkName: 'testnet',
    nowSeconds: NOW,
    challengeExpiresSeconds: MAX_TIME,
    ...overrides,
  }
}

/** The one authorization shape the rail accepts. */
export type AuthMode =
  /** CAP-71 delegate entry signed by the agent — the accepted shape. */
  | 'delegate'
  /** Plain address credentials with no delegates. */
  | 'plain'
  /** No authorization entry at all. */
  | 'none'
  /** Delegate entry rooted at some other contract. */
  | 'wrong-root'
  /** Delegate entry with no signature on the agent node. */
  | 'unsigned'
  /** Delegate entry whose delegate is the owner, not the agent. */
  | 'wrong-delegate'
  /** Delegate entry authorizing `approve` instead of `transfer`. */
  | 'approve'

export interface TxOptions {
  source?: string
  token?: string
  from?: string
  to?: string
  amount?: bigint
  auth?: AuthMode
  /** `null` omits time bounds entirely. */
  timebounds?: [number, number] | null
  /** How many operations the envelope carries. */
  operations?: number
  /** Which key signs the envelope; `null` leaves it unsigned. */
  signWith?: Keypair | null
  functionName?: string
}

/** Builds the exact envelope the agent would submit, then lets tests break it. */
export async function buildPayload(options: TxOptions = {}): Promise<string> {
  const token = options.token ?? usdc
  const from = options.from ?? wallet
  const to = options.to ?? recipientKp.publicKey()
  const amount = options.amount ?? AMOUNT
  const mode = options.auth ?? 'delegate'
  const source = options.source ?? agent.publicKey()

  const invocation =
    mode === 'approve'
      ? new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
            new xdr.InvokeContractArgs({
              contractAddress: Address.fromString(token).toScAddress(),
              functionName: 'approve',
              args: [
                Address.fromString(from).toScVal(),
                Address.fromString(to).toScVal(),
                nativeToScVal(amount, { type: 'i128' }),
              ],
            }),
          ),
          subInvocations: [],
        })
      : transferInvocation(token, from, to, amount)

  let auth: xdr.SorobanAuthorizationEntry[] = []

  if (mode !== 'none') {
    const rootWallet = mode === 'wrong-root' ? otherWallet : from

    if (mode === 'plain') {
      auth = [
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
            new xdr.SorobanAddressCredentials({
              address: Address.fromString(rootWallet).toScAddress(),
              nonce: randomNonce(),
              signatureExpirationLedger: SIGNATURE_EXPIRATION_LEDGER,
              signature: xdr.ScVal.scvVoid(),
            }),
          ),
          rootInvocation: invocation,
        }),
      ]
    } else {
      const delegateKp = mode === 'wrong-delegate' ? owner : agent
      if (mode === 'approve' || mode === 'unsigned') {
        // Hand-built entry: `approve` must carry the non-transfer invocation the
        // production builder never emits, and `unsigned` must stop before
        // authorizeEntry so the agent node keeps its scvVoid placeholder.
        const base = new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
            new xdr.SorobanAddressCredentials({
              address: Address.fromString(rootWallet).toScAddress(),
              nonce: randomNonce(),
              signatureExpirationLedger: SIGNATURE_EXPIRATION_LEDGER,
              signature: xdr.ScVal.scvVoid(),
            }),
          ),
          rootInvocation: invocation,
        })
        const withDelegates = buildWithDelegatesEntry({
          entry: base,
          validUntilLedgerSeq: SIGNATURE_EXPIRATION_LEDGER,
          delegates: [{ address: delegateKp.publicKey() }],
        })
        auth = [
          mode === 'unsigned'
            ? withDelegates
            : await authorizeEntry(
                withDelegates,
                delegateKp,
                SIGNATURE_EXPIRATION_LEDGER,
                NETWORK,
                delegateKp.publicKey(),
              ),
        ]
      } else {
        auth = [
          await buildAgentAuthEntry({
            wallet: rootWallet,
            agent: delegateKp.publicKey(),
            token,
            recipient: to,
            amount,
            nonce: randomNonce(),
            signatureExpirationLedger: SIGNATURE_EXPIRATION_LEDGER,
            networkPassphrase: NETWORK,
            agentKeypair: delegateKp,
          }),
        ]
      }
    }
  }

  const operation = Operation.invokeContractFunction({
    contract: token,
    function: options.functionName ?? 'transfer',
    args: [
      Address.fromString(from).toScVal(),
      Address.fromString(to).toScVal(),
      nativeToScVal(amount, { type: 'i128' }),
    ],
    auth,
  })

  const builder = new TransactionBuilder(new Account(source, '1000'), {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  }).addOperation(operation)

  if (options.operations && options.operations > 1) {
    for (let i = 1; i < options.operations; i++) builder.addOperation(operation)
  }

  const timebounds = options.timebounds === undefined ? [0, MAX_TIME] : options.timebounds
  if (timebounds) builder.setTimebounds(timebounds[0], timebounds[1])
  else builder.setTimeout(0) // TimeoutInfinite: maxTime 0, i.e. no deadline

  const tx = builder.build()
  if (options.signWith !== null) tx.sign(options.signWith ?? agent)
  return tx.toXdr()
}

/** Wraps an already-signed envelope in a fee bump, which the rail refuses. */
export async function buildFeeBumpPayload(): Promise<string> {
  const inner = TransactionBuilder.fromXdr(await buildPayload(), NETWORK)
  if (inner instanceof FeeBumpTransaction) throw new Error('unexpected fee bump')
  const bump = TransactionBuilder.buildFeeBumpTransaction(
    stranger.publicKey(),
    BASE_FEE,
    inner,
    NETWORK,
  )
  bump.sign(stranger)
  return bump.toXdr()
}
