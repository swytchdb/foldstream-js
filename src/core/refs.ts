import { FoldstreamError } from './errors'

/** A breakout value. Events carry text, so every value is compared as the text it prints as. */
export type BreakoutValue = string | number | boolean | bigint

/**
 * How an aggregate is named:
 *
 * - `'signups'` — an aggregate by its ID;
 * - `['sold', 42, 7]` — an aggregate with a breakout and one value per breakout field, in the definition's order;
 * - `{ id: 'sold', breakout: [42, 7] }` — the same, spelled out;
 * - `'sold:42:7'` — the same, as the HTTP API spells it (each value escaped as a query component).
 */
export type AggregateRef =
  | string
  | readonly [id: string, ...breakout: BreakoutValue[]]
  | { readonly id: string; readonly breakout?: readonly BreakoutValue[] }

/** What to read or watch. */
export interface Query {
  aggregates?: readonly AggregateRef[]
  funnels?: readonly string[]
}

/** One result: an aggregate (with its combination, if it has a breakout) or a funnel. */
export interface Item {
  readonly kind: 'aggregate' | 'funnel' | 'breakout'
  readonly id: string
  readonly breakout: readonly string[]
  /** Names the item among a project's results; aggregate and funnel IDs are drawn separately. */
  readonly key: string
  /** How a request names it. */
  readonly spec: string
}

/** The most aggregates and funnels one request may name. */
export const MAX_PER_REQUEST = 100

function checkId(id: unknown, what: string): string {
  if (typeof id !== 'string' || id === '' || /[,:\s]/.test(id)) {
    throw new FoldstreamError('config', `${JSON.stringify(id)} is not ${what} ID.`)
  }
  return id
}

export function aggregateItem(id: string, breakout: readonly BreakoutValue[] = []): Item {
  checkId(id, 'an aggregate')
  const values = breakout.map((v) => {
    if (v === null || v === undefined) {
      throw new FoldstreamError('config', `Aggregate ${JSON.stringify(id)} was given an empty breakout value.`)
    }
    return String(v)
  })
  const spec = [id, ...values.map(encodeURIComponent)].join(':')
  return { kind: 'aggregate', id, breakout: values, key: `a:${spec}`, spec }
}

export function breakoutItem(id: string): Item {
  checkId(id, 'an aggregate')
  return { kind: 'breakout', id, breakout: [], key: `b:${id}`, spec: id }
}

export function funnelItem(id: string): Item {
  checkId(id, 'a funnel')
  return { kind: 'funnel', id, breakout: [], key: `f:${id}`, spec: id }
}

/**
 * Reads a spec as the API writes it. The server escapes with Go's `url.QueryEscape`, which writes a space as `+`.
 */
export function parseSpec(spec: string): Item {
  const [id = '', ...parts] = spec.split(':')
  try {
    return aggregateItem(
      id,
      parts.map((part) => decodeURIComponent(part.replace(/\+/g, ' '))),
    )
  } catch (cause) {
    if (cause instanceof FoldstreamError) throw cause
    throw new FoldstreamError('config', `${JSON.stringify(spec)} is not readable: escape each breakout value.`, {
      cause,
    })
  }
}

export function toItem(ref: AggregateRef): Item {
  if (typeof ref === 'string') return ref.includes(':') ? parseSpec(ref) : aggregateItem(ref)
  if (Array.isArray(ref)) {
    const [id, ...breakout] = ref as readonly [string, ...BreakoutValue[]]
    return aggregateItem(id, breakout)
  }
  const named = ref as { id: string; breakout?: readonly BreakoutValue[] }
  return aggregateItem(named.id, named.breakout)
}

/** The distinct items a query names, aggregates first. */
export function toItems(query: Query): Item[] {
  const seen = new Map<string, Item>()
  for (const ref of query.aggregates ?? []) {
    const item = toItem(ref)
    seen.set(item.key, item)
  }
  for (const id of query.funnels ?? []) {
    const item = funnelItem(id)
    seen.set(item.key, item)
  }
  return [...seen.values()]
}

/** What a browser token has to cover to read some items: the body of a mint request. */
export interface TokenScope {
  breakouts?: string[]
  aggregates: Array<string | { id: string; breakout: string[] }>
  funnels: string[]
}

export function toScope(items: Iterable<Item>): TokenScope {
  const scope: TokenScope = { aggregates: [], funnels: [] }
  for (const item of items) {
    if (item.kind === 'breakout') (scope.breakouts ??= []).push(item.id)
    else if (item.kind === 'funnel') scope.funnels.push(item.id)
    else if (item.breakout.length > 0) scope.aggregates.push({ id: item.id, breakout: [...item.breakout] })
    else scope.aggregates.push(item.id)
  }
  return scope
}

/** The items a scope lists; the inverse of `toScope`. */
export function scopeItems(scope: { breakouts?: readonly string[]; aggregates?: readonly unknown[]; funnels?: readonly unknown[] }): Item[] {
  const items: Item[] = []
  if (scope.breakouts !== undefined && !Array.isArray(scope.breakouts)) throw new FoldstreamError('config', 'Expected breakout IDs.')
  for (const id of scope.breakouts ?? []) items.push(breakoutItem(id))
  for (const entry of scope.aggregates ?? []) {
    if (typeof entry === 'string') items.push(aggregateItem(entry))
    else if (entry && typeof entry === 'object') {
      const { id, breakout } = entry as { id: string; breakout?: unknown }
      items.push(aggregateItem(id, Array.isArray(breakout) ? (breakout as BreakoutValue[]) : []))
    } else throw new FoldstreamError('config', 'A scope lists aggregates as IDs or as { id, breakout }.')
  }
  for (const id of scope.funnels ?? []) items.push(funnelItem(id as string))
  return items
}

export function searchOf(items: readonly Item[]): URLSearchParams {
  const query = new URLSearchParams()
  const ids = items.filter((i) => i.kind === 'aggregate').map((i) => i.spec)
  const funnels = items.filter((i) => i.kind === 'funnel').map((i) => i.id)
  const wide = items.filter((i) => i.kind === 'breakout').map((i) => i.id)
  if (wide.length) query.set('breakouts', wide.join(','))
  if (ids.length > 0) query.set('ids', ids.join(','))
  if (funnels.length > 0) query.set('funnels', funnels.join(','))
  return query
}

export function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}
