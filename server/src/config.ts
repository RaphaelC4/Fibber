import { existsSync } from 'node:fs'
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk'

/**
 * Fail-closed configuration.
 *
 * Every value the rail depends on is read once, validated strictly, and then
 * treated as immutable. A missing or malformed value aborts startup with a
 * message that names the variable — the server never falls back to a default
 * that could widen what the agent is allowed to move.
 *
 * Testnet only: the hackathon runs on testnet and this project must not be
 * pointed at a network that holds real funds.
 */
export interface Config {
  /** HMAC secret that binds issued challenges (>= 32 chars). */
  mppSecretKey: string
  /** Soroban RPC endpoint. */
  rpcUrl: string
  /** Network passphrase mixed into every authorization signature. */
  passphrase: string
  /** The smart account (C…) that holds the funds and runs the gate. */
  wallet: string
  /** The risk scorer contract (C…). */
  scorer: string
  /** Agent secret seed (S…). Signs fees and the delegate authorization. */
  agentSecret: string
  /** Agent public key (G…), derived from the seed. */
  agentPublic: string
  /** Merchant recipient (G…) the demo pays. */
  recipient: string
  /** SEP-41 token contract (C…) — testnet USDC. */
  usdc: string
  /** Token decimals (USDC = 7). */
  decimals: number
  /** Price of one demo resource, in display units. */
  price: string
  /** Agent spending cap per payment, in display units. */
  agentMax: string
  /** HTTP port. */
  port: number
}

const NETWORKS: Record<string, string> = {
  testnet: Networks.TESTNET,
  pubnet: Networks.PUBLIC,
}

function fail(message: string): never {
  throw new Error(`[fibber/config] ${message}`)
}

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) fail(`missing required environment variable ${name}.`)
  return value
}

function contract(name: string): string {
  const value = required(name)
  if (!StrKey.isValidContract(value)) fail(`${name} must be a contract address (C…), got "${value}".`)
  return value
}

function account(name: string): string {
  const value = required(name)
  if (!StrKey.isValidEd25519PublicKey(value))
    fail(`${name} must be a Stellar account address (G…), got "${value}".`)
  return value
}

function seed(name: string): string {
  const value = required(name)
  if (!StrKey.isValidEd25519SecretSeed(value))
    fail(`${name} must be a Stellar secret seed (S…), got a value that does not decode.`)
  return value
}

/** A non-empty decimal amount string with at most `decimals` fractional digits. */
function amount(name: string, value: string, decimals: number): string {
  if (!/^\d+(\.\d+)?$/.test(value)) fail(`${name} must be a positive decimal amount, got "${value}".`)
  const frac = value.split('.')[1] ?? ''
  if (frac.length > decimals)
    fail(`${name}="${value}" has ${frac.length} fractional digits but the token supports ${decimals}.`)
  return value
}

function integer(name: string, min: number, max: number, fallback?: number): number {
  const raw = process.env[name]?.trim() ?? (fallback === undefined ? '' : String(fallback))
  if (!/^\d+$/.test(raw)) fail(`${name} must be an integer, got "${raw}".`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max)
    fail(`${name} must be between ${min} and ${max}, got ${value}.`)
  return value
}

/**
 * Loads `.env` if present (shell-provided variables win), then validates
 * everything the rail needs. Throws on the first problem.
 */
export function loadConfig(): Config {
  if (existsSync('.env')) process.loadEnvFile('.env')

  const mppSecretKey = required('MPP_SECRET_KEY')
  if (mppSecretKey.length < 32)
    fail(`MPP_SECRET_KEY must be at least 32 characters (got ${mppSecretKey.length}).`)

  const networkName = (process.env.STELLAR_NETWORK ?? 'testnet').trim()
  const passphrase = NETWORKS[networkName]
  if (!passphrase)
    fail(`STELLAR_NETWORK must be one of: ${Object.keys(NETWORKS).join(', ')} (got "${networkName}").`)
  if (networkName !== 'testnet')
    fail('Fibber is a testnet-only demo: refusing to run against a network holding real funds.')

  const decimals = Number(process.env.USDC_DECIMALS ?? '7')
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18)
    fail(`USDC_DECIMALS must be an integer between 0 and 18 (got ${decimals}).`)

  const agentSecret = seed('AGENT_SECRET')

  return {
    mppSecretKey,
    rpcUrl: required('SOROBAN_RPC_URL'),
    passphrase,
    wallet: contract('ACCOUNT_ID'),
    scorer: contract('SCORER_ID'),
    agentSecret,
    agentPublic: Keypair.fromSecret(agentSecret).publicKey(),
    recipient: account('STELLAR_RECIPIENT'),
    usdc: contract('USDC_CONTRACT'),
    decimals,
    price: amount('DEMO_PRICE', process.env.DEMO_PRICE ?? '0.01', decimals),
    agentMax: amount('AGENT_MAX', process.env.AGENT_MAX ?? '10', decimals),
    port: integer('PORT', 1, 65535, 8787),
  }
}
