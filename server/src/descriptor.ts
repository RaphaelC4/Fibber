import { Method } from 'mppx'
import { z } from 'zod/mini'

/**
 * The one payment rail Fibber uses: the Stellar `charge` intent, restricted to
 * a single credential flow.
 *
 * Derived from the MIT-licensed `@stellar/mpp/charge` descriptor in
 * `stellar-mpp-sdk/sdk/src/charge/Methods.ts`, trimmed to the arm this project
 * actually runs:
 *
 *   type: "transaction" — **server-broadcast (pull mode)**. The client signs a
 *   Soroban SEP-41 `transfer` invocation and sends the serialised envelope as
 *   `payload.transaction`; the server verifies the gate and broadcasts.
 *
 * The push arms (`signedHash`, `hash`) are removed on purpose: Fibber never
 * lets a client push a payment straight to the chain without the server
 * re-running the in-contract gate. One rail, one path.
 *
 * `MAX_XDR_LENGTH` is 16 KiB rather than the stock 8 KiB because an
 * assembled transaction plus a CAP-71 delegate authorization entry exceeds
 * 8 KiB of base64.
 */
export const MAX_XDR_LENGTH = 16_384

/** CAIP-2 network identifiers used in `methodDetails.network`. */
export const NETWORK_IDS: Record<string, string> = {
  'Test SDF Network ; September 2015': 'stellar:testnet',
  'Public Global Stellar Network ; September 2015': 'stellar:pubnet',
}

/**
 * The short network name (`testnet`) a passphrase corresponds to — the part of
 * the CAIP-2 identifier after `stellar:`, and the part a `did:pkh:stellar:…`
 * DID carries. Throws for an unknown passphrase rather than guessing.
 */
export function networkName(passphrase: string): string {
  const id = NETWORK_IDS[passphrase]
  if (!id) throw new Error(`[fibber] unknown network passphrase: "${passphrase}"`)
  return id.slice('stellar:'.length)
}

export const charge = Method.from({
  name: 'stellar',
  intent: 'charge',
  schema: {
    credential: {
      payload: z.discriminatedUnion('type', [
        /** Pull mode: client sends the signed envelope as `payload.transaction`. */
        z.object({
          transaction: z.string().check(z.maxLength(MAX_XDR_LENGTH)),
          type: z.literal('transaction'),
        }),
      ]),
    },
    request: z.object({
      /** Payment amount in base units (stroops). */
      amount: z.string(),
      /** SEP-41 token contract address (C...) for the token to transfer. */
      currency: z.string(),
      /** Recipient Stellar public key (G...) or contract address (C...). */
      recipient: z.string(),
      /** Optional human-readable description. */
      description: z.optional(z.string()),
      /** Merchant-provided reconciliation ID (e.g. order ID, invoice number). */
      externalId: z.optional(z.string()),
      /** Method-specific details injected by the server via `request()`. */
      methodDetails: z.optional(
        z.object({
          /** CAIP-2 network identifier (e.g. "stellar:testnet"). */
          network: z.string(),
          /** Credential payload types the server accepts. */
          credentialTypes: z.optional(z.array(z.string())),
          /** Per-challenge nonce (UUID); the server uses it for replay protection. */
          reference: z.optional(z.string()),
          /** ISO 8601 time the server issued the challenge. */
          issuedAt: z.optional(z.string()),
        }),
      ),
    }),
  },
})

/**
 * Convert a human-readable amount to base units.
 *
 * Copied from the MIT-licensed `stellar-mpp-sdk/sdk/src/shared/units.ts` so
 * the server and the agent agree on rounding without pulling in the whole SDK.
 *
 * @example toBaseUnits('0.01', 7) === '100000'
 */
export function toBaseUnits(amount: string, decimals: number): string {
  if (amount.startsWith('-')) return '-' + toBaseUnits(amount.slice(1), decimals)
  const parts = amount.split('.')
  if (parts.length > 2) throw new Error(`Invalid amount: "${amount}" contains multiple decimal points`)
  const [whole = '0', frac = ''] = parts
  if (decimals === 0) return BigInt(whole).toString()
  if (frac.length > decimals)
    throw new Error(
      `Precision loss: "${amount}" has ${frac.length} fractional digits but only ${decimals} are supported`,
    )
  const paddedFrac = frac.padEnd(decimals, '0')
  const result = (BigInt(whole) * 10n ** BigInt(decimals) + BigInt(paddedFrac)).toString()
  if (result === '0' && !/^0(\.0*)?$/.test(amount))
    throw new Error(`Precision loss: "${amount}" rounds to zero base units`)
  return result
}

/** Convert base units back to a human-readable amount. */
export function fromBaseUnits(amount: bigint | string, decimals: number): string {
  const value = typeof amount === 'bigint' ? amount : BigInt(amount)
  const negative = value < 0n
  const abs = negative ? -value : value
  const base = 10n ** BigInt(decimals)
  const whole = abs / base
  const frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`
}
