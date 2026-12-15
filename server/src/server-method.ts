import type { rpc } from '@stellar/stellar-sdk'
import { Method, Store } from 'mppx'
import type { Config } from './config.js'
import { NETWORK_IDS, charge, toBaseUnits } from './descriptor.js'
import { checkCredential, settle } from './settle.js'
import type { TransferInfo } from './verify.js'

/**
 * Binds the generic Stellar `charge` intent to this deployment's route.
 *
 * The three hooks are the whole rail:
 *
 *  - `defaults` pins the token and the merchant, so a route can never be
 *    pointed at a different asset or payee than the one configured;
 *  - `request` prices the charge in base units and stamps each challenge with
 *    the network and a fresh nonce used for replay protection;
 *  - `validate` runs the static inspection plus the **enforce-mode**
 *    simulation (the in-contract gate) and must not change any state;
 *  - `broadcast` re-runs that gate, then claims, sends and polls to a receipt.
 *
 * `validate` running before `broadcast` is what turns a scorer veto into a
 * visible 402 with the contract's exact reason instead of a failed transaction.
 */
export function makeServerMethod(cfg: Config, server: rpc.Server, store: Store.AtomicStore) {
  return Method.toServer(charge, {
    defaults: { currency: cfg.usdc, recipient: cfg.recipient },

    request({ request }) {
      return {
        ...request,
        amount: toBaseUnits(request.amount, cfg.decimals),
        methodDetails: {
          network: NETWORK_IDS[cfg.passphrase],
          credentialTypes: ['transaction'],
          reference: crypto.randomUUID(),
          issuedAt: new Date().toISOString(),
        },
      }
    },

    async validate({ credential, request }) {
      const { info } = await checkCredential(cfg, server, credential)
      return {
        challenge: credential.challenge,
        credential,
        details: info satisfies TransferInfo,
        intent: 'charge',
        method: 'stellar',
        request,
      }
    },

    async broadcast({ credential }) {
      // Re-run the gate immediately before committing: state may have moved
      // between validation and broadcast, and a payment must never settle
      // against a gate that no longer passes.
      const { tx, info } = await checkCredential(cfg, server, credential)
      return settle({
        cfg,
        server,
        store,
        challengeId: credential.challenge.id,
        tx,
        info,
      })
    },
  })
}

export type ServerMethod = ReturnType<typeof makeServerMethod>
