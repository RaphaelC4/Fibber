import { readFileSync } from 'node:fs'
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk'

/**
 * The spending policy as JSON → as the contract's `Policy` struct.
 *
 * Shared by the admin CLI (`npm run admin -- set-policy <file>`), the shipped
 * `scripts/policy*.json` files, and the full-demo arc (which swaps the
 * policy on-chain as part of the choreography). Validation lives here so a
 * policy that could never enforce — zero window, negative budget, empty
 * allowlists — is refused before it reaches the contract (which refuses it
 * too, as `InvalidPolicy` #11).
 */

/** The policy JSON shape shared by `scripts/policy*.json` and the admin CLI. */
export interface PolicyJson {
  daily_budget: string | number
  window_secs: number
  token_allowlist: string[]
  recipient_allowlist: string[]
  risk_threshold: number
}

function mapEntry(key: string, val: xdr.ScVal): xdr.ScMapEntry {
  return new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })
}

/** Reads a policy file. Throws a judge-readable error when it is missing or malformed. */
export function readPolicyFile(path: string): PolicyJson {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PolicyJson
  } catch (error) {
    throw new Error(`could not read policy file "${path}": ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Validates a policy and builds the `Policy` struct `ScVal` the contract
 * expects. Soroban requires ScMap keys in lexical order — the host rejects
 * an unsorted map with `Error(Object, InvalidInput)`.
 */
export function policyScVal(parsed: PolicyJson): xdr.ScVal {
  const budget = BigInt(parsed.daily_budget)
  const window = Number(parsed.window_secs)
  const threshold = Number(parsed.risk_threshold)
  if (budget <= 0n) throw new Error('policy daily_budget must be positive (base units).')
  if (!Number.isInteger(window) || window <= 0) throw new Error('policy window_secs must be a positive integer.')
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100)
    throw new Error('policy risk_threshold must be an integer between 0 and 100.')
  if (!Array.isArray(parsed.token_allowlist) || parsed.token_allowlist.length === 0)
    throw new Error('policy token_allowlist must list at least one token.')
  if (!Array.isArray(parsed.recipient_allowlist) || parsed.recipient_allowlist.length === 0)
    throw new Error('policy recipient_allowlist must list at least one recipient.')

  const address = (value: string): xdr.ScVal => Address.fromString(value).toScVal()
  const entries: [string, xdr.ScVal][] = [
    ['daily_budget', nativeToScVal(budget, { type: 'i128' })],
    ['window_secs', nativeToScVal(window, { type: 'u32' })],
    ['token_allowlist', xdr.ScVal.scvVec(parsed.token_allowlist.map(address))],
    ['recipient_allowlist', xdr.ScVal.scvVec(parsed.recipient_allowlist.map(address))],
    ['risk_threshold', nativeToScVal(threshold, { type: 'u32' })],
  ]
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return xdr.ScVal.scvMap(entries.map(([key, val]) => mapEntry(key, val)))
}
