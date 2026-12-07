// A stand-in for the developer API and the collector, written from the API's source (internal/api/developer.go,
// results.go, funnels.go) and openapi/foldstream.v1.yaml. It answers the way the real one does, as far as the SDK
// can tell; it proves nothing about the real one.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** Go's url.QueryEscape, which is how the API renders a breakout value. */
export function goEscape(value: string): string {
  return encodeURIComponent(value)
    .replace(/%20/g, '+')
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function goSpec(id: string, breakout: string[]): string {
  return [id, ...breakout.map(goEscape)].join(':')
}

interface Wanted {
  id: string
  breakout: string[]
}

interface Stream {
  res: ServerResponse
  aggregates: Wanted[]
  funnels: string[]
  timer?: ReturnType<typeof setTimeout>
}

export interface Mock {
  apiUrl: string
  collectUrl: string
  key: string
  /** Aggregate ID to how many breakout fields it has. */
  aggregates: Map<string, number>
  /** Funnel ID to its number of steps; a template is listed in `templates` instead. */
  funnels: Map<string, number>
  /** Template ID to its parameters. */
  templates: Map<string, string[]>
  /** Every request received, as `METHOD path?query`. */
  requests: string[]
  /** Collected events, as their query strings. */
  events: URLSearchParams[]
  /** Bodies of mint requests. */
  mints: unknown[]
  /** Bodies of every POST to the API. */
  bodies: unknown[]
  /** Streams open right now. */
  open(): number
  set(id: string, value: number, breakout?: string[]): void
  setFunnel(id: string, completions: number[]): void
  /** Cuts every open stream, as a lost connection does. */
  drop(): void
  /** Answers the next `count` requests to the API or the collector with this status. */
  fail(status: number, count?: number): void
  close(): Promise<void>
}

export async function startMock(project = 'my-shop'): Promise<Mock> {
  const values = new Map<string, number>()
  const completions = new Map<string, number[]>()
  const streams = new Set<Stream>()
  // Definitions made through the management routes, as the API answers with them.
  const made = { aggregates: new Map<string, Record<string, unknown>>(), funnels: new Map<string, Record<string, unknown>>() }
  let serial = 0
  let failing = { status: 0, count: 0 }

  const mock: Mock = {
    apiUrl: '',
    collectUrl: '',
    key: 'fsk_test-key',
    aggregates: new Map(),
    funnels: new Map(),
    templates: new Map(),
    requests: [],
    events: [],
    mints: [],
    bodies: [],
    open: () => streams.size,
    set(id, value, breakout = []) {
      const spec = goSpec(id, breakout)
      values.set(spec, value)
      for (const s of streams) {
        const hit = s.aggregates.find((w) => goSpec(w.id, w.breakout) === spec)
        if (hit) s.res.write(aggregateEvent(hit, value))
      }
    },
    setFunnel(id, counts) {
      completions.set(id, counts)
      for (const s of streams) if (s.funnels.includes(id)) s.res.write(funnelEvent(id, counts))
    },
    drop() {
      for (const s of streams) s.res.destroy()
    },
    fail(status, count = 1) {
      failing = { status, count }
    },
    close: async () => {
      for (const s of streams) s.res.destroy()
      await Promise.all([api, collector].map((s) => new Promise((done) => (s.closeAllConnections(), s.close(done)))))
    },
  }

  const aggregateEvent = (w: Wanted, value: number) =>
    `event: aggregate\ndata: ${JSON.stringify(w.breakout.length > 0 ? { id: w.id, breakout: w.breakout, value } : { id: w.id, value })}\n\n`
  const funnelEvent = (id: string, counts: number[]) =>
    `event: funnel\ndata: ${JSON.stringify({ id, completions: counts })}\n\n`

  const send = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
    res.end(body === undefined ? undefined : JSON.stringify(body))
  }
  const fieldErrors = (res: ServerResponse, fields: Record<string, string>) =>
    send(res, 422, { error: 'invalid input', fields })
  const body = async (req: IncomingMessage): Promise<unknown> => {
    let text = ''
    for await (const chunk of req) text += chunk
    return JSON.parse(text)
  }

  // What a credential allows: everything for the key, the listed specs and funnels for a token.
  type Cred = { key: true } | { key: false; a: string[]; f: string[]; exp: number }
  const credential = (req: IncomingMessage, res: ServerResponse, slug: string): Cred | undefined => {
    const given = req.headers.authorization?.replace(/^Bearer /, '')
    const denied = () => void send(res, 401, { error: 'a valid backend key or browser token is required' })
    if (!given) return denied()
    if (given.startsWith('fsk_')) {
      if (given !== mock.key) return denied()
      if (slug !== project) return void send(res, 403, { error: 'this key belongs to another project' })
      return { key: true }
    }
    try {
      const claims = JSON.parse(Buffer.from(given.replace(/^tok\./, ''), 'base64url').toString()) as {
        p: string
        a?: string[]
        f?: string[]
        exp: number
      }
      if (claims.exp <= Date.now()) return denied()
      if (claims.p !== slug) return void send(res, 403, { error: 'this token belongs to another project' })
      return { key: false, a: claims.a ?? [], f: claims.f ?? [], exp: claims.exp }
    } catch {
      return denied()
    }
  }

  // Resolves aggregates and funnels as the API's `resolve` does; a message when something cannot be read.
  const resolve = (wanted: Wanted[], fns: string[]): { ids?: string; funnels?: string } => {
    const problems: { ids?: string; funnels?: string } = {}
    for (const w of wanted) {
      const arity = mock.aggregates.get(w.id)
      if (arity === undefined) problems.ids = `This project has no aggregate "${w.id}".`
      else if (arity !== w.breakout.length) {
        problems.ids = arity === 0 ? `Aggregate "${w.id}" has no breakout: name it by its ID alone.` : `Aggregate "${w.id}" is broken out: give a value for each.`
      }
      if (problems.ids) break
    }
    for (const id of fns) {
      if (mock.templates.has(id)) problems.funnels = `Funnel "${id}" is a template and counts nothing itself: name its instances.`
      else if (!mock.funnels.has(id)) problems.funnels = `This project has no funnel "${id}".`
      if (problems.funnels) break
    }
    return problems
  }

  const split = (list: string | null) => [...new Set((list ?? '').split(',').map((s) => s.trim()).filter(Boolean))]

  const read = (req: IncomingMessage, res: ServerResponse, slug: string, query: URLSearchParams) => {
    const cred = credential(req, res, slug)
    if (!cred) return
    const wanted = split(query.get('ids')).map((entry) => {
      const [id = '', ...parts] = entry.split(':')
      return { id, breakout: parts.map((p) => decodeURIComponent(p.replace(/\+/g, ' '))) }
    })
    const fns = split(query.get('funnels'))
    if (wanted.length + fns.length === 0) return void fieldErrors(res, { ids: 'List aggregates in ids, funnels in funnels, or both, separated by commas.' })
    if (wanted.length + fns.length > 100) return void fieldErrors(res, { ids: 'At most 100 aggregates and funnels together.' })
    const problems = resolve(wanted, fns)
    if (problems.ids || problems.funnels) return void fieldErrors(res, problems as Record<string, string>)
    if (!cred.key) {
      for (const id of fns) if (!cred.f.includes(id)) return void send(res, 403, { error: `this token does not cover funnel "${id}"` })
      for (const w of wanted) {
        const spec = goSpec(w.id, w.breakout)
        if (!cred.a.includes(spec)) return void send(res, 403, { error: `this token does not cover aggregate "${spec}"` })
      }
    }
    return { cred, wanted, fns }
  }

  const api = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock')
    mock.requests.push(`${req.method} ${url.pathname}${url.search}`)
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET',
        'Access-Control-Allow-Headers': 'Authorization',
      })
      return void res.end()
    }
    if (failing.count > 0) {
      failing.count--
      return void send(res, failing.status, { error: 'internal error' })
    }
    const match = url.pathname.match(/^\/v1\/projects\/([^/]+)\/(results|results\/stream|tokens|funnels\/([^/]+)\/instances|(aggregates|funnels)(?:\/([^/]+))?)$/)
    if (!match) return void send(res, 404, { error: 'not found' })
    const slug = decodeURIComponent(match[1]!)
    const route = match[2]!
    const cors = { 'Access-Control-Allow-Origin': '*' }

    if (route === 'results' && req.method === 'GET') {
      const ok = read(req, res, slug, url.searchParams)
      if (!ok) return
      const out = { aggregates: {} as Record<string, number>, funnels: {} as Record<string, number[]> }
      for (const w of ok.wanted) out.aggregates[goSpec(w.id, w.breakout)] = values.get(goSpec(w.id, w.breakout)) ?? 0
      for (const id of ok.fns) out.funnels[id] = completions.get(id) ?? new Array(mock.funnels.get(id)).fill(0)
      return void send(res, 200, out, cors)
    }

    if (route === 'results/stream' && req.method === 'GET') {
      const ok = read(req, res, slug, url.searchParams)
      if (!ok) return
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', ...cors })
      res.write('retry: 50\n\n')
      for (const w of ok.wanted) res.write(aggregateEvent(w, values.get(goSpec(w.id, w.breakout)) ?? 0))
      for (const id of ok.fns) res.write(funnelEvent(id, completions.get(id) ?? new Array(mock.funnels.get(id)).fill(0)))
      res.write(': keepalive\n\n')
      const stream: Stream = { res, aggregates: ok.wanted, funnels: ok.fns }
      if (!ok.cred.key) {
        stream.timer = setTimeout(() => {
          res.write('event: expired\ndata: {}\n\n')
          res.end()
        }, ok.cred.exp - Date.now())
      }
      streams.add(stream)
      res.on('close', () => {
        clearTimeout(stream.timer)
        streams.delete(stream)
      })
      return
    }

    const kind = match[4] as 'aggregates' | 'funnels' | undefined
    const named = match[5] === undefined ? undefined : decodeURIComponent(match[5])
    const cred = credential(req, res, slug)
    if (!cred) return
    if (kind && !cred.key) return void send(res, 403, { error: 'only a backend key can manage definitions' })
    if (kind && req.method === 'GET' && named === undefined) {
      const list = [...made[kind].values()]
      if (kind === 'funnels') {
        for (const f of list) {
          if (!mock.templates.has(f.id as string)) continue
          f.instances = [...mock.funnels.keys()]
            .filter((id) => id.startsWith(`${f.id}.`))
            .map((id) => ({ id, template: f.id, arguments: [Buffer.from(id.split('.')[1]!, 'base64url').toString()], created_at: '2026-12-07T12:00:00Z', completions: [0, 0] }))
        }
      }
      return void send(res, 200, list)
    }
    if (kind && req.method === 'DELETE' && named !== undefined) {
      if (!made[kind].has(named)) return void send(res, 404, { error: `${kind.slice(0, -1)} not found` })
      if (kind === 'aggregates') {
        const users = [...made.funnels.values()].filter((f) =>
          (f.steps as Array<{ results: Array<{ aggregate: string }> }>).some((s) => s.results.some((r) => r.aggregate === named)),
        )
        if (users.length > 0) {
          return void send(res, 409, { error: `This aggregate decides which events count for the funnel "${users[0]!.name}". Delete it first.` })
        }
        mock.aggregates.delete(named)
      } else {
        for (const id of [...mock.funnels.keys()]) if (id === named || id.startsWith(`${named}.`)) mock.funnels.delete(id)
        mock.templates.delete(named)
      }
      made[kind].delete(named)
      return void res.writeHead(204).end()
    }
    if (req.method !== 'POST' || named !== undefined) return void send(res, 404, { error: 'not found' })
    let input: Record<string, unknown>
    try {
      input = (await body(req)) as Record<string, unknown>
    } catch {
      return void send(res, 400, { error: 'invalid request body' })
    }

    mock.bodies.push(input)
    if (kind === 'aggregates') {
      const fields: Record<string, string> = {}
      if (!input.name) fields.name = 'Name the aggregate.'
      if (!input.event) fields.event = 'Required.'
      if (!input.field && input.method !== 'count') fields.method = 'Event aggregates count occurrences.'
      if (Object.keys(fields).length > 0) return void fieldErrors(res, fields)
      const id = `agg${++serial}`
      const breakout = (input.breakout as string[] | undefined) ?? []
      const by = breakout.length > 0 ? ` by ${breakout.join(', ')}` : ''
      const definition = {
        id,
        ...input,
        expression: `${input.method}(${input.event}${input.field ? `.${input.field}` : ''})${by}`,
        backfilling: Boolean(input.field),
        ...(breakout.length > 0 ? { combinations: 0 } : {}),
        created_at: '2026-12-07T12:00:00Z',
        created_by: 0,
      }
      made.aggregates.set(id, definition)
      mock.aggregates.set(id, breakout.length)
      return void send(res, 201, definition)
    }
    if (kind === 'funnels') {
      const steps = (input.steps as unknown[] | undefined) ?? []
      if (steps.length < 2) return void fieldErrors(res, { steps: 'A funnel has at least 2 steps.' })
      const id = `fun${++serial}`
      const definition = { id, ...input, completions: steps.map(() => 0), created_at: '2026-12-07T12:00:00Z', created_by: 0 }
      made.funnels.set(id, definition)
      if ((input.parameters as string[] | undefined)?.length) mock.templates.set(id, input.parameters as string[])
      else mock.funnels.set(id, steps.length)
      return void send(res, 201, definition)
    }

    if (route === 'tokens') {
      if (!cred.key) return void send(res, 403, { error: 'only a backend key can mint tokens' })
      mock.mints.push(input)
      if (Object.keys(input).some((k) => !['aggregates', 'funnels', 'expires_in'].includes(k))) {
        return void send(res, 400, { error: 'invalid request body' })
      }
      const wanted = ((input.aggregates as Array<string | Wanted> | undefined) ?? []).map((a) =>
        typeof a === 'string' ? { id: a, breakout: [] } : { id: a.id, breakout: a.breakout ?? [] },
      )
      const fns = (input.funnels as string[] | undefined) ?? []
      const life = (input.expires_in as number | undefined) ?? 900
      if (life < 1 || life > 3600) return void fieldErrors(res, { expires_in: 'Between 1 and 3600 seconds.' })
      if (wanted.length + fns.length === 0) return void fieldErrors(res, { aggregates: 'List the aggregates the token may read in aggregates, the funnels in funnels, or both.' })
      const problems = resolve(wanted, fns)
      if (problems.ids || problems.funnels) {
        return void fieldErrors(res, { ...(problems.ids ? { aggregates: problems.ids } : {}), ...(problems.funnels ? { funnels: problems.funnels } : {}) })
      }
      const exp = Date.now() + life * 1000
      const claims = { p: slug, a: wanted.map((w) => goSpec(w.id, w.breakout)), f: fns, exp }
      return void send(res, 201, {
        token: `tok.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`,
        expires_at: new Date(exp).toISOString(),
      })
    }

    // funnels/{id}/instances
    if (!cred.key) return void send(res, 403, { error: 'only a backend key can instantiate a funnel template' })
    const template = decodeURIComponent(match[3]!)
    const parameters = mock.templates.get(template)
    if (!parameters) return void send(res, 404, { error: 'funnel template not found' })
    const given = (input.values as Record<string, string> | undefined) ?? {}
    for (const p of parameters) if (typeof given[p] !== 'string') return void fieldErrors(res, { values: `Give a value for ${p}.` })
    const args = parameters.map((p) => given[p]!)
    const id = `${template}.${Buffer.from(args.join('\u0000')).toString('base64url')}`
    const created = !mock.funnels.has(id)
    mock.funnels.set(id, 2)
    send(res, created ? 201 : 200, { id, template, arguments: args, created_at: '2026-12-07T12:00:00Z' })
  })

  const collector = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock')
    mock.requests.push(`${req.method} ${url.pathname}${url.search}`)
    if (failing.count > 0) {
      failing.count--
      return void res.writeHead(failing.status).end()
    }
    if (!/^\/[^/]+\/$/.test(url.pathname)) return void res.writeHead(404).end()
    if (req.method !== 'GET') return void res.writeHead(405).end()
    mock.events.push(url.searchParams)
    res.writeHead(204, { 'Cache-Control': 'no-store' }).end()
  })

  await Promise.all([api, collector].map((s) => new Promise<void>((done) => s.listen(0, '127.0.0.1', done))))
  const port = (s: Server) => (s.address() as AddressInfo).port
  mock.apiUrl = `http://127.0.0.1:${port(api)}`
  mock.collectUrl = `http://127.0.0.1:${port(collector)}`
  return mock
}

/** Waits until `check` holds, or fails the test after `ms`. */
export async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`still not true after ${ms} ms: ${check}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
