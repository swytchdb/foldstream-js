import { FoldstreamError, isAbort } from './errors'
import { DEFAULT_API_URL, DEFAULT_COLLECT_URL, call, describe, resolveFetch, trimUrl, type Fetch } from './http'
import { LiveStore, type BreakoutRow, type Status, type Value } from './live'
import {
  MAX_PER_REQUEST,
  aggregateItem,
  breakoutItem,
  chunks,
  funnelItem,
  parseSpec,
  searchOf,
  toItem,
  toItems,
  type AggregateRef,
  type BreakoutValue,
  type Item,
  type Query,
} from './refs'
import { deliver, eventUrl, type EventProperties, type TrackOptions } from './track'

/** Where a request's credential comes from. */
export interface Credential {
  /** A backend key or browser token that reads these items. */
  get(items: readonly Item[]): Promise<string>
  /** Forgets what it holds, when there is a way to get another. */
  renew?: () => void
}

export interface CommonOptions {
  /** The project's slug. */
  project: string
  /** The developer API. Defaults to `https://api.foldstream.tech`. */
  apiUrl?: string
  /** The collector events are sent to. Defaults to `https://events.foldstream.tech`. */
  collectUrl?: string
  /** Use this in place of the runtime's `fetch`. */
  fetch?: Fetch
  /**
   * Called with every failure nobody awaited: an event that could not be sent, a result a component watches that
   * cannot be read, a lost stream. Defaults to `console.error`.
   */
  onError?: (error: FoldstreamError) => void
  /** Values to show before the first stream answers: a `Results`, or what its `toJSON()` gave on the server. */
  initial?: ResultsData
}

/** Results as plain data, safe to send from a server to a page. */
export interface ResultsData {
  aggregates?: Record<string, number>
  funnels?: Record<string, readonly number[]>
}

/** A set of results read or watched together. */
export class Results implements ResultsData {
  /** Each aggregate's value, keyed the way the HTTP API names it: `id`, or `id:value:value` with a breakout. */
  readonly aggregates: Record<string, number>
  /** Each funnel's completions per step, keyed by its ID. */
  readonly funnels: Record<string, readonly number[]>

  constructor(aggregates: Record<string, number> = {}, funnels: Record<string, readonly number[]> = {}) {
    this.aggregates = aggregates
    this.funnels = funnels
  }

  /** An aggregate's value: `value('signups')`, `value('sold', 42, 7)` or `value(['sold', 42, 7])`. */
  value(ref: AggregateRef, ...breakout: BreakoutValue[]): number | undefined {
    const item = typeof ref === 'string' && breakout.length > 0 ? aggregateItem(ref, breakout) : toItem(ref)
    return this.aggregates[item.spec]
  }

  /** A funnel's completions, one count per step in the order the steps were configured. */
  funnel(id: string): readonly number[] | undefined {
    return this.funnels[id]
  }

  toJSON(): Required<ResultsData> {
    return { aggregates: this.aggregates, funnels: this.funnels }
  }
}

/**
 * One live result. It is a store: `subscribe` starts watching, and the SDK shares one stream among everything
 * watched. Works as it is with React's `useSyncExternalStore` and as a Svelte store.
 */
export interface Live<T> {
  /** The latest value, or `undefined` before the first one has arrived. */
  get(): T | undefined
  /** Why this result cannot be read, if it cannot: the project has no such aggregate, the token does not cover it. */
  readonly error: FoldstreamError | undefined
  /**
   * Calls `listener` now with the latest value and again whenever it changes. Returns a function that stops.
   * Results are observed about once a second.
   */
  subscribe(listener: (value: T | undefined) => void): () => void
  /** Reads the current value once, without opening a stream. */
  read(): Promise<T>
}

/** What both the page's and the server's client can do. */
export class Foldstream {
  readonly project: string
  protected readonly apiUrl: string
  protected readonly collectUrl: string
  protected readonly fetcher: Fetch
  protected readonly credential: Credential
  protected readonly report: (error: FoldstreamError) => void
  private readonly store: LiveStore
  private readonly handles = new Map<string, Live<Value>>()

  /** @internal Use `createFoldstream` or `createFoldstreamServer`. */
  constructor(options: CommonOptions, credential: Credential) {
    if (typeof options?.project !== 'string' || options.project === '') {
      throw new FoldstreamError('config', 'Foldstream needs the slug of your project: { project: "my-project" }.')
    }
    this.project = options.project
    this.apiUrl = trimUrl(options.apiUrl ?? DEFAULT_API_URL)
    this.collectUrl = trimUrl(options.collectUrl ?? DEFAULT_COLLECT_URL)
    this.fetcher = resolveFetch(options.fetch)
    this.credential = credential
    const onError = options.onError ?? ((error: FoldstreamError) => console.error(`[foldstream] ${error.message}`))
    this.report = (error) => {
      try {
        onError(error)
      } catch {
        // A handler that throws must not take a stream down with it.
      }
    }
    this.store = new LiveStore({
      open: (items, signal) => this.request('/results/stream', items, signal, 'text/event-stream', false),
      probe: async (items, signal) => {
        if (!items.some((item) => item.kind === 'breakout')) return this.request('/results', items, signal, 'application/json', false)
        const res = await this.request('/results/stream', items, signal, 'text/event-stream', false)
        await res.body?.cancel()
      },
      onError: this.report,
      ...(credential.renew ? { renew: () => credential.renew!() } : {}),
    })
    if (options.initial) this.seed(options.initial)
  }

  protected path(rest: string): string {
    return `${this.apiUrl}/v1/projects/${encodeURIComponent(this.project)}${rest}`
  }

  /** A GET naming some items. With `again`, a refused credential is replaced once and the request repeated. */
  private async request(rest: string, items: Item[], signal: AbortSignal | undefined, accept: string, again: boolean, query = searchOf(items)) {
    const send = async () =>
      call(this.fetcher, this.path(rest), {
        query,
        token: await this.credential.get(items),
        accept,
        ...(signal ? { signal } : {}),
      })
    try {
      return await send()
    } catch (error) {
      const refused = error instanceof FoldstreamError && (error.status === 401 || error.status === 403)
      if (!again || !refused || !this.credential.renew) throw error
      this.credential.renew()
      return send()
    }
  }

  /**
   * A live aggregate. With a breakout, give one value per breakout field in the definition's order:
   * `fs.aggregate('sold', shopId, productId)`.
   */
  aggregate(id: string, ...breakout: BreakoutValue[]): Live<number> {
    return this.handle(breakout.length > 0 ? aggregateItem(id, breakout) : toItem(id)) as Live<number>
  }

  /** Receive each recorded combination and subsequent new or changed rows. Returns an unsubscribe function. */
  subscribeBreakouts(id: string, listener: (row: BreakoutRow) => void): () => void {
    return this.store.subscribe(breakoutItem(id), (row) => {
      if (row) listener(row)
    })
  }

  /** A live funnel: its completions, one count per step in the order the steps were configured. */
  funnel(id: string): Live<readonly number[]> {
    return this.handle(funnelItem(id)) as Live<readonly number[]>
  }

  private handle(item: Item): Live<Value> {
    let handle = this.handles.get(item.key)
    if (handle) return handle
    const store = this.store
    const read = async () => {
      const results = await this.read(item.kind === 'funnel' ? { funnels: [item.id] } : { aggregates: [item.spec] })
      return (item.kind === 'funnel' ? results.funnels[item.id] : results.aggregates[item.spec]) as Value
    }
    handle = {
      get: () => store.get(item.key),
      get error() {
        return store.error(item.key)
      },
      subscribe: (listener) => {
        const unsubscribe = store.subscribe(item, () => listener(store.get(item.key)))
        listener(store.get(item.key))
        return unsubscribe
      },
      read,
    }
    this.handles.set(item.key, handle)
    return handle
  }

  /** Read intervals overlapping [from, to) in Unix milliseconds. */
  async series(ref: AggregateRef, range: { from: number; to: number; interval?: string; signal?: AbortSignal }):
    Promise<{ interval: string; points: Array<{ start: number; value: number }> }> {
    const items = [toItem(ref)]
    const query = searchOf(items)
    query.set('from', String(range.from))
    query.set('to', String(range.to))
    if (range.interval) query.set('interval', range.interval)
    const response = await this.request('/results/series', items, range.signal, 'application/json', true, query)
    return await response.json() as { interval: string; points: Array<{ start: number; value: number }> }
  }

  /**
   * Reads current results once.
   *
   * ```ts
   * const results = await fs.read({ aggregates: ['signups', ['sold', 42, 7]], funnels: ['checkout'] })
   * results.value('sold', 42, 7) // 3
   * results.funnel('checkout')   // [120, 45, 9]
   * ```
   */
  async read(query: Query, options: { signal?: AbortSignal } = {}): Promise<Results> {
    const items = toItems(query)
    if (items.length === 0) {
      throw new FoldstreamError('config', 'read() needs at least one aggregate or funnel.')
    }
    const results = new Results()
    await Promise.all(
      chunks(items, MAX_PER_REQUEST).map(async (part) => {
        const res = await this.request('/results', part, options.signal, 'application/json', true)
        const body = (await res.json()) as ResultsData
        for (const [spec, value] of Object.entries(body.aggregates ?? {})) results.aggregates[parseSpec(spec).spec] = value
        Object.assign(results.funnels, body.funnels)
      }),
    )
    return results
  }

  /**
   * Watches results together. `listener` is called once every result has a first value, and again whenever one
   * changes. Returns a function that stops watching.
   *
   * ```ts
   * const stop = fs.watch({ aggregates: ['signups'], funnels: ['checkout'] }, (results) => {
   *   render(results.value('signups'), results.funnel('checkout'))
   * })
   * ```
   */
  watch(query: Query, listener: (results: Results) => void): () => void {
    const items = toItems(query)
    let queued = false
    let stopped = false
    const emit = () => {
      queued = false
      if (stopped) return
      const results = new Results()
      for (const item of items) {
        const value = this.store.get(item.key)
        if (value === undefined) {
          // Still waiting for its first value, unless it never will have one.
          if (!this.store.error(item.key)) return
        } else if (item.kind === 'funnel') results.funnels[item.id] = value as readonly number[]
        else results.aggregates[item.spec] = value as number
      }
      listener(results)
    }
    const changed = () => {
      if (queued) return
      queued = true
      queueMicrotask(emit)
    }
    const stops = items.map((item) => this.store.subscribe(item, changed))
    changed()
    return () => {
      stopped = true
      for (const stop of stops) stop()
    }
  }

  /**
   * The same as `watch`, to loop over: `for await (const results of fs.stream({ aggregates: ['signups'] })) { … }`.
   * Leaving the loop stops watching. A reader slower than the results skips to the newest.
   */
  async *stream(query: Query, options: { signal?: AbortSignal } = {}): AsyncGenerator<Results, void, void> {
    let latest: Results | undefined
    let wake: (() => void) | undefined
    const stop = this.watch(query, (results) => {
      latest = results
      wake?.()
    })
    const aborted = () => wake?.()
    options.signal?.addEventListener('abort', aborted)
    try {
      while (!options.signal?.aborted) {
        if (latest) {
          const next = latest
          latest = undefined
          yield next
        } else {
          await new Promise<void>((resolve) => (wake = resolve))
          wake = undefined
        }
      }
    } finally {
      options.signal?.removeEventListener('abort', aborted)
      stop()
    }
  }

  /**
   * Sends an event. It never throws and never rejects, so it needs no `await` and no `catch`: it resolves to
   * whether the event was sent, and a failure goes to `onError`.
   *
   * ```ts
   * fs.track('purchase', { value: 49.99, currency: 'EUR', shop_id: 42 })
   * ```
   *
   * "Sent" is all the collector tells anyone: it does not say whether the project exists or has events left.
   */
  async track(event: string, properties?: EventProperties, options?: TrackOptions): Promise<boolean> {
    try {
      await deliver(this.fetcher, eventUrl(this.collectUrl, this.project, event, properties, options))
      return true
    } catch (cause) {
      if (!isAbort(cause)) {
        this.report(
          cause instanceof FoldstreamError
            ? cause
            : new FoldstreamError('network', `The event could not be sent: ${describe(cause)}`, { cause }),
        )
      }
      return false
    }
  }

  /** Gives results values to show until their streams answer; see the `initial` option. */
  seed(results: ResultsData): void {
    for (const [spec, value] of Object.entries(results.aggregates ?? {})) this.store.seed(parseSpec(spec), value)
    for (const [id, completions] of Object.entries(results.funnels ?? {})) {
      this.store.seed(funnelItem(id), Object.freeze([...completions]))
    }
  }

  /** Whether results are arriving; see `Status`. */
  get status(): Status {
    return this.store.status
  }

  /** Calls `listener` whenever `status` changes. Returns a function that stops. */
  onStatus(listener: (status: Status) => void): () => void {
    return this.store.onStatus(listener)
  }

  /** Closes every stream. Subscriptions made before this stop receiving values. */
  close(): void {
    this.store.close()
  }
}
