import { Address, xdr } from '@stellar/stellar-sdk'
import { loadConfig } from './config.js'
import { makeRpc } from './chain.js'
import { adminInvoke } from './admin.js'
import { policyScVal, readPolicyFile } from './policy.js'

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
      call = { fn: 'set_policy', args: [policyScVal(readPolicyFile(argument))] }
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
