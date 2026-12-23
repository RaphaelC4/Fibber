import { Errors } from 'mppx'
import {
  Address,
  FeeBumpTransaction,
  Keypair,
  StrKey,
  Transaction,
  TransactionBuilder,
  scValToBigInt,
  xdr,
} from '@stellar/stellar-sdk'

/**
 * Static, side-effect-free inspection of a submitted charge credential.
 *
 * Every branch here refuses with a specific reason rather than a generic
 * "invalid credential": the judge-facing contract of this project is that a
 * refused payment always says exactly why. Nothing in this module touches the
 * network — the RPC checks live in `settle.ts`.
 *
 * The checks mirror the MIT-licensed `stellar-mpp-sdk` charge verifier, plus
 * the two checks Fibber adds because the payer is a smart account rather than
 * a plain Stellar account: the credential's DID must name the wallet, and the
 * authorization entry must be a CAP-71 delegate entry rooted at the wallet.
 */

/** What the server expects the transaction to do. */
export interface ExpectedTransfer {
  /** Smart account (C…) that holds the funds. */
  wallet: string
  /** Agent (G…) that is allowed to propose the spend. */
  agent: string
  /** Merchant (G…) that must receive the funds. */
  recipient: string
  /** SEP-41 token contract (C…) the payment must use. */
  currency: string
  /** Exact amount in base units. */
  amount: bigint
  /** Network passphrase the envelope was built for. */
  networkPassphrase: string
  /** CAIP-2 network name embedded in the DID (`testnet`). */
  networkName: string
  /** Server's current time, seconds since epoch. */
  nowSeconds: number
  /** Challenge expiry, seconds since epoch, when the challenge carries one. */
  challengeExpiresSeconds?: number | undefined
}

/** What `inspectTransfer` learned about an accepted transaction. */
export interface TransferInfo {
  /** Inner transaction hash (hex), the settlement reference. */
  hash: string
  /** Envelope source account (G…) — the agent that pays the fee. */
  source: string
  /** `timeBounds.maxTime`, the deadline for settlement. */
  maxTime: number
  /** Number of authorization entries attached (must be 1). */
  authEntries: number
  /** Credential nonce committed to by the authorization entry. */
  nonce: bigint
  /** Ledger sequence until which the authorization entry is valid. */
  signatureExpirationLedger: number
}

/** Refuse with a 402 `verification-failed` problem whose `detail` is `reason`. */
export function refuse(reason: string, details?: Record<string, unknown>): never {
  throw new Errors.VerificationFailedError({ reason, details })
}

/**
 * Parses `payload.transaction` into a transaction, refusing on anything that
 * is not a plain (non-fee-bump) envelope for this network.
 */
export function parseEnvelope(payload: string, networkPassphrase: string): Transaction {
  let decoded: Transaction | FeeBumpTransaction
  try {
    decoded = TransactionBuilder.fromXdr(payload, networkPassphrase)
  } catch (error) {
    return refuse('credential payload is not a decodable transaction envelope', {
      decodeError: error instanceof Error ? error.message : String(error),
    })
  }
  if (decoded instanceof FeeBumpTransaction)
    return refuse('fee-bump transactions are not accepted: the agent pays its own fee from its own account')
  return decoded
}

/** Parses `did:pkh:stellar:<network>:<address>` and requires `<address> === wallet`. */
export function requireWalletDid(source: string | undefined, wallet: string, networkName: string): void {
  if (!source) return refuse('credential is missing `source`: it must name the paying wallet as a DID')
  const parts = source.split(':')
  if (parts.length !== 5 || parts[0] !== 'did' || parts[1] !== 'pkh' || parts[2] !== 'stellar')
    return refuse(`credential \`source\` is not a did:pkh:stellar DID: "${source}"`)
  if (parts[3] !== networkName)
    return refuse(`credential \`source\` names network "${parts[3]}" but this server runs on "${networkName}"`)
  if (parts[4] !== wallet)
    return refuse(
      `credential \`source\` names "${parts[4]}" but the paying wallet for this route is ${wallet}`,
      { declared: parts[4], expected: wallet },
    )
}

/** Requires the envelope to carry a valid ed25519 signature from its source account. */
export function requireEnvelopeSignature(tx: Transaction): void {
  if (tx.signatures.length === 0)
    return refuse(`transaction envelope from ${tx.source} carries no signature`)
  let verifier: Keypair
  try {
    verifier = Keypair.fromPublicKey(tx.source)
  } catch {
    return refuse(`transaction source "${tx.source}" is not a valid account address`)
  }
  const digest = tx.hash()
  const valid = tx.signatures.some((decorated) => {
    try {
      return verifier.verify(digest, decorated.signature)
    } catch {
      return false
    }
  })
  if (!valid)
    return refuse(
      `transaction envelope signature does not verify against its source account ${tx.source}: the submitter does not hold that key`,
      { source: tx.source },
    )
}

/** Requires timebounds that are live now and do not outlive the challenge. */
export function requireTimeBounds(
  tx: Transaction,
  nowSeconds: number,
  challengeExpiresSeconds: number | undefined,
): number {
  if (!tx.timeBounds || !tx.timeBounds.maxTime || tx.timeBounds.maxTime === '0')
    return refuse(
      'transaction has no time bounds: a charge must expire, otherwise the agent could replay it indefinitely',
    )
  const maxTime = Number(tx.timeBounds.maxTime)
  if (!Number.isSafeInteger(maxTime) || maxTime <= 0)
    return refuse(`transaction timeBounds.maxTime is not a usable timestamp: "${tx.timeBounds.maxTime}"`)
  if (maxTime <= nowSeconds)
    return refuse(`transaction already expired: timeBounds.maxTime ${maxTime} is not after ${nowSeconds}`)
  if (challengeExpiresSeconds !== undefined && maxTime > challengeExpiresSeconds)
    return refuse(
      `transaction timeBounds.maxTime ${maxTime} outlives the challenge expiry ${challengeExpiresSeconds}`,
      { maxTime, challengeExpires: challengeExpiresSeconds },
    )
  return maxTime
}

/** True when `rootInvocation` is exactly the SEP-41 transfer we asked for. */
export function invocationCoversTransfer(
  rootInvocation: xdr.SorobanAuthorizedInvocation,
  expected: ExpectedTransfer,
): boolean {
  const authorizedFunction = rootInvocation.function
  if (authorizedFunction.type !== 'sorobanAuthorizedFunctionTypeContractFn') return false
  const invokeArgs = authorizedFunction.contractFn
  if (invokeArgs.functionName.toString() !== 'transfer') return false
  if (invokeArgs.args.length !== 3) return false
  try {
    return (
      Address.fromScAddress(invokeArgs.contractAddress).toString() === expected.currency &&
      Address.fromScVal(invokeArgs.args[0]).toString() === expected.wallet &&
      Address.fromScVal(invokeArgs.args[1]).toString() === expected.recipient &&
      scValToBigInt(invokeArgs.args[2]) === expected.amount
    )
  } catch {
    return false
  }
}

/**
 * Requires the single operation to be `transfer(wallet → recipient, amount)`
 * on the expected token, and returns the parsed arguments.
 */
export function inspectOperation(tx: Transaction, expected: ExpectedTransfer): void {
  if (tx.operations.length !== 1)
    return refuse(
      `transaction must contain exactly one operation, got ${tx.operations.length}: a charge may only move the funds it was issued for`,
      { operationCount: tx.operations.length },
    )
  const op = tx.operations[0]
  if (op.type !== 'invokeHostFunction')
    return refuse(`operation is "${op.type}", not a contract invocation: only a token transfer is accepted`)

  const func = op.func
  if (func.type !== 'hostFunctionTypeInvokeContract')
    return refuse('host function is not a contract invocation: only a token transfer is accepted')

  const args = func.invokeContract
  if (args.functionName.toString() !== 'transfer')
    return refuse(
      `contract function is "${args.functionName.toString()}", not "transfer": a charge may only transfer tokens`,
    )
  const token = Address.fromScAddress(args.contractAddress).toString()
  if (token !== expected.currency)
    return refuse(`transfer is on token ${token} but this route charges only ${expected.currency}`, {
      token,
      expected: expected.currency,
    })
  if (args.args.length !== 3)
    return refuse(`transfer() was called with ${args.args.length} arguments, expected 3`)

  let from: string, to: string, amount: bigint
  try {
    from = Address.fromScVal(args.args[0]).toString()
    to = Address.fromScVal(args.args[1]).toString()
    amount = scValToBigInt(args.args[2])
  } catch (error) {
    return refuse('transfer arguments could not be decoded as (address, address, amount)', {
      decodeError: error instanceof Error ? error.message : String(error),
    })
  }
  if (from !== expected.wallet)
    return refuse(`transfer debits ${from} but this route pays from the wallet ${expected.wallet}`, {
      from,
      expected: expected.wallet,
    })
  if (to !== expected.recipient)
    return refuse(`transfer pays ${to} but this route pays only ${expected.recipient}`, {
      to,
      expected: expected.recipient,
    })
  if (amount !== expected.amount)
    return refuse(
      `transfer amount ${amount} base units does not match the issued charge of ${expected.amount} base units`,
      { amount: amount.toString(), expected: expected.amount.toString() },
    )
}

/**
 * Requires exactly one authorization entry: CAP-71 address-with-delegates
 * credentials rooted at the wallet, authorizing precisely this transfer.
 *
 * This is the check that makes "the agent cannot move funds outside the
 * gate" a property of the wire format rather than a promise: an entry rooted
 * at any other address, or authorizing any other call, is refused before the
 * server simulates anything.
 */
export function inspectAuthorization(
  tx: Transaction,
  expected: ExpectedTransfer,
): { nonce: bigint; signatureExpirationLedger: number } {
  const op = tx.operations[0]
  if (op.type !== 'invokeHostFunction') return refuse('operation is not a contract invocation')
  const entries = op.auth ?? []
  if (entries.length !== 1)
    return refuse(
      `transaction carries ${entries.length} authorization entries, expected exactly 1: the wallet must authorize this specific transfer`,
      { authEntries: entries.length },
    )

  const entry = entries[0]
  const credentials = entry.credentials
  if (credentials.type !== 'sorobanCredentialsAddressWithDelegates')
    return refuse(
      `authorization credentials are "${credentials.type}" but the wallet requires CAP-71 delegated credentials (address with delegates): an agent key signing directly is not accepted`,
      { credentialType: credentials.type },
    )

  let info: { address: string; nonce: bigint; signatureExpirationLedger: number }
  try {
    const addressCredentials = credentials.addressWithDelegates.addressCredentials
    info = {
      address: Address.fromScAddress(addressCredentials.address).toString(),
      nonce: addressCredentials.nonce,
      signatureExpirationLedger: addressCredentials.signatureExpirationLedger,
    }
  } catch (error) {
    return refuse('authorization credentials could not be decoded', {
      decodeError: error instanceof Error ? error.message : String(error),
    })
  }

  if (info.address !== expected.wallet)
    return refuse(
      `authorization is rooted at ${info.address} but the paying wallet is ${expected.wallet}: only the wallet can authorize a spend from itself`,
      { address: info.address, expected: expected.wallet },
    )

  // The wallet must authorize through a delegate, and that delegate must be
  // the configured agent — not the owner, not a stranger.
  const delegates = credentials.addressWithDelegates.delegates
  if (delegates.length === 0)
    return refuse(
      'authorization carries no delegated signers: the wallet only accepts spends proposed through a registered delegate',
    )
  const agentDelegate = delegates.find(
    (delegate) => Address.fromScAddress(delegate.address).toString() === expected.agent,
  )
  if (!agentDelegate)
    return refuse(
      `authorization delegates to ${delegates
        .map((delegate) => Address.fromScAddress(delegate.address).toString())
        .join(', ')} but only the agent ${expected.agent} may propose a spend`,
      { expected: expected.agent },
    )
  const signature = agentDelegate.signature
  const unsigned =
    signature.type === 'scvVoid' || (signature.type === 'scvVec' && (signature.vec?.length ?? 0) === 0)
  if (unsigned) return refuse(`the agent ${expected.agent} did not sign this authorization entry`)

  if (!invocationCoversTransfer(entry.rootInvocation, expected))
    return refuse(
      'authorization entry does not cover exactly the issued transfer (token, function, sender, recipient and amount must all match)',
    )

  return { nonce: info.nonce, signatureExpirationLedger: info.signatureExpirationLedger }
}

/**
 * Runs every static check in order and returns what settlement needs.
 *
 * Order matters for the refusal message: structural problems are reported
 * before value mismatches, so a malformed credential never masquerades as a
 * policy violation.
 */
export function inspectTransfer(payload: string, expected: ExpectedTransfer): TransferInfo {
  return inspectTransaction(parseEnvelope(payload, expected.networkPassphrase), expected)
}

/** The same checks, for callers that already decoded the envelope. */
export function inspectTransaction(tx: Transaction, expected: ExpectedTransfer): TransferInfo {

  if (!StrKey.isValidEd25519PublicKey(tx.source))
    return refuse(`transaction source "${tx.source}" is not a valid account address`)
  // An all-zero source is the sponsored-flow placeholder. This server never
  // sponsors: the agent must pay its own fee from its own funded account.
  if (StrKey.decodeEd25519PublicKey(tx.source).every((byte) => byte === 0))
    return refuse(
      'transaction uses a sponsored all-zero source account, which this server does not fund: the agent pays its own fee',
    )

  const maxTime = requireTimeBounds(tx, expected.nowSeconds, expected.challengeExpiresSeconds)
  requireEnvelopeSignature(tx)
  inspectOperation(tx, expected)
  const { nonce, signatureExpirationLedger } = inspectAuthorization(tx, expected)

  return {
    hash: Buffer.from(tx.hash()).toString('hex'),
    source: tx.source,
    maxTime,
    authEntries: 1,
    nonce,
    signatureExpirationLedger,
  }
}
