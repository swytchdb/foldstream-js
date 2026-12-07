import {
  getCurrentScope,
  inject,
  onScopeDispose,
  provide,
  readonly,
  shallowRef,
  toValue,
  watch,
  type App,
  type InjectionKey,
  type MaybeRefOrGetter,
  type Ref,
} from 'vue'
import type { Foldstream, Live } from './core/client'
import { FoldstreamError } from './core/errors'
import type { Status } from './core/live'
import type { BreakoutValue } from './core/refs'

export const foldstreamKey: InjectionKey<Foldstream> = Symbol('foldstream')

/**
 * Makes a client available to every component: `app.use(foldstreamPlugin(fs))`.
 *
 * ```ts
 * const fs = createFoldstream({ project: 'my-shop', tokenUrl: '/api/foldstream-token' })
 * createApp(App).use(foldstreamPlugin(fs)).mount('#app')
 * ```
 */
export function foldstreamPlugin(client: Foldstream): { install(app: App): void } {
  return { install: (app) => void app.provide(foldstreamKey, client) }
}

/** Makes a client available to a component's descendants, in place of the plugin. */
export function provideFoldstream(client: Foldstream): void {
  provide(foldstreamKey, client)
}

/** The client in use, for `track` and anything else. */
export function useFoldstream(): Foldstream {
  const client = inject(foldstreamKey, null)
  if (!client) {
    throw new FoldstreamError('config', 'No Foldstream client here: app.use(foldstreamPlugin(client)) first.')
  }
  return client
}

// Streams are for pages. While rendering on a server a result shows what the client was seeded with.
const inPage = typeof window !== 'undefined'

/** Any live result as a ref; a source of `null` watches nothing. */
export function useLive<T>(source: () => Live<T> | null | undefined): Readonly<Ref<T | undefined>> {
  const value = shallowRef<T | undefined>()
  let stop: (() => void) | undefined
  watch(
    source,
    (live) => {
      stop?.()
      stop = undefined
      value.value = live?.get()
      if (live && inPage) stop = live.subscribe((next) => (value.value = next))
    },
    { immediate: true },
  )
  if (getCurrentScope()) onScopeDispose(() => stop?.())
  return readonly(value) as Readonly<Ref<T | undefined>>
}

/**
 * An aggregate's live value as a ref, `undefined` until the first one arrives.
 *
 * ```vue
 * <script setup lang="ts">
 * const signups = useAggregate('signups')
 * const sold = useAggregate('sold', () => props.shopId, () => props.productId)
 * </script>
 * <template>{{ signups ?? '—' }}</template>
 * ```
 *
 * The ID and each breakout value may be a value, a ref or a getter. While any is `null` or `undefined` nothing is
 * watched. Every composable on the page shares one stream.
 */
export function useAggregate(
  id: MaybeRefOrGetter<string | null | undefined>,
  ...breakout: Array<MaybeRefOrGetter<BreakoutValue | null | undefined>>
): Readonly<Ref<number | undefined>> {
  const client = useFoldstream()
  return useLive(() => {
    const name = toValue(id)
    const values = breakout.map((value) => toValue(value))
    if (name == null || name === '' || values.some((value) => value == null)) return null
    return client.aggregate(name, ...(values as BreakoutValue[]))
  })
}

/**
 * A funnel's live completions as a ref, one count per step in the order the steps were configured. For an
 * instance of a template, pass the instance's ID.
 */
export function useFunnel(id: MaybeRefOrGetter<string | null | undefined>): Readonly<Ref<readonly number[] | undefined>> {
  const client = useFoldstream()
  return useLive(() => {
    const name = toValue(id)
    return name ? client.funnel(name) : null
  })
}

/** Whether results are arriving: `'idle'`, `'connecting'`, `'live'` or `'reconnecting'`. */
export function useFoldstreamStatus(): Readonly<Ref<Status>> {
  const client = useFoldstream()
  const status = shallowRef<Status>(client.status)
  const stop = client.onStatus((next) => (status.value = next))
  if (getCurrentScope()) onScopeDispose(stop)
  return readonly(status)
}
