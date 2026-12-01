import type { CollectionAfterChangeHook } from 'payload'

/**
 * Tell Claude Duet that a ticket was just created, so its "Local PM new-ticket router"
 * scheduled task runs now instead of waiting for its next hourly run (LPM-49).
 *
 * How: one POST to the task's API trigger ("fire URL"). Each call starts a fresh router
 * run, which reads Local PM itself and routes every ticket it has not seen yet. So the
 * call is only a nudge: the ticket key and title it carries are a hint for the log, and
 * the router never acts on them alone.
 *
 * Configuration (Cloud Run env, nothing in the repo):
 *   DUET_ROUTER_FIRE_URL   https://api.anthropic.com/v1/claude_code/routines/trig_.../fire
 *   DUET_ROUTER_TOKEN      the task's bearer token, mounted from Secret Manager
 *   DUET_NOTIFY_MIN_INTERVAL_SECONDS  optional, default 120
 * With either of the first two unset, the hook does nothing (dev, CI, staging).
 *
 * Rules this keeps:
 *  - Never block or fail a ticket create. Every error is logged and swallowed, and the
 *    call gives up after DUET_NOTIFY_TIMEOUT_MS.
 *  - The call is awaited rather than left dangling: Cloud Run only guarantees CPU while a
 *    request is in flight, so a promise left running after the response can stall.
 *  - At most one call per interval per instance. A task allows 30 fires an hour, so the
 *    default of 120 s keeps even a bulk import under the cap. Tickets created inside the
 *    window are still picked up by that run or the next, and the hourly schedule stays
 *    on as the safety net.
 *  - A write can opt out with req.context.skipDuetNotify = true (seeds, imports).
 */

const DUET_NOTIFY_TIMEOUT_MS = 4000
const ANTHROPIC_VERSION = '2023-06-01'
const ROUTINE_BETA = 'experimental-cc-routine-2026-04-01'

let lastFiredAt = 0

type Doc = Record<string, unknown>

function minIntervalMs(): number {
  const raw = Number(process.env.DUET_NOTIFY_MIN_INTERVAL_SECONDS)
  return (Number.isFinite(raw) && raw >= 0 ? raw : 120) * 1000
}

function labelNames(labels: unknown): string {
  if (!Array.isArray(labels)) return ''
  return labels
    .map((l) => String((l as Doc)?.name ?? '').trim())
    .filter(Boolean)
    .join(', ')
}

export const notifyDuetOnCreate: CollectionAfterChangeHook = async ({ doc, operation, req }) => {
  if (operation !== 'create') return doc
  if ((req.context as Doc | undefined)?.skipDuetNotify) return doc

  const url = process.env.DUET_ROUTER_FIRE_URL?.trim()
  const token = process.env.DUET_ROUTER_TOKEN?.trim()
  if (!url || !token) return doc

  const now = Date.now()
  if (now - lastFiredAt < minIntervalMs()) return doc
  lastFiredAt = now

  const d = doc as Doc
  const text = [
    `New Local PM ticket ${String(d.ticketId ?? d.id ?? '')}: ${String(d.title ?? '').slice(0, 200)}`,
    labelNames(d.labels) ? `Labels: ${labelNames(d.labels)}` : '',
  ]
    .filter(Boolean)
    .join('\n')

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-version': ANTHROPIC_VERSION,
        'anthropic-beta': ROUTINE_BETA,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(DUET_NOTIFY_TIMEOUT_MS),
    })
    if (!res.ok) {
      // A 429 means the hourly cap is reached; the scheduled run will catch up.
      req.payload.logger.warn(`Duet notify for ${String(d.ticketId)} got HTTP ${res.status}`)
    }
  } catch (err) {
    req.payload.logger.warn(`Duet notify for ${String(d.ticketId)} failed: ${(err as Error)?.message ?? err}`)
  }

  return doc
}
