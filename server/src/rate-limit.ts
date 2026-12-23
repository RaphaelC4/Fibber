/**
 * In-memory rate limiting for the public demo buttons.
 *
 * Three routes use it: `/api/inject` (spends the shared, daily-capped model
 * quota), `/api/charge` (signs and submits a payment) and `/api/demo` (runs
 * the full arc — several payments and owner-admin transactions). Two
 * independent guards, both in-memory (the demo is one process — no store,
 * no config):
 *
 *  1. **Per-visitor cooldown** — one run per IP per cooldown window.
 *     Stops a single visitor from burning quota or chain fees in a burst.
 *  2. **Global hourly cap** — at most `hourlyCap` runs per hour across
 *     *all* visitors. This is the shared-resource protector: it holds even
 *     if a client rewrites its own forwarded address, because it never
 *     looks at identity.
 *
 * Both answer 429 with an honest, human message and a `Retry-After` in
 * seconds — a rate limit is a capacity fact, never dressed up as a refusal
 * or a model verdict. A refused attempt costs nothing (the check runs
 * before the scenario, before the lock, before any network call).
 */

/** One live injection per visitor per minute — long enough to blunt bursts. */
export const INJECT_COOLDOWN_MS = 60_000

/** The demo's shared hourly budget of live runs (quota protection). */
export const INJECT_HOURLY_CAP = 20

/** One payment click per visitor per 15 seconds (the chain is shared). */
export const CHARGE_COOLDOWN_MS = 15_000

/** The demo's shared hourly budget of payment clicks. */
export const CHARGE_HOURLY_CAP = 120

/** One full-demo arc per visitor per 3 minutes (the arc takes ~2 min). */
export const DEMO_COOLDOWN_MS = 180_000

/** The demo's shared hourly budget of full-arc runs (each run sends many txs). */
export const DEMO_HOURLY_CAP = 12

/** Sliding window for every global cap. */
export const RATE_WINDOW_MS = 3_600_000

export type RateLimitOptions = {
  cooldownMs?: number
  hourlyCap?: number
  windowMs?: number
  /** Honest sentence for a per-visitor cooldown refusal. */
  cooldownReason?: string
  /** Honest sentence for the global hourly-cap refusal. */
  capReason?: (hourlyCap: number) => string
  /** Injectable clock so tests advance time instead of sleeping. */
  now?: () => number
}

export type RateVerdict =
  | { allowed: true }
  | { allowed: false; retryAfterSec: number; reason: string }

export type RateLimiter = {
  /** Checks and, only when allowed, records the run. */
  take: (ip: string) => RateVerdict
  /**
   * Restarts this visitor's cooldown from now without touching the global
   * cap. Used when a slow request finishes: the cooldown should count from
   * completion, not from admission, or a payment slower than its cooldown
   * would let an immediate retry through.
   */
  mark: (ip: string) => void
  /** Forgets everything (tests; a real server runs until the process ends). */
  reset: () => void
}

/**
 * Builds a limiter. Cooldown is per IP; the cap is global by design — the
 * cap is what survives a spoofed `X-Forwarded-For`, so identity is only
 * ever used for politeness, never for the quota guard.
 */
export function createRateLimiter(opts: RateLimitOptions = {}): RateLimiter {
  const cooldownMs = opts.cooldownMs ?? INJECT_COOLDOWN_MS
  const hourlyCap = opts.hourlyCap ?? INJECT_HOURLY_CAP
  const windowMs = opts.windowMs ?? RATE_WINDOW_MS
  const now = opts.now ?? Date.now
  const cooldownReason =
    opts.cooldownReason ??
    'one live injection per minute per visitor — the demo shares a single model quota; try again shortly'
  const capReason =
    opts.capReason ??
    ((cap: number) =>
      `the demo's live-run budget for this hour is used up (${cap} per hour — one shared model quota); try again later`)

  const lastRunByIp = new Map<string, number>()
  const runs: number[] = [] // timestamps of admitted runs, ascending

  return {
    take(ip: string): RateVerdict {
      const t = now()

      // Per-visitor cooldown.
      const last = lastRunByIp.get(ip)
      if (last !== undefined && t - last < cooldownMs) {
        const waitMs = cooldownMs - (t - last)
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)),
          reason: cooldownReason,
        }
      }

      // Global hourly cap: drop everything that has aged out, then count.
      while (runs.length > 0 && t - runs[0] >= windowMs) runs.shift()
      if (runs.length >= hourlyCap) {
        const waitMs = windowMs - (t - runs[0])
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)),
          reason: capReason(hourlyCap),
        }
      }

      // Admitted: record. The IP map is bounded — a flood of fresh addresses
      // may grow it, so expired entries are swept and a hard ceiling clears
      // the map outright; the cooldown is politeness, the cap is protection.
      if (lastRunByIp.size > 1024) {
        for (const [key, at] of lastRunByIp) if (t - at >= cooldownMs) lastRunByIp.delete(key)
        if (lastRunByIp.size > 4096) lastRunByIp.clear()
      }
      lastRunByIp.set(ip, t)
      runs.push(t)
      return { allowed: true }
    },
    mark(ip: string): void {
      lastRunByIp.set(ip, now())
    },
    reset(): void {
      lastRunByIp.clear()
      runs.length = 0
    },
  }
}
