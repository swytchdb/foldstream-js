import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFoldstream, FoldstreamError, type Foldstream, type TokenScope } from '../src/index'
import { parseSpec, toItem } from '../src/core/refs'
import { readEvents } from '../src/core/sse'
import { createFoldstreamServer, type FoldstreamServer } from '../src/server'
import { goEscape, startMock, until, type Mock } from './mock'

let mock: Mock
let clients: Foldstream[] = []
let errors: FoldstreamError[] = []

beforeEach(async () => {
  mock = await startMock()
  mock.aggregates.set('signups', 0).set('revenue', 0).set('sold', 2)
  mock.funnels.set('checkout', 3)
  mock.templates.set('by-shop', ['shop_id'])
  mock.set('signups', 7)
  mock.set('revenue', 12.5)
  mock.setFunnel('checkout', [120, 45, 9])
  errors = []
})

afterEach(async () => {
  for (const client of clients) client.close()
  clients = []
  await mock.close()
})

const common = () => ({
  project: 'my-shop',
  apiUrl: mock.apiUrl,
  collectUrl: mock.collectUrl,
  onError: (error: FoldstreamError) => void errors.push(error),
})

function server(): FoldstreamServer {
  const fs = createFoldstreamServer({ ...common(), key: mock.key })
  clients.push(fs)
  return fs
}

/** A page's client whose tokens are minted by `backend`, the way a real page's server would. */
function page(backend: FoldstreamServer, options: { expiresIn?: number; scopes?: TokenScope[] } = {}): Foldstream {
  const fs = createFoldstream({
    ...common(),
    token: (scope) => {
      options.scopes?.push(scope)
      return backend.mintToken({ ...scope, ...(options.expiresIn ? { expiresIn: options.expiresIn } : {}) })
    },
  })
  clients.push(fs)
  return fs
}

const streamsOpened = () => mock.requests.filter((r) => r.includes('/results/stream')).length

describe('naming results', () => {
  it('spells a combination the way the API reads it', () => {
    expect(toItem(['sold', 42, 7]).spec).toBe('sold:42:7')
    expect(toItem({ id: 'sold', breakout: ['a b', 'c:d,e'] }).spec).toBe('sold:a%20b:c%3Ad%2Ce')
    expect(toItem('sold:42:7').breakout).toEqual(['42', '7'])
  })

  it('reads a spec the API wrote with Go escaping as the same result', () => {
    for (const value of ['a b', 'c:d,e', "it's (ok)!*", '1+1', 'ü→€', '']) {
      expect(parseSpec(`sold:${goEscape(value)}`).key).toBe(toItem(['sold', value]).key)
    }
  })

  it('refuses an ID that would be read as something else', () => {
    expect(() => toItem(['a,b'])).toThrow(FoldstreamError)
    expect(() => toItem('')).toThrow(FoldstreamError)
  })
})

describe('server-sent events', () => {
  it('reads events split anywhere, with either line ending', async () => {
    const text = 'retry: 3000\n\nevent: aggregate\r\ndata: {"id":"a",\r\ndata: "value":7}\r\n\r\n: keepalive\n\nevent: expired\ndata: {}\n\n'
    for (const size of [1, 2, 7, text.length]) {
      const bytes = new TextEncoder().encode(text)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size))
          controller.close()
        },
      })
      const seen = []
      let retry = 0
      for await (const event of readEvents(body, { retry: (ms) => (retry = ms) })) seen.push(event)
      expect(seen).toEqual([
        { event: 'aggregate', data: '{"id":"a",\n"value":7}' },
        { event: 'expired', data: '{}' },
      ])
      expect(retry).toBe(3000)
    }
  })
})

describe('reading once', () => {
  it('reads aggregates, combinations and funnels together', async () => {
    mock.set('sold', 3, ['42', 'a b:c'])
    const results = await server().read({ aggregates: ['signups', ['sold', 42, 'a b:c']], funnels: ['checkout'] })
    expect(results.value('signups')).toBe(7)
    expect(results.value('sold', 42, 'a b:c')).toBe(3)
    expect(results.value(['sold', 42, 'a b:c'])).toBe(3)
    expect(results.funnel('checkout')).toEqual([120, 45, 9])
  })

  it('reads one result through its handle', async () => {
    const fs = server()
    expect(await fs.aggregate('revenue').read()).toBe(12.5)
    expect(await fs.aggregate('sold', 1, 2).read()).toBe(0)
    expect(await fs.funnel('checkout').read()).toEqual([120, 45, 9])
  })

  it('splits what does not fit in one request', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `a${i}`)
    for (const id of ids) mock.aggregates.set(id, 0)
    const results = await server().read({ aggregates: ids })
    expect(Object.keys(results.aggregates)).toHaveLength(150)
    expect(mock.requests.filter((r) => r.includes('/results?'))).toHaveLength(2)
  })

  it('says what the API said when it refuses', async () => {
    const error = await server().read({ aggregates: ['nope'] }).catch((e) => e)
    expect(error).toBeInstanceOf(FoldstreamError)
    expect(error).toMatchObject({ code: 'invalid', status: 422, fields: { ids: 'This project has no aggregate "nope".' } })
    expect(error.message).toContain('no aggregate "nope"')

    const stranger = createFoldstreamServer({ ...common(), key: 'fsk_someone-else' })
    await expect(stranger.read({ aggregates: ['signups'] })).rejects.toMatchObject({ code: 'unauthorized', status: 401 })
  })

  it('reports a server that cannot be reached as a network error', async () => {
    const fs = createFoldstreamServer({ ...common(), apiUrl: 'http://127.0.0.1:1', key: mock.key })
    await expect(fs.read({ aggregates: ['signups'] })).rejects.toMatchObject({ code: 'network', status: 0 })
  })
})

describe('the server client', () => {
  it('mints a token for exactly what is listed', async () => {
    const token = await server().mintToken({ aggregates: ['signups', ['sold', 42, 7]], funnels: ['checkout'], expiresIn: 60 })
    expect(mock.mints).toEqual([
      { aggregates: ['signups', { id: 'sold', breakout: ['42', '7'] }], funnels: ['checkout'], expires_in: 60 },
    ])
    expect(token.token).toMatch(/^tok\./)
    expect(Date.parse(token.expires_at)).toBeGreaterThan(Date.now())
  })

  it('instantiates a template, and finds the instance the second time', async () => {
    const fs = server()
    const first = await fs.funnels.instantiate('by-shop', { shop_id: 42 })
    const again = await fs.funnels.instantiate('by-shop', { shop_id: '42' })
    expect(first).toMatchObject({ template: 'by-shop', arguments: ['42'], created: true })
    expect(first.createdAt).toBeInstanceOf(Date)
    expect(again).toMatchObject({ id: first.id, created: false })
    expect(await fs.funnel(first.id).read()).toEqual([0, 0])
    await expect(fs.funnels.instantiate('missing', {})).rejects.toMatchObject({ code: 'not_found' })
  })

  it('needs a key, and keeps one out of a page client', () => {
    expect(() => createFoldstreamServer({ project: 'my-shop' })).toThrow(/backend key/)
    expect(() => createFoldstream({ project: 'my-shop', token: 'fsk_oops' })).toThrow(/backend key/)
  })
})

describe('managing definitions', () => {
  it('creates, lists and deletes aggregates', async () => {
    const fs = server()
    const revenue = await fs.aggregates.create({
      name: 'Revenue by shop',
      event: 'purchase',
      field: 'value',
      type: 'decimal',
      method: 'sum',
      breakout: ['shop_id'],
    })
    expect(revenue).toMatchObject({
      name: 'Revenue by shop',
      method: 'sum',
      breakout: ['shop_id'],
      expression: 'sum(purchase.value) by shop_id',
      backfilling: true,
      combinations: 0,
    })
    expect(revenue.createdAt).toBeInstanceOf(Date)
    const views = await fs.aggregates.create({ name: 'Views', event: 'view' })
    expect(views).toMatchObject({ method: 'count', breakout: [], expression: 'count(view)' })
    expect(mock.bodies.at(-1)).toEqual({ name: 'Views', event: 'view', method: 'count' })

    expect((await fs.aggregates.list()).map((a) => a.id)).toEqual(expect.arrayContaining([revenue.id, views.id]))
    expect(await fs.aggregate(revenue.id, 42).read()).toBe(0)

    await fs.aggregates.delete(views.id)
    await expect(fs.aggregates.delete(views.id)).rejects.toMatchObject({ code: 'not_found', status: 404 })
    await expect(fs.aggregate(views.id).read()).rejects.toMatchObject({ code: 'invalid' })
    await expect(fs.aggregates.create({ name: '', event: 'view' })).rejects.toMatchObject({
      code: 'invalid',
      fields: { name: 'Name the aggregate.' },
    })
  })

  it('creates a funnel from aggregates, and a template to instantiate', async () => {
    const fs = server()
    const views = await fs.aggregates.create({ name: 'Views', event: 'view', breakout: ['shop_id'] })
    const sales = await fs.aggregates.create({ name: 'Sales', event: 'buy', breakout: ['shop_id'] })

    const shop42 = await fs.funnels.create({
      name: 'Shop 42',
      discriminators: ['user_id'],
      steps: [
        { aggregate: [views.id, 42], within: '1h' },
        { anyOf: [[sales.id, 42], 'signups'], within: 90 },
      ],
    })
    expect(mock.bodies.at(-1)).toEqual({
      name: 'Shop 42',
      discriminators: ['user_id'],
      steps: [
        { results: [{ aggregate: views.id, breakout: ['42'] }], window_seconds: 3600 },
        { results: [{ aggregate: sales.id, breakout: ['42'] }, { aggregate: 'signups' }], window_seconds: 90 },
      ],
    })
    expect(shop42).toMatchObject({ name: 'Shop 42', isTemplate: false, completions: [0, 0], parameters: [], instances: [] })
    expect(shop42.steps[0]).toEqual({ results: [{ aggregate: views.id, breakout: ['42'] }], windowSeconds: 3600 })
    expect(await fs.funnel(shop42.id).read()).toEqual([0, 0])

    const template = await fs.funnels.create({
      name: 'Per shop',
      discriminators: ['user_id'],
      parameters: ['shop_id'],
      steps: [
        { aggregate: [views.id, ''], within: '1d' },
        { aggregate: [sales.id, ''], within: '7d' },
      ],
    })
    expect(template.isTemplate).toBe(true)
    const instance = await fs.funnels.instantiate(template.id, { shop_id: 7 })
    const listed = (await fs.funnels.list()).find((f) => f.id === template.id)!
    expect(listed.instances).toMatchObject([{ id: instance.id, arguments: ['7'] }])

    // An aggregate a funnel names stays until the funnel is gone.
    await expect(fs.aggregates.delete(views.id)).rejects.toMatchObject({ code: 'conflict', status: 409 })
    await fs.funnels.delete(shop42.id)
    await fs.funnels.delete(template.id)
    await fs.aggregates.delete(views.id)
    expect((await fs.funnels.list()).map((f) => f.id)).not.toContain(template.id)
    await expect(
      fs.funnels.create({ name: 'x', discriminators: ['u'], steps: [{ aggregate: 'signups', within: 'soon' as never }] }),
    ).rejects.toMatchObject({ code: 'config' })
  })
})

describe('sending events', () => {
  it('sends the event, its properties and an identity', async () => {
    const when = new Date('2026-12-07T10:00:00Z')
    const sent = await server().track('purchase', { value: 49.99, paid: true, tags: ['a', 'b'], when, skipped: null, 'odd name': 'x&y=z' })
    expect(sent).toBe(true)
    const event = mock.events[0]!
    expect(event.get('event')).toBe('purchase')
    expect(event.get('value')).toBe('49.99')
    expect(event.get('paid')).toBe('true')
    expect(event.getAll('tags')).toEqual(['a', 'b'])
    expect(event.get('when')).toBe('2026-12-07T10:00:00.000Z')
    expect(event.has('skipped')).toBe(false)
    expect(event.get('odd name')).toBe('x&y=z')
    expect(event.get('eid')).toMatch(/.{16,}/)
    expect(mock.requests[0]).toMatch(/^GET \/my-shop\/\?/)
  })

  it('retries with the same identity, so a retry is not a second event', async () => {
    mock.fail(503, 1)
    expect(await server().track('purchase', {}, { id: 'order-1' })).toBe(true)
    const tries = mock.requests.filter((r) => r.startsWith('GET /my-shop/'))
    expect(tries).toHaveLength(2)
    expect(tries.every((r) => r.includes('eid=order-1'))).toBe(true)
  })

  it('never rejects: a failure resolves to false and goes to onError', async () => {
    const down = createFoldstream({ ...common(), collectUrl: 'http://127.0.0.1:1' })
    expect(await down.track('purchase')).toBe(false)
    expect(errors[0]).toMatchObject({ code: 'network' })
    expect(await server().track('purchase', { eid: 'mine' })).toBe(false)
    expect(errors[1]).toMatchObject({ code: 'config' })
  })
})

describe('watching', () => {
  it('shares one stream among everything subscribed together, and delivers changes', async () => {
    const fs = server()
    const seen: Record<string, unknown> = {}
    fs.aggregate('signups').subscribe((v) => (seen.signups = v))
    fs.aggregate('sold', 42, 7).subscribe((v) => (seen.sold = v))
    fs.funnel('checkout').subscribe((v) => (seen.checkout = v))
    expect(fs.status).toBe('idle')
    await until(() => seen.signups === 7 && seen.sold === 0 && seen.checkout !== undefined)
    expect(seen.checkout).toEqual([120, 45, 9])
    expect(streamsOpened()).toBe(1)
    expect(fs.status).toBe('live')

    mock.set('signups', 8)
    mock.set('sold', 1, ['42', '7'])
    mock.setFunnel('checkout', [121, 45, 9])
    await until(() => seen.signups === 8 && seen.sold === 1 && (seen.checkout as number[])[0] === 121)
    expect(fs.aggregate('signups').get()).toBe(8)
  })

  it('opens the stream again when more is watched, and closes it when nothing is', async () => {
    const fs = server()
    let signups: number | undefined
    const stop = fs.aggregate('signups').subscribe((v) => (signups = v))
    await until(() => signups === 7)

    let revenue: number | undefined
    const stopRevenue = fs.aggregate('revenue').subscribe((v) => (revenue = v))
    await until(() => revenue === 12.5)
    expect(streamsOpened()).toBe(2)
    await until(() => mock.open() === 1)

    stopRevenue()
    mock.set('signups', 9)
    await until(() => signups === 9)
    expect(streamsOpened()).toBe(2) // dropping a subscription does not reconnect the others

    stop()
    await until(() => mock.open() === 0)
    expect(fs.status).toBe('idle')
  })

  it('comes back after the connection is lost', async () => {
    const fs = server()
    const statuses: string[] = []
    fs.onStatus((s) => statuses.push(s))
    let signups: number | undefined
    fs.aggregate('signups').subscribe((v) => (signups = v))
    await until(() => signups === 7)
    mock.drop()
    mock.set('signups', 10)
    await until(() => signups === 10)
    expect(statuses).toEqual(['connecting', 'live', 'reconnecting', 'live'])
  })

  it('fails only the result the project does not have', async () => {
    const fs = server()
    const good = fs.aggregate('signups')
    const bad = fs.aggregate('nope')
    const arity = fs.aggregate('sold', 1)
    let signups: number | undefined
    good.subscribe((v) => (signups = v))
    bad.subscribe(() => {})
    arity.subscribe(() => {})
    await until(() => signups === 7 && bad.error !== undefined && arity.error !== undefined)
    expect(bad.error).toMatchObject({ code: 'invalid' })
    expect(bad.error!.message).toContain('no aggregate "nope"')
    expect(good.error).toBeUndefined()
    expect(errors).toHaveLength(2)
    mock.set('signups', 8)
    await until(() => signups === 8)
  })

  it('watches a set together and loops over it', async () => {
    const fs = server()
    const calls: Array<[number | undefined, readonly number[] | undefined]> = []
    const stop = fs.watch({ aggregates: ['signups'], funnels: ['checkout'] }, (r) =>
      calls.push([r.value('signups'), r.funnel('checkout')]),
    )
    await until(() => calls.length === 1)
    expect(calls[0]).toEqual([7, [120, 45, 9]]) // not called with half of the first values
    stop()

    const seen: number[] = []
    for await (const results of fs.stream({ aggregates: ['signups'] })) {
      seen.push(results.value('signups')!)
      if (seen.length === 1) mock.set('signups', 11)
      if (seen.length === 2) break
    }
    expect(seen).toEqual([7, 11])
    await until(() => mock.open() === 0)
  })

  it('shows seeded values until the stream answers', async () => {
    const backend = server()
    const initial = (await backend.read({ aggregates: ['signups'], funnels: ['checkout'] })).toJSON()
    const fs = createFoldstream({ ...common(), token: () => 'unused', initial: JSON.parse(JSON.stringify(initial)) })
    clients.push(fs)
    expect(fs.aggregate('signups').get()).toBe(7)
    expect(fs.funnel('checkout').get()).toEqual([120, 45, 9])
  })
})

describe('a page with browser tokens', () => {
  it('asks for a token covering what it watches, and reuses it', async () => {
    const scopes: TokenScope[] = []
    const fs = page(server(), { scopes })
    let signups: number | undefined
    let sold: number | undefined
    fs.aggregate('signups').subscribe((v) => (signups = v))
    fs.aggregate('sold', 42, 7).subscribe((v) => (sold = v))
    await until(() => signups === 7 && sold === 0)
    expect(scopes).toEqual([{ aggregates: ['signups', { id: 'sold', breakout: ['42', '7'] }], funnels: [] }])
    expect(await fs.aggregate('signups').read()).toBe(7)
    expect(scopes).toHaveLength(1)
    expect(await fs.funnel('checkout').read()).toEqual([120, 45, 9])
    expect(scopes).toHaveLength(2)
  })

  it('gets a fresh token when the stream says the old one expired', async () => {
    const scopes: TokenScope[] = []
    const fs = page(server(), { scopes, expiresIn: 2 })
    let signups: number | undefined
    fs.aggregate('signups').subscribe((v) => (signups = v))
    await until(() => signups === 7)
    await until(() => scopes.length >= 2, 6000)
    mock.set('signups', 12)
    await until(() => signups === 12)
    expect(errors).toEqual([])
  })

  it('works end to end through tokenUrl and tokenHandler, and isolates what is not allowed', async () => {
    const backend = server()
    const handler = backend.tokenHandler({
      authorize: (scope) => !scope.aggregates.some((a) => typeof a === 'object' && a.breakout[0] !== '42'),
    })
    const fs = createFoldstream({
      ...common(),
      tokenUrl: 'https://app.example/api/foldstream-token',
      fetch: (input, init) =>
        input.startsWith('https://app.example/') ? handler(new Request(input, init)) : fetch(input, init),
    })
    clients.push(fs)
    const mine = fs.aggregate('sold', 42, 7)
    const theirs = fs.aggregate('sold', 43, 7)
    let value: number | undefined
    mine.subscribe((v) => (value = v))
    theirs.subscribe(() => {})
    await until(() => value === 0 && theirs.error !== undefined)
    expect(theirs.error).toMatchObject({ code: 'forbidden', status: 403 })
    expect(mine.error).toBeUndefined()
    mock.set('sold', 5, ['42', '7'])
    await until(() => value === 5)
  })

  it('says so when there is no token to read with', async () => {
    const fs = createFoldstream(common())
    clients.push(fs)
    await expect(fs.aggregate('signups').read()).rejects.toMatchObject({ code: 'config' })
    const live = fs.aggregate('signups')
    live.subscribe(() => {})
    await until(() => live.error !== undefined)
    expect(live.error).toMatchObject({ code: 'config' })
  })
})

it('streams new combinations with a distinct token scope and replays rows to late listeners', async () => {
  const scopes: TokenScope[] = []
  const urls: string[] = []
  const fs = createFoldstream({
    project: 'my-shop',
    token: (scope) => { scopes.push(scope); return 'test' },
    fetch: async (url) => {
      urls.push(String(url))
      return new Response('event: breakout\ndata: {"id":"sold","breakout":["42","7"],"value":0}\n\n' +
        'event: breakout\ndata: {"id":"sold","breakout":["43","a:b"],"value":4}\n\n' +
        'event: breakout\ndata: {"id":"sold","breakout":["42","7"],"value":2}\n\n')
    },
  })
  clients.push(fs)
  const seen: number[] = []
  const stop = fs.subscribeBreakouts('sold', (row) => seen.push(row.value))
  await until(() => seen.length === 3)
  expect(scopes).toEqual([{ aggregates: [], funnels: [], breakouts: ['sold'] }])
  expect(urls[0]).toContain('/results/stream?breakouts=sold')
  expect(seen).toEqual([0, 4, 2])
  const late: number[] = []
  const stopLate = fs.subscribeBreakouts('sold', (row) => late.push(row.value))
  expect(late).toEqual([2, 4])
  stopLate()
  stop()
})

it('requires explicit opt-in before a token handler grants every combination', async () => {
  const fs = createFoldstreamServer({ project: 'my-shop', key: 'fsk_test' })
  clients.push(fs)
  const handler = fs.tokenHandler({ authorize: () => true })
  const res = await handler(new Request('https://example.test/tokens', { method: 'POST', body: '{"breakouts":["sold"]}' }))
  expect(res.status).toBe(403)
})

it('passes an explicitly approved aggregate-wide grant to mintToken', async () => {
  const bodies: unknown[] = []
  const fs = createFoldstreamServer({
    project: 'my-shop', key: 'fsk_test',
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json({ token: 'test', expires_at: '2030-01-01T00:00:00Z' })
    },
  })
  clients.push(fs)
  const handler = fs.tokenHandler({
    allowBreakouts: true,
    authorize: (scope) => scope.breakouts?.length === 1 && scope.breakouts[0] === 'sold'
      && !scope.aggregates.length && !scope.funnels.length,
  })
  const res = await handler(new Request('https://example.test/tokens', { method: 'POST', body: '{"breakouts":["sold"]}' }))
  expect(res.status).toBe(200)
  expect(bodies).toEqual([{ aggregates: [], funnels: [], breakouts: ['sold'] }])
})

it('pages through recorded breakouts with a backend key', async () => {
  const cursor = '9007199254740993'
  const last = { rows: [{ breakout: ['42', 'a:b,c'], value: 12.5 }], cursor: '0' }
  const fs = createFoldstreamServer({ project: 'my-shop', key: 'fsk_test', fetch: async (url, init) => {
    const target = new URL(String(url))
    expect(target.pathname).toBe('/v1/projects/my-shop/aggregates/sold/breakouts')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fsk_test')
    if (!target.search) return Response.json({ rows: [], cursor })
    expect(target.searchParams.get('cursor')).toBe(cursor)
    return Response.json(last)
  } })
  clients.push(fs)
  const first = await fs.aggregates.breakouts('sold')
  expect(await fs.aggregates.breakouts('sold', first.cursor)).toEqual(last)
})

it('reads an authorized series with a pinned breakout', async () => {
  const fs = createFoldstream({ project: 'my-shop', token: 'test', fetch: async (url) => {
    const target = new URL(String(url))
    expect(target.pathname).toBe('/v1/projects/my-shop/results/series')
    expect(target.searchParams.get('ids')).toBe('sold:x%3Ay')
    expect(target.searchParams.get('from')).toBe('1000')
    expect(target.searchParams.get('to')).toBe('6000')
    expect(target.searchParams.get('interval')).toBe('5s')
    return Response.json({ interval: '5s', points: [{ start: 0, value: 7 }] })
  } })
  clients.push(fs)
  expect((await fs.series(['sold', 'x:y'], { from: 1000, to: 6000, interval: '5s' })).points).toEqual([{ start: 0, value: 7 }])
})
