/**
 * The hosted-demo keep-alive.
 *
 * The free Render plan sleeps an instance after ~15 minutes without inbound
 * requests, and a cold start costs the first visitor 30–60 seconds. Render
 * sets `RENDER_EXTERNAL_URL` to this service's own public URL; a ping to it
 * travels out through Render's router and back in — an inbound request as
 * far as the idle timer is concerned — so while this process is alive the
 * instance never sleeps and the next judge never eats a cold start.
 *
 * Absent the variable (local dev, tests) nothing is armed and nothing is
 * pinged. A failed ping is logged and swallowed: keep-alive is politeness,
 * not correctness — the demo's own honesty rules never depend on it.
 */

/** How often the self-ping fires. Comfortably under Render's 15-min idle. */
export const KEEP_AWAKE_INTERVAL_MS = 10 * 60 * 1000

/** The slice of `fetch` this module needs — trivially stubbed in tests. */
type PingFetch = (input: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>

export type KeepAwakeOptions = {
  intervalMs?: number
  fetchImpl?: PingFetch
  log?: (line: string) => void
}

export type KeepAwake = {
  /** The exact URL being pinged — for the boot log. */
  target: string
  /** Cancels the interval (tests; a real server runs until the process ends). */
  stop: () => void
}

/**
 * Arms the self-ping when `baseUrl` is a non-empty URL; returns `null`
 * otherwise. The first ping fires immediately — right after a deploy the
 * instance is up, and this keeps it that way.
 */
export function startKeepAwake(baseUrl: string | undefined, opts: KeepAwakeOptions = {}): KeepAwake | null {
  const trimmed = baseUrl?.trim()
  if (!trimmed) return null

  const target = `${trimmed.replace(/\/+$/, '')}/api/health`
  const intervalMs = opts.intervalMs ?? KEEP_AWAKE_INTERVAL_MS
  const fetchImpl = opts.fetchImpl ?? (fetch as unknown as PingFetch)
  const log = opts.log ?? console.log

  const ping = (): void => {
    // Called directly (not deferred): the boot ping must land in the same
    // tick, and a stub that throws synchronously must not escape either.
    try {
      void fetchImpl(target, { signal: AbortSignal.timeout(30_000) })
        .then((res) => {
          if (!res.ok) log(`[fibber] keep-alive ping answered ${res.status}`)
        })
        .catch((error: unknown) => {
          log(`[fibber] keep-alive ping failed: ${error instanceof Error ? error.message : String(error)}`)
        })
    } catch (error: unknown) {
      log(`[fibber] keep-alive ping failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const timer = setInterval(ping, intervalMs)
  timer.unref()
  ping()
  return { target, stop: () => clearInterval(timer) }
}
