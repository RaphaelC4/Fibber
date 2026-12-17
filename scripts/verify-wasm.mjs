#!/usr/bin/env node
/**
 * One-command proof that the code deployed on testnet IS this repository.
 *
 *   node scripts/verify-wasm.mjs            build + local hash + on-chain hash
 *   node scripts/verify-wasm.mjs --offline  skip the testnet RPC check
 *
 * What it does:
 *   1. runs `stellar contract build` in contracts/  (requires the Stellar CLI)
 *   2. SHA-256s both wasm files and compares them with the hashes recorded
 *      in scripts/DEPLOYMENT.md
 *   3. asks the testnet RPC for the wasm hash of each deployed contract and
 *      compares those too (skipped with --offline)
 *
 * Exit 0 only when every comparison matches. Any mismatch, missing tool or
 * unreachable RPC exits 1 with the exact difference printed — the same
 * fail-closed habit the contracts have.
 *
 * Known-good toolchain (the one that produced the deployed hashes):
 *   stellar-cli 30.0.1, rustc 1.99.1. A different toolchain that still
 *   produces matching hashes is equally valid — the hash is the truth; the
 *   versions below are printed only to make a mismatch diagnosable.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CONTRACTS_DIR = path.join(ROOT, 'contracts')
const DEPLOYMENT = path.join(ROOT, 'scripts', 'DEPLOYMENT.md')
const WASM_DIR = path.join(CONTRACTS_DIR, 'target', 'wasm32v1-none', 'release')
const OFFLINE = process.argv.includes('--offline')

const KNOWN = { cli: '30.0.1', rustc: '1.99.1' }

function fail(message) {
  console.error(`\nFAIL — ${message}`)
  process.exit(1)
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts })
  if (res.error && res.error.code === 'ENOENT') return { missing: true }
  return res
}

// ---- expected values, single source of truth: DEPLOYMENT.md ---------------

if (!existsSync(DEPLOYMENT)) fail(`missing ${DEPLOYMENT}`)
const md = readFileSync(DEPLOYMENT, 'utf8')

const hashMatch = md.match(
  /WASM hashes:\s*account\s+`([0-9a-f]{64})`,\s*risk\s+`([0-9a-f]{64})`/,
)
if (!hashMatch) fail('could not parse the WASM hashes out of scripts/DEPLOYMENT.md')

function contractId(name) {
  const row = md.split(/\r?\n/).find((l) => l.startsWith(`| ${name}`))
  const m = row && row.match(/`(C[A-Z2-7]+)`/)
  return m ? m[1] : null
}

const EXPECTED = {
  fibber_account: { hash: hashMatch[1], id: contractId('fibber_account') },
  fibber_risk: { hash: hashMatch[2], id: contractId('fibber_risk') },
}
for (const [name, e] of Object.entries(EXPECTED)) {
  if (!e.hash) fail(`no recorded hash for ${name} in DEPLOYMENT.md`)
  if (!e.id) fail(`no recorded contract id for ${name} in DEPLOYMENT.md`)
}

// ---- 1/3 build ------------------------------------------------------------

console.log('[1/3] stellar contract build (contracts/) …')
const build = run('stellar', ['contract', 'build'], { cwd: CONTRACTS_DIR, stdio: 'inherit' })
if (build.missing) {
  fail(
    'the Stellar CLI (`stellar`) is not on PATH.\n' +
      '     install: https://developers.stellar.org/docs/tools/stellar-cli/install-cli\n' +
      '     macOS/Linux: curl -fsSL https://github.com/stellar/stellar-cli/raw/main/install.sh | sh\n' +
      '     Windows:     winget install --id Stellar.StellarCLI',
  )
}
if (build.status !== 0) fail('`stellar contract build` failed (see output above)')

// toolchain versions — diagnostics only, never gates the result
const cliV = run('stellar', ['--version'])?.stdout?.match(/^stellar\s+(\S+)/)?.[1] ?? '?'
const rustV = run('rustc', ['--version'])?.stdout?.match(/rustc\s+(\S+)/)?.[1] ?? '?'
console.log(`      toolchain: stellar-cli ${cliV}, rustc ${rustV}`)
if (cliV !== KNOWN.cli || rustV !== KNOWN.rustc) {
  console.log(
    `      note: recorded hashes were produced with stellar-cli ${KNOWN.cli} + rustc ${KNOWN.rustc};` +
      ' if step 2 mismatches, install those versions.',
  )
}

// ---- 2/3 local hashes vs DEPLOYMENT.md ------------------------------------

console.log('[2/3] local wasm SHA-256 vs scripts/DEPLOYMENT.md')
let ok = true
for (const [name, e] of Object.entries(EXPECTED)) {
  const file = path.join(WASM_DIR, `${name}.wasm`)
  if (!existsSync(file)) fail(`expected ${file} after the build — not found`)
  const actual = createHash('sha256').update(readFileSync(file)).digest('hex')
  const match = actual === e.hash
  ok &&= match
  console.log(`      ${name}.wasm  ${match ? 'MATCH   ' : 'MISMATCH'} ${actual}`)
  if (!match) console.log(`      ${' '.repeat(name.length + 11)}expected ${e.hash}`)
}

// ---- 3/3 deployed hashes vs local -----------------------------------------

if (OFFLINE) {
  console.log('[3/3] skipped (--offline): on-chain wasm hash not checked')
} else {
  console.log('[3/3] wasm hash of the deployed contracts (testnet RPC)')
  for (const [name, e] of Object.entries(EXPECTED)) {
    let out = null
    for (let attempt = 1; attempt <= 3 && out === null; attempt++) {
      const res = run('stellar', ['contract', 'info', 'hash', '--id', e.id, '--network', 'testnet'])
      if (res.missing) fail('the Stellar CLI (`stellar`) disappeared from PATH?!')
      if (res.status === 0) out = res.stdout.trim().split(/\s+/).pop()
      else if (attempt === 3) {
        console.log(`      ${name}  UNREACHABLE — testnet RPC did not answer (${e.id})`)
        console.log('      run again, or use --offline to check only the local build')
        ok = false
      }
    }
    const local = createHash('sha256')
      .update(readFileSync(path.join(WASM_DIR, `${name}.wasm`)))
      .digest('hex')
    if (out) {
      const match = out === local
      ok &&= match
      console.log(`      ${name}  ${match ? 'MATCH   ' : 'MISMATCH'} ${out}`)
      if (!match) console.log(`      ${' '.repeat(name.length + 9)}local build is ${local}`)
    }
  }
}

if (!ok) fail('at least one hash did not match — do NOT claim deployed==repo until this passes')
console.log(
  OFFLINE
    ? '\nPASS — this repository builds to the recorded wasm hashes (on-chain check skipped).'
    : '\nPASS — the contracts running on testnet are byte-for-byte this repository.',
)
