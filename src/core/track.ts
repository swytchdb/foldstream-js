import { FoldstreamError } from './errors'
import { describe, type Fetch } from './http'

/** A property value. Events travel as text: a Date is sent as ISO 8601, anything else as it prints. */
export type EventValue = string | number | boolean | bigint | Date | null | undefined

/**
 * An event's properties. A list sends the property once per entry; `null` and `undefined` send nothing. Note that
 * an aggregate's breakout and a funnel's discriminators need their field exactly once per event.
 */
export type EventProperties = Record<string, EventValue | readonly EventValue[]>

export interface TrackOptions {
  /**
   * An identity for this occurrence. The SDK makes one per call, so its own retries are never counted twice; pass
   * yours (an order number, say) and a second `track` of the same occurrence within about ten minutes is not
   * counted again either.
   */
  id?: string
}

const reserved = new Set(['event', 'eid'])

function text(value: Exclude<EventValue, null | undefined>): string {
  return value instanceof Date ? value.toISOString() : String(value)
}

function newId(): string {
  const c = globalThis.crypto
  if (typeof c?.randomUUID === 'function') return c.randomUUID()
  let id = ''
  for (let i = 0; i < 4; i++) id += Math.random().toString(36).slice(2, 10)
  return id
}

/** The collection URL for one event: `<collector>/<project>/?event=…&<property>=…&eid=…`. */
export function eventUrl(
  collectUrl: string,
  project: string,
  event: string,
  properties: EventProperties = {},
  options: TrackOptions = {},
): string {
  if (typeof event !== 'string' || event === '') {
    throw new FoldstreamError('config', 'track() needs the name of the event.')
  }
  const query = new URLSearchParams({ event })
  for (const [name, value] of Object.entries(properties)) {
    if (reserved.has(name)) {
      throw new FoldstreamError('config', `An event cannot have a property named "${name}": the collector reads it itself.`)
    }
    for (const one of Array.isArray(value) ? (value as readonly EventValue[]) : [value as EventValue]) {
      if (one !== null && one !== undefined) query.append(name, text(one))
    }
  }
  query.set('eid', options.id ?? newId())
  return `${collectUrl}/${encodeURIComponent(project)}/?${query}`
}

const delays = [250, 1000]

/**
 * Sends one collection request, again after a failure. A page's request to the collector is `no-cors` (the
 * collector sends no CORS headers), so there the answer cannot be read and only a network failure is known.
 */
export async function deliver(fetcher: Fetch, url: string): Promise<void> {
  const inPage = typeof document !== 'undefined'
  const init: RequestInit = inPage
    ? { method: 'GET', mode: 'no-cors', credentials: 'omit', cache: 'no-store', keepalive: true }
    : { method: 'GET' }
  for (let attempt = 0; ; attempt++) {
    let failure!: FoldstreamError
    let res: Response | undefined
    try {
      res = await fetcher(url, init)
    } catch (cause) {
      failure = new FoldstreamError('network', `The event could not be sent: ${describe(cause)}`, { cause })
    }
    if (res) {
      // Nothing is read, and cancelling lets go of the connection.
      res.body?.cancel().catch(() => {})
      if (res.type === 'opaque' || res.ok) return
      const code = res.status >= 500 ? 'server' : res.status === 404 ? 'not_found' : 'bad_request'
      failure = new FoldstreamError(code, `The collector answered ${res.status}.`, { status: res.status })
      // Asking again will not change a refusal.
      if (res.status < 500) throw failure
    }
    const wait = delays[attempt]
    if (wait === undefined) throw failure
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
}
