import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { KEEP_AWAKE_INTERVAL_MS, startKeepAwake } from '../src/keep-awake.js'

/**
 * The hosted-demo keep-alive: on Render the server pings its own public
 * health endpoint through the router, which resets the free plan's idle
 * timer so the instance never sleeps under a judge. Off entirely without a
 * public URL (local dev, this suite), silent when healthy, honest in the
 * log when a ping fails — never a throw, never a dependency of correctness.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('startKeepAwake — the hosted instance never idles out', () => {
  it('arms nothing without a public URL — local dev and tests ping nothing', () => {
    let calls = 0
    const keepAwake = startKeepAwake(undefined, {
      fetchImpl: async () => {
        calls += 1
        return { ok: true, status: 200 }
      },
    })
    assert.equal(keepAwake, null)
    assert.equal(calls, 0)
  })

  it('pings the health endpoint immediately and on the interval; stop() ends it', async () => {
    const urls: string[] = []
    let logged = ''
    const keepAwake = startKeepAwake('https://fibber-demo.onrender.com/', {
      intervalMs: 20,
      fetchImpl: async (input) => {
        urls.push(input)
        return { ok: true, status: 200 }
      },
      log: (line) => {
        logged += line
      },
    })
    assert.ok(keepAwake)
    assert.equal(
      urls.length,
      1,
      'the boot ping fires immediately — right after a deploy the instance is up, keep it up',
    )
    assert.equal(
      urls[0],
      'https://fibber-demo.onrender.com/api/health',
      'through Render’s router, where the idle timer is watched',
    )
    assert.equal(keepAwake.target, urls[0], 'the boot log names exactly what is pinged')

    await sleep(75)
    assert.ok(urls.length >= 2, 'the ping repeats on the interval')
    keepAwake.stop()
    const settled = urls.length
    await sleep(60)
    assert.equal(urls.length, settled, 'stop() cancels the interval')
    assert.equal(logged, '', 'successful pings are silent — no log noise every 10 minutes')
  })

  it('a failed ping is logged, never thrown — keep-alive is politeness, not correctness', async () => {
    let logged = ''
    const keepAwake = startKeepAwake('https://fibber-demo.onrender.com', {
      intervalMs: 20,
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9')
      },
      log: (line) => {
        logged += line
      },
    })
    assert.ok(keepAwake)
    await sleep(30)
    assert.match(logged, /keep-alive ping failed: connect ECONNREFUSED/)
    keepAwake.stop()
  })

  it('the shipped interval stays under Render’s 15-minute idle window', () => {
    assert.ok(
      KEEP_AWAKE_INTERVAL_MS < 15 * 60 * 1000,
      'a ping cadence at or above the idle window would never prevent a sleep',
    )
  })
})
