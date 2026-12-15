import { readFileSync } from 'node:fs'
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk'
import { loadConfig } from './config.js'
import { makeRpc } from './chain.js'
import { adminInvoke } from './admin.js'

/**
 * Owner administration CLI.
 *
 *   npm run admin -- set-scorer <C…>
 *   npm run admin -- set-policy <policy.json>
 *   npm run admin -- set-agent <G…>
 *   npm run admin -- pause | unpause
 *
 * Requires `OWNER_SECRET` in the environment. Every call is enforced by the
 * wallet's `__check_auth` on-chain: a key that is not the owner, or a
 * policy that fails validation, is refused before anything changes.
 * Exit codes: 0 applied, 1 refused or could not run.
 */

const EXIT_OK = 0
const EXIT_FAILED = 1

interface PolicyJson {
  daily_budget: string | number
  window_secs: number
  token_allowlist: string[]
  recipient_allowlist: string[]
  risk_threshold: number
}

function mapEntry(key: string, val: xdr.ScVal): xdr.ScMapEntry {
  return new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })
}

/** Reads a policy file into the `Policy` struct the contract expects. */
function policyScVal(path: string): xdr.ScVal {
  let parsed: PolicyJson
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as PolicyJson
  } catch (error) {
    throw new Error(`could not read policy file "${path}": ${error instanceof Error ? error.message : String(error)}`)
  }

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
  // Soroban requires ScMap keys in lexical order — the host rejects an
  // unsorted map with `Error(Object, InvalidInput)`.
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

function usage(): never {
  console.error(
    [
      'usage: npm run admin -- <command>',
      '',
      '  set-scorer <C…>      point the wallet at a risk scorer contract',
      '  set-policy <file>    replace the spending policy (see scripts/policy.json)',
      '  set-agent <G…>       re-register the agent key',
      '  pause | unpause      suspend or resume agent payments',
      '',
      'requires OWNER_SECRET in the environment (or .env).',
    ].join('\n'),
  )
  process.exit(EXIT_FAILED)
}

async function main(): Promise<number> {
  const [command, argument] = process.argv.slice(2)
  if (!command) usage()

  const cfg = loadConfig()
  const ownerSecret = process.env.OWNER_SECRET?.trim()
  if (!ownerSecret) throw new Error('missing required environment variable OWNER_SECRET.')

  let call: { fn: string; args: xdr.ScVal[] }
  switch (command) {
    case 'set-scorer':
      if (!argument) usage()
      call = { fn: 'set_scorer', args: [Address.fromString(argument).toScVal()] }
      break
    case 'set-policy':
      if (!argument) usage()
      call = { fn: 'set_policy', args: [policyScVal(argument)] }
      break
    case 'set-agent':
      if (!argument) usage()
      call = { fn: 'set_agent', args: [Address.fromString(argument).toScVal()] }
      break
    case 'pause':
      call = { fn: 'pause', args: [] }
      break
    case 'unpause':
      call = { fn: 'unpause', args: [] }
      break
    default:
      usage()
  }

  console.log(`Fibber admin — ${call.fn} on ${cfg.wallet} (testnet)`)
  const server = makeRpc(cfg.rpcUrl)
  const result = await adminInvoke(cfg, server, ownerSecret, call)

  if (result.status === 'SUCCESS') {
    console.log(`APPLIED  ${call.fn}`)
    console.log(`  tx     https://stellar.expert/explorer/testnet/tx/${result.hash}`)
    return EXIT_OK
  }
  console.log(`REFUSED  ${call.fn} ended as ${result.status}`)
  console.log(`  tx     https://stellar.expert/explorer/testnet/tx/${result.hash}`)
  return EXIT_FAILED
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(`[fibber/admin] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = EXIT_FAILED
}
