import { FoldstreamError, isAbort } from './errors'
import { describe } from './http'
import { MAX_PER_REQUEST, aggregateItem, breakoutItem, funnelItem, type BreakoutValue, type Item } from './refs'
import { readEvents } from './sse'

/** An aggregate's value, or a funnel's completions per step. */
export type Value = number | readonly number[]

/**
 * - `idle`: nothing is being watched;
 * - `connecting`: the first connection is being opened;
 * - `live`: every stream is open and results arrive as they change;
 * - `reconnecting`: a stream was lost and is being opened again. Values shown are the last ones seen.
 */
export type Status = 'idle' | 'connecting' | 'live' | 'reconnecting'

export interface LiveDeps {
  /** Opens the result stream for some items, credential included. */
  open(items: Item[], signal: AbortSignal): Promise<Response>
  /** Reads the same items once; used to find which of them a refusal is about. */
  probe(items: Item[], signal: AbortSignal): Promise<unknown>
  /** Forgets the credential in use, so that the next request gets a fresh one. Absent when there is only one. */
  renew?: () => void
  onError(err: FoldstreamError, item?: Item): void
  /** How long subscriptions made together are collected before a stream is opened for them. */
  batchMs?: number
  /** A stream that has been silent this long is opened again. The server sends something every 25 seconds. */
  idleMs?: number
}

export interface BreakoutRow {
  readonly breakout: readonly string[]
  readonly value: number
}

interface Entry {
  rows?: Map<string, BreakoutRow>
  item: Item
  listeners: Set<Listener>
  value: Value | undefined
  error: FoldstreamError | undefined
  conn: Connection | undefined
}

type Listener = { notify: (row?: BreakoutRow) => void }

/**
 * Every result anything is watching, and the fewest streams that carry them. Components subscribe to single
 * results; the store opens one stream per hundred of them and opens it again when what is watched grows.
 */
export class LiveStore {
  readonly entries = new Map<string, Entry>()
  private readonly conns = new Set<Connection>()
  private readonly seeds = new Map<string, Value>()
  private readonly statusListeners = new Set<(status: Status) => void>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private current: Status = 'idle'
  private closed = false
  private readonly online = () => this.conns.forEach((c) => c.wake())

  constructor(readonly deps: LiveDeps) {
    if (typeof globalThis.addEventListener === 'function') globalThis.addEventListener('online', this.online)
  }

  /** Gives a result a value to show before its stream has answered, such as one read while rendering on a server. */
  seed(item: Item, value: Value): void {
    this.seeds.set(item.key, value)
    const entry = this.entries.get(item.key)
    if (entry && entry.value === undefined) {
      entry.value = value
      this.notify(entry)
    }
  }

  get(key: string): Value | undefined {
    const entry = this.entries.get(key)
    return entry ? entry.value : this.seeds.get(key)
  }

  error(key: string): FoldstreamError | undefined {
    return this.entries.get(key)?.error
  }

  subscribe(item: Item, notify: Listener['notify']): () => void {
    if (this.closed) return () => {}
    let entry = this.entries.get(item.key)
    if (!entry) {
      entry = { item, listeners: new Set(), value: this.seeds.get(item.key), error: undefined, conn: undefined }
      this.entries.set(item.key, entry)
    }
    const listener: Listener = { notify }
    entry.listeners.add(listener)
    if (entry.rows) for (const row of entry.rows.values()) notify(row)
    this.schedule()
    const held = entry
    return () => {
      if (held.listeners.delete(listener)) this.schedule()
    }
  }

  get status(): Status {
    return this.current
  }

  onStatus(listener: (status: Status) => void): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  close(): void {
    this.closed = true
    clearTimeout(this.timer)
    if (typeof globalThis.removeEventListener === 'function') globalThis.removeEventListener('online', this.online)
    for (const conn of [...this.conns]) conn.stop()
    this.entries.clear()
    this.refreshStatus()
  }

  private schedule(): void {
    if (this.timer !== undefined || this.closed) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.reconcile()
    }, this.deps.batchMs ?? 10)
  }

  /** Makes the open streams match what is watched. */
  private reconcile(): void {
    for (const [key, entry] of this.entries) {
      if (entry.listeners.size > 0) continue
      // Nobody watches it any more. Its stream keeps running for the others and is not opened again for this.
      entry.conn?.keys.delete(key)
      this.entries.delete(key)
    }
    for (const conn of [...this.conns]) if (conn.keys.size === 0) conn.stop()

    const waiting = [...this.entries.values()].filter((e) => !e.conn && !e.error)
    if (waiting.length > 0) {
      for (const conn of this.conns) {
        if (waiting.length === 0) break
        const room = MAX_PER_REQUEST - conn.keys.size
        if (room <= 0 || conn.stopped) continue
        for (const entry of waiting.splice(0, room)) {
          conn.keys.add(entry.item.key)
          entry.conn = conn
        }
        conn.restart()
      }
      while (waiting.length > 0) {
        const conn = new Connection(this)
        for (const entry of waiting.splice(0, MAX_PER_REQUEST)) {
          conn.keys.add(entry.item.key)
          entry.conn = conn
        }
        this.conns.add(conn)
        void conn.run()
      }
    }
    this.refreshStatus()
  }

  /** Route exact and aggregate-wide events to their separate subscriptions. */
  apply(event: string, data: string): void {
    let payload: { id?: unknown; breakout?: unknown; value?: unknown; completions?: unknown }
    try {
      payload = JSON.parse(data)
    } catch {
      return
    }
    if (typeof payload.id !== 'string') return
    if (event === 'breakout' && typeof payload.value === 'number' && Array.isArray(payload.breakout)) {
      const entry = this.entries.get(breakoutItem(payload.id).key)
      if (!entry || !payload.breakout.every((v) => typeof v === 'string')) return
      const rows = entry.rows ??= new Map<string, BreakoutRow>()
      const key = JSON.stringify(payload.breakout)
      if (rows.get(key)?.value === payload.value) return
      const row = Object.freeze({ breakout: Object.freeze(payload.breakout as string[]), value: payload.value })
      rows.set(key, row)
      this.notify(entry, row)
    } else if (event === 'aggregate' && typeof payload.value === 'number') {
      const breakout = Array.isArray(payload.breakout) ? (payload.breakout as BreakoutValue[]) : []
      this.set(aggregateItem(payload.id, breakout).key, payload.value)
    } else if (event === 'funnel' && Array.isArray(payload.completions)) {
      this.set(funnelItem(payload.id).key, Object.freeze(payload.completions as number[]))
    }
  }

  private set(key: string, value: Value): void {
    const entry = this.entries.get(key)
    if (!entry || same(entry.value, value)) return
    entry.value = value
    this.notify(entry)
  }

  fail(item: Item, error: FoldstreamError): void {
    const entry = this.entries.get(item.key)
    if (!entry) return
    entry.conn?.keys.delete(item.key)
    entry.conn = undefined
    entry.error = error
    this.notify(entry)
    this.deps.onError(error, item)
  }

  private notify(entry: Entry, row?: BreakoutRow): void {
    for (const listener of [...entry.listeners]) listener.notify(row)
  }

  forget(conn: Connection): void {
    this.conns.delete(conn)
    for (const key of conn.keys) {
      const entry = this.entries.get(key)
      if (entry?.conn === conn) entry.conn = undefined
    }
    this.refreshStatus()
  }

  refreshStatus(): void {
    const states = new Set([...this.conns].map((conn) => conn.state))
    const next: Status =
      states.size === 0 ? 'idle' : states.has('reconnecting') ? 'reconnecting' : states.has('connecting') ? 'connecting' : 'live'
    if (next === this.current) return
    this.current = next
    for (const listener of [...this.statusListeners]) listener(next)
  }
}

function same(a: Value | undefined, b: Value): boolean {
  if (typeof a === 'number' || typeof b === 'number' || a === undefined) return a === b
  return a.length === b.length && a.every((n, i) => n === b[i])
}

/** One open stream and the loop that keeps it open. */
class Connection {
  readonly keys = new Set<string>()
  state: 'connecting' | 'live' | 'reconnecting' = 'connecting'
  stopped = false
  private attempt: AbortController | undefined
  /** Set when the stream is being opened again on purpose, which is not a failure. */
  private deliberate = false
  private wakeSleep: (() => void) | undefined

  constructor(private readonly store: LiveStore) {}

  /** Opens the stream again with the keys it has now. */
  restart(): void {
    this.deliberate = true
    this.attempt?.abort()
    this.wake()
  }

  /** Ends a wait between attempts early. */
  wake(): void {
    this.wakeSleep?.()
  }

  stop(): void {
    this.stopped = true
    this.restart()
    this.store.forget(this)
  }

  private setState(state: Connection['state']): void {
    if (this.state === state) return
    this.state = state
    this.store.refreshStatus()
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.wakeSleep = undefined
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.wakeSleep = done
    })
  }

  private async backoff(failures: number): Promise<void> {
    this.setState('reconnecting')
    const ceiling = Math.min(30_000, 500 * 2 ** Math.min(failures - 1, 10))
    await this.sleep(ceiling * (0.5 + Math.random() / 2))
  }

  private items(): Item[] {
    const items: Item[] = []
    for (const key of this.keys) {
      const entry = this.store.entries.get(key)
      if (entry) items.push(entry.item)
    }
    return items
  }

  async run(): Promise<void> {
    const { deps } = this.store
    let failures = 0
    let renewed = false
    let retryMs = 3000
    while (!this.stopped && this.keys.size > 0) {
      const items = this.items()
      const attempt = new AbortController()
      this.attempt = attempt
      this.deliberate = false
      let idle: ReturnType<typeof setTimeout> | undefined
      let opened = 0
      try {
        const res = await deps.open(items, attempt.signal)
        if (!res.body) throw new FoldstreamError('server', 'The result stream has no body.', { status: res.status })
        opened = Date.now()
        this.setState('live')
        const touch = () => {
          clearTimeout(idle)
          idle = setTimeout(() => attempt.abort(), deps.idleMs ?? 60_000)
        }
        touch()
        let expired = false
        for await (const event of readEvents(res.body, { activity: touch, retry: (ms) => (retryMs = ms) })) {
          if (event.event === 'expired') {
            expired = true
            break
          }
          this.store.apply(event.event, event.data)
        }
        clearTimeout(idle)
        if (this.stopped) break
        // A stream that stayed open has proved the credential and the network; one that ended at once has not.
        if (Date.now() - opened >= 1000) {
          failures = 0
          renewed = false
        } else failures++
        if (expired) deps.renew?.()
        if (expired && failures === 0) continue
        if (failures > 0) await this.backoff(failures)
        else {
          this.setState('reconnecting')
          await this.sleep(retryMs * (0.5 + Math.random() / 2))
        }
      } catch (cause) {
        clearTimeout(idle)
        if (this.stopped) break
        if (attempt.signal.aborted || isAbort(cause)) {
          // Opened again on purpose, or the stream had gone silent.
          if (!this.deliberate) await this.backoff(++failures)
          continue
        }
        const error =
          cause instanceof FoldstreamError
            ? cause
            : new FoldstreamError('network', `The result stream failed: ${describe(cause)}`, { cause })
        if ((error.status === 401 || error.status === 403) && deps.renew && !renewed) {
          renewed = true
          deps.renew()
          continue
        }
        if (error.status === 403 || error.status === 422) {
          // One item the credential does not cover, or the project does not have, refuses the whole request.
          // Find which, tell its subscribers, and carry on with the rest.
          try {
            if ((await this.isolate(items, error, attempt.signal)) === 0) for (const item of items) this.store.fail(item, error)
          } catch (probeFailure) {
            if (this.stopped) break
            if (!attempt.signal.aborted && !isAbort(probeFailure)) await this.backoff(++failures)
          }
          continue
        }
        // Asking again will not change these: a refusal, or a client set up in a way that cannot read.
        if ((error.status >= 400 && error.status < 500) || error.code === 'config') {
          for (const item of items) this.store.fail(item, error)
          continue
        }
        failures++
        if (failures === 1) deps.onError(error)
        await this.backoff(failures)
      }
    }
    if (!this.stopped) {
      this.stopped = true
      this.store.forget(this)
    }
  }

  /** Fails the items a refusal is about and returns how many there were. */
  private async isolate(items: Item[], refusal: FoldstreamError, signal: AbortSignal): Promise<number> {
    if (items.length === 1) {
      this.store.fail(items[0]!, refusal)
      return 1
    }
    const middle = Math.ceil(items.length / 2)
    let found = 0
    for (const half of [items.slice(0, middle), items.slice(middle)]) {
      try {
        await this.store.deps.probe(half, signal)
      } catch (cause) {
        if (cause instanceof FoldstreamError && (cause.status === 403 || cause.status === 422)) {
          found += await this.isolate(half, cause, signal)
        } else throw cause
      }
    }
    return found
  }
}
