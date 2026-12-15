import { randomBytes } from 'node:crypto'
import {
  Address,
  Keypair,
  authorizeEntry,
  buildWithDelegatesEntry,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk'

/**
 * Builds the CAP-71 authorization entry the agent signs for one payment.
 *
 * The shape is deliberate and is the heart of the "the agent cannot move funds
 * directly" claim:
 *
 *   - the entry is *rooted at the wallet* (the contract that holds the funds),
 *   - it authorizes *exactly one* SEP-41 `transfer` on the expected token,
 *   - the wallet's own signature slot stays `scvVoid` — only the agent's
 *     delegate node carries a signature,
 *   - the host verifies that delegate signature against ledger state and then
 *     hands the invocation to the wallet's `__check_auth`, where the policy and
 *     the risk scorer run.
 *
 * The agent therefore proposes; the contract disposes. Nothing here can widen
 * the invocation: it is built from the route's fixed parameters, not from
 * anything the caller supplies.
 */

/** A positive random nonce below 2^62, as the protocol requires. */
export function randomNonce(): bigint {
  const bytes = randomBytes(8)
  bytes[0] &= 0x3f
  return bytes.readBigUInt64BE()
}

/** A single contract call inside an authorization tree. */
export function contractInvocation(
  contract: string,
  fn: string,
  args: xdr.ScVal[],
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contract).toScAddress(),
        functionName: fn,
        args,
      }),
    ),
    subInvocations: [],
  })
}

/** The single invocation an agent-authorized charge may perform. */
export function transferInvocation(
  token: string,
  from: string,
  to: string,
  amount: bigint,
): xdr.SorobanAuthorizedInvocation {
  return contractInvocation(token, 'transfer', [
    Address.fromString(from).toScVal(),
    Address.fromString(to).toScVal(),
    nativeToScVal(amount, { type: 'i128' }),
  ])
}

export interface DelegateAuthParams {
  /** Smart account (C…) whose authorization is being produced. */
  wallet: string
  /** Account (G…) acting as delegate; its key signs the entry. */
  delegate: string
  /** The exact invocation tree this delegate may authorize. */
  invocation: xdr.SorobanAuthorizedInvocation
  /** Random nonce committed to by the signature payload. */
  nonce: bigint
  /** Exclusive ledger sequence the signature is valid until. */
  signatureExpirationLedger: number
  /** Network passphrase mixed into the signature payload. */
  networkPassphrase: string
  /** The delegate's keypair — the only key that ever signs this entry. */
  delegateKeypair: Keypair
}

/**
 * Builds and signs a CAP-71 delegate authorization entry rooted at `wallet`.
 *
 * The shape is deliberate and is the heart of "the agent cannot move funds
 * directly": the entry is rooted at the wallet, it authorizes exactly
 * `invocation`, the wallet's own signature slot stays `scvVoid`, and only the
 * delegate node carries a signature. The host verifies that delegate
 * signature against ledger state and then hands the invocation to the
 * wallet's `__check_auth`, where the role, policy and risk scorer run.
 *
 * The caller proposes; the contract disposes. Nothing here can widen the
 * invocation: it is built from fixed parameters, never from anything an
 * untrusted party supplies.
 */
export async function buildDelegateAuthEntry(
  params: DelegateAuthParams,
): Promise<xdr.SorobanAuthorizationEntry> {
  const base = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(params.wallet).toScAddress(),
        nonce: params.nonce,
        signatureExpirationLedger: params.signatureExpirationLedger,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: params.invocation,
  })

  const withDelegates = buildWithDelegatesEntry({
    entry: base,
    validUntilLedgerSeq: params.signatureExpirationLedger,
    delegates: [{ address: params.delegate }],
  })

  // `forAddress` writes the signature onto the delegate's node only; the
  // wallet's top-level node keeps its `scvVoid` placeholder.
  return authorizeEntry(
    withDelegates,
    params.delegateKeypair,
    params.signatureExpirationLedger,
    params.networkPassphrase,
    params.delegate,
  )
}

export interface AgentAuthEntryParams {
  /** Smart account (C…) that holds the funds and must authorize the spend. */
  wallet: string
  /** Agent account (G…) whose delegate node signs. */
  agent: string
  /** SEP-41 token contract (C…). */
  token: string
  /** Merchant (G…) receiving the funds. */
  recipient: string
  /** Amount in base units. */
  amount: bigint
  /** Random nonce committed to by the signature payload. */
  nonce: bigint
  /** Exclusive ledger sequence the signature is valid until. */
  signatureExpirationLedger: number
  /** Network passphrase mixed into the signature payload. */
  networkPassphrase: string
  /** The agent's keypair — the only key that ever signs this entry. */
  agentKeypair: Keypair
}

/**
 * Builds and signs the delegate authorization entry for one payment: the
 * wallet authorizing exactly one SEP-41 `transfer`, through the agent.
 *
 * Returns the signed entry ready to attach to
 * `Operation.invokeContractFunction({ auth })`.
 */
export async function buildAgentAuthEntry(
  params: AgentAuthEntryParams,
): Promise<xdr.SorobanAuthorizationEntry> {
  return buildDelegateAuthEntry({
    wallet: params.wallet,
    delegate: params.agent,
    invocation: transferInvocation(params.token, params.wallet, params.recipient, params.amount),
    nonce: params.nonce,
    signatureExpirationLedger: params.signatureExpirationLedger,
    networkPassphrase: params.networkPassphrase,
    delegateKeypair: params.agentKeypair,
  })
}
