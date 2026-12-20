import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createRateLimiter,
  INJECT_COOLDOWN_MS,
  INJECT_HOURLY_CAP,
  RATE_WINDOW_MS,
} from '../src/rate-limit.js'

/**
 * The live-injection quota guard: a per-visitor cooldown (politeness) and a
 * global hourly cap (protection). The cap must hold even for a visitor who
 * rewrites their forwarded address, refusals must be honest capacity
 * messages with a Retry-After in seconds, and nothing may ever be recorded
 * for a refused attempt — a rejected run costs no quota.
 */

/** A clock tests wind by hand — no sleeping through a real minute. */
function fakeClock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: (ms: number) => (t += ms) }
}

describe('createRateLimiter — per-visitor cooldown', () => {
  it('admits the first run and refuses an immediate second one with a retry hint', () => {
    const clock = fakeClock()
    const limiter = createRateLimiter({ now: clock.now })

    const first = limiter.take('203.0.113.7')
    assert.equal(first.allowed, true)

    const second = limiter.take('203.0.113.7')
    assert.equal(second.allowed, false)
    if (second.allowed) return
    assert.ok(second.retryAfterSec >= 1 && second.retryAfterSec <= Math.ceil(INJECT_COOLDOWN_MS / 1000))
    assert.match(second.reason, /one live injection per minute per visitor/)
    assert.match(second.reason, /single model quota/, 'the reason says why: one shared quota')
  })

  it('admits the same visitor again once the cooldown has elapsed', () => {
    const clock = fakeClock()
    const limiter = createRateLimiter({ now: clock.now })

    assert.equal(limiter.take('203.0.113.7').allowed, true)
    clock.advance(INJECT_COOLDOWN_MS - 1)
    assert.equal(limiter.take('203.0.113.7').allowed, false, 'one millisecond early is still refused')
    clock.advance(1)
    assert.equal(limiter.take('203.0.113.7').allowed, true, 'the cooldown is inclusive at its edge')
  })

  it('never lets one visitor block another', () => {
    const clock = fakeClock()
    const limiter = createRateLimiter({ now: clock.now })

    assert.equal(limiter.take('203.0.113.7').allowed, true)
    assert.equal(limiter.take('203.0.113.8').allowed, true, 'a different visitor is unaffected')
    assert.equal(limiter.take('203.0.113.7').allowed, false, 'the first is still in cooldown')
  })
})

describe('createRateLimiter — the global hourly cap', () => {
  it('refuses every visitor, new ones included, once the hour’s budget is spent', () => {
    const clock = fakeClock()
    const cap = 3
    const limiter = createRateLimiter({ hourlyCap: cap, now: clock.now })

    for (let i = 0; i < cap; i++) {
      const verdict = limiter.take(`203.0.113.${i}`)
      assert.equal(verdict.allowed, true, `run ${i + 1} of ${cap} fits inside the budget`)
    }

    const overflow = limiter.take('198.51.100.1') // a brand-new visitor
    assert.equal(overflow.allowed, false, 'the cap is identity-blind — no address sneaks past it')
    if (overflow.allowed) return
    assert.match(overflow.reason, /budget for this hour is used up/)
    assert.match(overflow.reason, new RegExp(`${cap} per hour`), 'the message states the real limit')
    assert.ok(overflow.retryAfterSec >= 1 && overflow.retryAfterSec <= Math.ceil(RATE_WINDOW_MS / 1000))
  })

  it('slides: runs age out of the window and the budget recovers', () => {
    const clock = fakeClock()
    const cap = 2
    const limiter = createRateLimiter({ hourlyCap: cap, now: clock.now })

    assert.equal(limiter.take('203.0.113.1').allowed, true)
    clock.advance(1_000)
    assert.equal(limiter.take('203.0.113.2').allowed, true)
    assert.equal(limiter.take('203.0.113.3').allowed, false, 'budget spent')

    clock.advance(RATE_WINDOW_MS) // both runs have aged out
    assert.equal(limiter.take('203.0.113.4').allowed, true, 'the window slides; the budget returns')
  })

  it('a refused attempt records nothing — rejection costs no quota', () => {
    const clock = fakeClock()
    const limiter = createRateLimiter({ hourlyCap: 1, cooldownMs: 0, now: clock.now })

    assert.equal(limiter.take('203.0.113.1').allowed, true)
    assert.equal(limiter.take('203.0.113.2').allowed, false)
    clock.advance(RATE_WINDOW_MS)
    assert.equal(
      limiter.take('203.0.113.3').allowed,
      true,
      'only the one admitted run counted against the window',
    )
  })
})

describe('createRateLimiter — reset and shipped defaults', () => {
  it('reset() clears both guards', () => {
    const clock = fakeClock()
    const limiter = createRateLimiter({ hourlyCap: 1, now: clock.now })

    assert.equal(limiter.take('203.0.113.1').allowed, true)
    assert.equal(limiter.take('203.0.113.2').allowed, false)
    limiter.reset()
    assert.equal(limiter.take('203.0.113.2').allowed, true, 'after reset the budget is whole again')
  })

  it('the shipped defaults fit a judge session and the daily quota', () => {
    assert.equal(INJECT_COOLDOWN_MS, 60_000, 'one run per visitor per minute')
    assert.equal(INJECT_HOURLY_CAP, 20, 'twenty live runs an hour across everyone')
    assert.ok(
      INJECT_HOURLY_CAP * RATE_WINDOW_MS <= 20 * 3_600_000,
      'the cap is expressed per hour, never per day — the daily quota is the provider’s',
    )
  })
})
