// @vitest-environment happy-dom
import { createElement } from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp, defineComponent, h, ref } from 'vue'
import { createFoldstream, type Foldstream } from '../src/index'
import * as R from '../src/react'
import * as V from '../src/vue'
import { startMock, until, type Mock } from './mock'

let mock: Mock
let fs: Foldstream

beforeEach(async () => {
  mock = await startMock()
  mock.aggregates.set('signups', 0).set('sold', 2)
  mock.funnels.set('checkout', 3)
  mock.set('signups', 7)
  mock.set('sold', 3, ['42', '7'])
  mock.setFunnel('checkout', [120, 45, 9])
  // The page's token is the backend key here: the mock reads either, and the bindings are what is under test.
  fs = createFoldstream({
    project: 'my-shop',
    apiUrl: mock.apiUrl,
    collectUrl: mock.collectUrl,
    token: () => `tok.${Buffer.from(JSON.stringify({ p: 'my-shop', a: ['signups', 'sold:42:7', 'sold:43:7'], f: ['checkout'], exp: Date.now() + 60_000 })).toString('base64url')}`,
  })
})

afterEach(async () => {
  fs.close()
  await mock.close()
})

// happy-dom's fetch is a browser's: it asks permission (OPTIONS) before sending the Authorization header.
const streams = () => mock.requests.filter((r) => r.startsWith('GET') && r.includes('/results/stream')).length
const preflights = () => mock.requests.filter((r) => r.startsWith('OPTIONS')).length

describe('react', () => {
  it('renders live values from one shared stream and follows changing arguments', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const host = document.createElement('div')
    const root = createRoot(host)
    function Numbers(props: { shop: number | null }) {
      const signups = R.useAggregate('signups')
      const sold = R.useAggregate('sold', props.shop, 7)
      const steps = R.useFunnel('checkout')
      const status = R.useFoldstreamStatus()
      return createElement('p', null, `${signups ?? '-'}|${sold ?? '-'}|${steps?.join(',') ?? '-'}|${status}`)
    }
    const render = (shop: number | null) =>
      act(() => root.render(createElement(R.FoldstreamProvider, { client: fs }, createElement(Numbers, { shop }))))

    await render(null)
    expect(host.textContent).toBe('-|-|-|idle')
    await act(() => until(() => host.textContent === '7|-|120,45,9|live'))
    expect(streams()).toBe(1)
    expect(preflights()).toBeGreaterThan(0)

    await render(42)
    await act(() => until(() => host.textContent === '7|3|120,45,9|live'))
    await act(async () => {
      mock.set('signups', 8)
      await until(() => host.textContent === '8|3|120,45,9|live')
    })

    await render(43)
    await act(() => until(() => host.textContent === '8|0|120,45,9|live'))

    await act(() => root.unmount())
    await until(() => mock.open() === 0)
  })

  it('says what is missing when there is no provider', () => {
    function Lost() {
      R.useAggregate('signups')
      return null
    }
    const root = createRoot(document.createElement('div'))
    expect(() => act(() => root.render(createElement(Lost)))).toThrow(/FoldstreamProvider/)
  })
})

describe('vue', () => {
  it('gives refs that follow the stream and their reactive arguments', async () => {
    const shop = ref<number | null>(null)
    const Numbers = defineComponent({
      setup() {
        const signups = V.useAggregate('signups')
        const sold = V.useAggregate('sold', shop, () => 7)
        const steps = V.useFunnel('checkout')
        const status = V.useFoldstreamStatus()
        return () => h('p', `${signups.value ?? '-'}|${sold.value ?? '-'}|${steps.value?.join(',') ?? '-'}|${status.value}`)
      },
    })
    const host = document.createElement('div')
    const app = createApp(Numbers).use(V.foldstreamPlugin(fs))
    app.mount(host)
    expect(host.textContent).toBe('-|-|-|idle')
    await until(() => host.textContent === '7|-|120,45,9|live')
    expect(streams()).toBe(1)

    shop.value = 42
    await until(() => host.textContent === '7|3|120,45,9|live')
    mock.set('sold', 4, ['42', '7'])
    await until(() => host.textContent === '7|4|120,45,9|live')

    app.unmount()
    await until(() => mock.open() === 0)
  })
})
