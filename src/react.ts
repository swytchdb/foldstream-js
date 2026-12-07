import { createContext, createElement, useCallback, useContext, useSyncExternalStore, type ReactNode } from 'react'
import type { Foldstream, Live } from './core/client'
import { FoldstreamError } from './core/errors'
import type { Status } from './core/live'
import type { BreakoutValue } from './core/refs'

const Context = createContext<Foldstream | null>(null)

/**
 * Makes a client available to the hooks below.
 *
 * ```tsx
 * const fs = createFoldstream({ project: 'my-shop', tokenUrl: '/api/foldstream-token' })
 *
 * <FoldstreamProvider client={fs}><App /></FoldstreamProvider>
 * ```
 */
export function FoldstreamProvider(props: { client: Foldstream; children?: ReactNode }): ReactNode {
  return createElement(Context.Provider, { value: props.client }, props.children)
}

/** The client given to `FoldstreamProvider`, for `track` and anything else. */
export function useFoldstream(): Foldstream {
  const client = useContext(Context)
  if (!client) {
    throw new FoldstreamError('config', 'No Foldstream client here: wrap your app in <FoldstreamProvider client={…}>.')
  }
  return client
}

const never = () => () => {}

/** Any live result as state; `null` watches nothing. `useAggregate` and `useFunnel` are this with a name. */
export function useLive<T>(live: Live<T> | null | undefined): T | undefined {
  const subscribe = useCallback((changed: () => void) => (live ? live.subscribe(() => changed()) : never()), [live])
  const get = () => live?.get()
  return useSyncExternalStore(subscribe, get, get)
}

/**
 * An aggregate's live value, `undefined` until the first one arrives.
 *
 * ```tsx
 * const signups = useAggregate('signups')
 * const sold = useAggregate('sold', shopId, productId) // one value per breakout field
 * ```
 *
 * While the ID or a breakout value is `null` or `undefined` nothing is watched, so a value still loading can be
 * passed straight in. Every hook on the page shares one stream.
 */
export function useAggregate(
  id: string | null | undefined,
  ...breakout: Array<BreakoutValue | null | undefined>
): number | undefined {
  const client = useFoldstream()
  const ready = id != null && id !== '' && breakout.every((value) => value != null)
  return useLive(ready ? client.aggregate(id, ...(breakout as BreakoutValue[])) : null)
}

/**
 * A funnel's live completions, one count per step in the order the steps were configured; `undefined` until the
 * first arrive. For an instance of a template, pass the instance's ID.
 */
export function useFunnel(id: string | null | undefined): readonly number[] | undefined {
  const client = useFoldstream()
  return useLive(id ? client.funnel(id) : null)
}

/** Whether results are arriving: `'idle'`, `'connecting'`, `'live'` or `'reconnecting'`. */
export function useFoldstreamStatus(): Status {
  const client = useFoldstream()
  const subscribe = useCallback((changed: () => void) => client.onStatus(changed), [client])
  const get = () => client.status
  return useSyncExternalStore(subscribe, get, () => 'idle' as Status)
}
