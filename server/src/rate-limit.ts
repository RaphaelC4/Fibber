/**
 * Live-injection rate limiting.
 *
 * `/api/inject` is the only endpoint that spends the shared, daily-capped
 * model quota, so it is the only endpoint that needs this. Two independent
 * guards, both in-memory (the demo is one process — no store, no config):
 *
 *  1. **Per-visitor cooldown** — one live run per IP per cooldown window.
 *     Stops a single visitor from burning the quota in a burst.
 *  2. **Global hourly cap** — at most `hourlyCap` live runs per hour across
 *     *all* visitors. This is the quota protector: it holds even if a client
 *     rewrites its own forwarded address, because it never looks at identity.
 *
 * Both answer 429 with an honest, human message and a `Retry-After` in
 * seconds — a rate limit is a capacity fact, never dressed up as a refusal
 * or a model verdict. A refused attempt costs nothing (the check runs
 * before the scenario, before the lock, before any network call).
 */

/** One live run per visitor per minute — long enough to blunt bursts. */
export const INJECT_COOLDOWN_MS = 60_000

/** The demo's shared hourly budget of live runs (quota protection). */
export const INJECT_HOURLY_CAP = 20

/** Sliding window for the global cap. */
export const RATE_WINDOW_MS = 3_600_000

export type RateLimitOptions = {
  cooldownMs?: number
  hourlyCap?: number
  windowMs?: number
  /** Injectable clock so tests advance time instead of sleeping. */
  now?: () => number
}

export type RateVerdict =
  | { allowed: true }
  | { allowed: false; retryAfterSec: number; reason: string }

export type RateLimiter = {
  /** Checks and, only when allowed, records the run. */
  take: (ip: string) => RateVerdict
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
          reason:
            'one live injection per minute per visitor — the demo shares a single model quota; try again shortly',
        }
      }

      // Global hourly cap: drop everything that has aged out, then count.
      while (runs.length > 0 && t - runs[0] >= windowMs) runs.shift()
      if (runs.length >= hourlyCap) {
        const waitMs = windowMs - (t - runs[0])
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)),
          reason: `the demo's live-run budget for this hour is used up (${hourlyCap} per hour — one shared model quota); try again later`,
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
    reset(): void {
      lastRunByIp.clear()
      runs.length = 0
    },
  }
}
