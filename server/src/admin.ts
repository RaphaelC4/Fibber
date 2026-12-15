import { Address, BASE_FEE, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc } from '@stellar/stellar-sdk'
import type { xdr } from '@stellar/stellar-sdk'
import type { Config } from './config.js'
import { epochSeconds, mapSimulationFailure, sleep } from './chain.js'
import { buildDelegateAuthEntry, contractInvocation, randomNonce } from './authentry.js'
import { viewCall } from './views.js'

/**
 * Owner administration over the wallet contract.
 *
 * The wallet's admin functions (`set_scorer`, `set_policy`, `pause`, …) are
 * guarded by `require_auth` of the wallet's own address, so the CLI's normal
 * signing path cannot invoke them: an auth entry must be rooted at the
 * wallet with the **owner** as its delegate, exactly like an agent payment
 * but with the owner key and the admin invocation. `__check_auth` then
 * grants owner-role actions and refuses everything else.
 *
 * This module is the only place that signs with the owner key, and it does
 * so only for calls the caller names explicitly.
 */

export interface AdminResult {
  /** Transaction hash (hex). */
  hash: string
  /** Terminal status from the network. */
  status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND' | 'EXPIRED'
}

/** One admin call: a function on the wallet plus its arguments. */
export interface AdminCall {
  fn: string
  args: xdr.ScVal[]
}

/**
 * Runs one owner-admin call on the wallet contract and waits for its result.
 *
 * Fail-closed: the transaction is simulated in **enforce** mode (delegate
 * signature + `__check_auth`) before it is signed, and a refusal surfaces
 * with the contract's exact reason instead of a failed transaction.
 */
export async function adminInvoke(
  cfg: Config,
  server: rpc.Server,
  ownerSecret: string,
  call: AdminCall,
): Promise<AdminResult> {
  const owner = Keypair.fromSecret(ownerSecret)

  // Confirm this key really is the wallet's owner before spending a fee on it.
  const storedOwner = Address.fromScVal(await viewCall(cfg, server, cfg.wallet, 'get_owner', [])).toString()
  if (storedOwner !== owner.publicKey())
    throw new Error(
      `[fibber/admin] this key is not the wallet owner: wallet owner is ${storedOwner}, key is ${owner.publicKey()}.`,
    )

  const [latest, account] = await Promise.all([
    server.getLatestLedger(),
    server.getAccount(owner.publicKey()),
  ])
  const now = epochSeconds()
  const maxTime = now + 300
  // Roughly five minutes of ledgers, plus slack: exclusive, like payments.
  const signatureExpirationLedger = latest.sequence + Math.ceil((maxTime - now) / 5) + 2

  const entry = await buildDelegateAuthEntry({
    wallet: cfg.wallet,
    delegate: owner.publicKey(),
    invocation: contractInvocation(cfg.wallet, call.fn, call.args),
    nonce: randomNonce(),
    signatureExpirationLedger,
    networkPassphrase: cfg.passphrase,
    delegateKeypair: owner,
  })

  const unsigned = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: cfg.passphrase })
    .addOperation(
      Operation.invokeContractFunction({
        contract: cfg.wallet,
        function: call.fn,
        args: call.args,
        auth: [entry],
      }),
    )
    .setTimebounds(0, maxTime)
    .build()

  const simulation = await server.simulateTransaction(unsigned, undefined, 'enforce')
  if (!rpc.Api.isSimulationSuccess(simulation)) {
    const raw = rpc.Api.isSimulationError(simulation) ? simulation.error : 'simulation returned no result'
    throw new Error(`[fibber/admin] ${call.fn} refused before broadcast: ${mapSimulationFailure(raw, simulation, cfg.wallet)}`)
  }

  const prepared = rpc.assembleTransaction(unsigned, simulation).build()
  prepared.sign(owner)
  const hash = Buffer.from(prepared.hash()).toString('hex')

  const sent = await server.sendTransaction(prepared)
  if (sent.status !== 'PENDING')
    throw new Error(`[fibber/admin] ${call.fn} rejected by the network: ${sent.status} (${hash}).`)

  // Poll to a terminal state; admin calls are small and confirm quickly.
  for (let i = 0; i < 45; i += 1) {
    await sleep(1_000)
    const result = await server.getTransaction(hash)
    if (result.status === 'SUCCESS' || result.status === 'FAILED')
      return { hash, status: result.status }
  }
  return { hash, status: 'EXPIRED' }
}
