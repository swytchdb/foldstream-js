import { Foldstream, type CommonOptions } from './core/client'
import { FoldstreamError } from './core/errors'
import { call } from './core/http'
import { breakoutItem, scopeItems, toItem, toItems, toScope, type AggregateRef, type BreakoutValue, type Query, type TokenScope } from './core/refs'
import type { components } from './generated/api'

type Schemas = components['schemas']

export interface FoldstreamServerOptions extends Omit<CommonOptions, 'project'> {
  /** The project's slug. Defaults to the `FOLDSTREAM_PROJECT` environment variable. */
  project?: string
  /**
   * A backend key (`fsk_…`) of that project, from its Settings page in the console. Defaults to the
   * `FOLDSTREAM_KEY` environment variable.
   */
  key?: string
  /** A backend key reads everything in its project. Set this only if the "browser" is a place you trust. */
  dangerouslyAllowBrowser?: boolean
}

/** A browser token as the API answers: hand it to the page as it is. */
export type BrowserToken = Schemas['Token']

/** An instance of a funnel template: a funnel of its own, read and watched by its `id`. */
export interface FunnelInstance {
  /** `<template>.<digest of the values>`. */
  id: string
  template: string
  /** The values of the template's parameters, in the parameters' order. */
  arguments: string[]
  createdAt: Date
}

export type Billing = Schemas['Billing']
export type PlanDecision = import('./generated/api').operations['choosePlan']['responses'][200]['content']['application/json']
export type BreakoutPage = Schemas['BreakoutPage']
export type AggregateMethod = Schemas['AggregateMethod']
export type FieldType = Schemas['FieldType']

/** What to count. Without `field` it counts the event; with one, say what `type` the field holds. */
export type SeriesConfig = Schemas['Series']

export interface NewAggregate {
  series?: SeriesConfig
  /** For people. */
  name: string
  /** The event counted. Names match exactly. */
  event: string
  /** The event's property to count, add up or count the distinct values of. */
  field?: string
  /** What the field holds. It is never guessed; `sum` needs `'integer'` or `'decimal'`. */
  type?: FieldType
  /** `'count'` when left out. */
  method?: AggregateMethod
  /**
   * Up to five fields, such as `['shop_id', 'product_id']`. The aggregate then has one value per combination of
   * their values, read as `fs.aggregate(id, shopId, productId)`.
   */
  breakout?: string[]
}

export interface Aggregate {
  series?: SeriesConfig
  id: string
  name: string
  event: string
  field?: string
  type?: FieldType
  method: AggregateMethod
  breakout: string[]
  /** The definition in one line, such as `sum(purchase.value) by shop_id`. */
  expression: string
  /** The events from before it was created have not been added to its value yet. */
  backfilling: boolean
  /** How many combinations of breakout values hold a value; only with a breakout. */
  combinations?: number
  createdAt: Date
}

/** A length of time: a number of seconds, or `'90s'`, `'30m'`, `'12h'`, `'7d'`. */
export type Duration = number | `${number}${'s' | 'm' | 'h' | 'd'}`

export interface NewFunnelStep {
  /**
   * What completes the step: an event that counts toward this aggregate. Name a combination of an aggregate with
   * a breakout as `['sold', 42]`; in a template, leave a parameter's value empty: `['sold', '']`.
   */
  aggregate?: AggregateRef
  /** In place of `aggregate`: the step is completed by an event that counts toward any one of these. */
  anyOf?: AggregateRef[]
  /**
   * How long completing this step stands: the time there is to complete the next one, and before the same person
   * can complete this one again. At most 28 days.
   */
  within: Duration
}

export interface NewFunnel {
  /** For people. */
  name: string
  /** The event fields that say who is moving through the funnel, such as `['user_id']`. */
  discriminators: string[]
  /** Two or more steps, in order. */
  steps: NewFunnelStep[]
  /**
   * Breakout fields whose values the steps leave open, such as `['shop_id']`. That makes a template: it counts
   * nothing itself, and `fs.funnels.instantiate()` makes a funnel of it for one shop.
   */
  parameters?: string[]
}

export interface Funnel {
  id: string
  name: string
  discriminators: string[]
  /** Empty unless this is a template. */
  parameters: string[]
  isTemplate: boolean
  steps: Array<{ results: Array<{ aggregate: string; breakout: string[] }>; windowSeconds: number }>
  /** How many times each step has been completed. */
  completions: number[]
  /** A template's instances, oldest first, each with its completions. */
  instances: Array<FunnelInstance & { completions: number[] }>
  createdAt: Date
}

const units = { s: 1, m: 60, h: 3600, d: 86400 } as const

function seconds(duration: Duration): number {
  if (typeof duration === 'number') return duration
  const match = /^(\d+(?:\.\d+)?)([smhd])$/.exec(duration)
  if (!match) throw new FoldstreamError('config', `${JSON.stringify(duration)} is not a duration: use seconds, or '30m', '12h', '7d'.`)
  return Math.round(Number(match[1]) * units[match[2] as keyof typeof units])
}

function toAggregate(a: Schemas['Aggregate']): Aggregate {
  return {
    id: a.id,
    ...(a.series ? { series: a.series } : {}),
    name: a.name,
    event: a.event,
    ...(a.field ? { field: a.field } : {}),
    ...(a.type ? { type: a.type } : {}),
    method: a.method,
    breakout: a.breakout ?? [],
    expression: a.expression,
    backfilling: a.backfilling,
    ...(a.combinations !== undefined ? { combinations: a.combinations } : {}),
    createdAt: new Date(a.created_at),
  }
}

function toInstance(i: Schemas['FunnelInstance']): FunnelInstance {
  return { id: i.id, template: i.template, arguments: i.arguments, createdAt: new Date(i.created_at) }
}

function toFunnel(f: Schemas['Funnel']): Funnel {
  const parameters = f.parameters ?? []
  return {
    id: f.id,
    name: f.name,
    discriminators: f.discriminators,
    parameters,
    isTemplate: parameters.length > 0,
    steps: f.steps.map((s) => ({
      results: s.results.map((r) => ({ aggregate: r.aggregate, breakout: r.breakout ?? [] })),
      windowSeconds: s.window_seconds,
    })),
    completions: f.completions,
    instances: (f.instances ?? []).map((i) => ({ ...toInstance(i), completions: i.completions ?? [] })),
    createdAt: new Date(f.created_at),
  }
}

export interface MintOptions extends Query {
  /** Stream every current and future combination of these aggregate IDs. */
  breakouts?: readonly string[]
  /** How long the token lasts, in seconds: 900 (15 minutes) when left out, 3600 at most. */
  expiresIn?: number
}

export interface TokenHandlerOptions {
  /** Enable only when authorize checks every requested aggregate-wide grant. */
  allowBreakouts?: boolean
  /**
   * Decides what this request's user may read. `scope` is what their page asked for. Answer `true` to mint
   * exactly that, `false` to refuse, or a query of your own to mint that instead.
   *
   * This is the only thing between a visitor and your project's numbers: check the session, and check that the
   * breakout values asked for (a shop ID, an account ID) are this user's.
   */
  authorize: (scope: TokenScope, request: Request) => boolean | MintOptions | Promise<boolean | MintOptions>
  /** How long each token lasts, in seconds. */
  expiresIn?: number
}

function env(name: string): string | undefined {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name]
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

/** A Foldstream client for your server, holding a backend key. */
export class FoldstreamServer extends Foldstream {
  private readonly key: string

  /** @internal Use `createFoldstreamServer`. */
  constructor(options: FoldstreamServerOptions = {}) {
    const key = options.key ?? env('FOLDSTREAM_KEY')
    if (!key) {
      throw new FoldstreamError('config', 'Foldstream needs a backend key: pass `key` or set FOLDSTREAM_KEY.')
    }
    if (typeof document !== 'undefined' && !options.dangerouslyAllowBrowser) {
      throw new FoldstreamError(
        'config',
        'A backend key must not reach a browser. Use createFoldstream() from "foldstream" there, with a token minted by your server.',
      )
    }
    super({ ...options, project: options.project ?? env('FOLDSTREAM_PROJECT') ?? '' }, { get: async () => key })
    this.key = key
  }

  /**
   * Mints a browser token that reads exactly these aggregates and funnels until it expires.
   *
   * ```ts
   * const token = await fs.mintToken({ aggregates: [['sold', shop.id, product.id]], funnels: ['checkout'] })
   * return Response.json(token) // { token, expires_at }
   * ```
   */
  async mintToken(options: MintOptions): Promise<BrowserToken> {
    const body: Schemas['MintTokenRequest'] = toScope([...toItems(options), ...(options.breakouts ?? []).map(breakoutItem)])
    if (options.expiresIn !== undefined) body.expires_in = options.expiresIn
    const res = await call(this.fetcher, this.path('/tokens'), { method: 'POST', body, token: this.key })
    return (await res.json()) as BrowserToken
  }

  /** Requires this installation's management key. Keep it on your server. */
  async billing(): Promise<Billing> {
    return (await this.manage<Billing>('GET', '/billing')).data
  }

  async choosePlan(plan: string, options: { successUrl?: string; cancelUrl?: string; currency?: 'usd' | 'eur' } = {}): Promise<PlanDecision> {
    return (await this.manage<PlanDecision>('POST', '/billing/plan', {
      plan, success_url: options.successUrl, cancel_url: options.cancelUrl, currency: options.currency,
    })).data
  }

  async billingPortal(returnUrl?: string): Promise<string> {
    return (await this.manage<{ url: string }>('POST', '/billing/portal', { return_url: returnUrl })).data.url
  }

  private async manage<T>(method: 'GET' | 'POST' | 'DELETE', rest: string, body?: unknown): Promise<{ status: number; data: T }> {
    const res = await call(this.fetcher, this.path(rest), {
      method,
      token: this.key,
      ...(body === undefined ? {} : { body }),
    })
    return { status: res.status, data: (res.status === 204 ? undefined : await res.json()) as T }
  }

  /**
   * The project's aggregate definitions. What you create counts toward your plan, as in the console.
   *
   * ```ts
   * const revenue = await fs.aggregates.create({
   *   name: 'Revenue by shop', event: 'purchase', field: 'value', type: 'decimal', method: 'sum', breakout: ['shop_id'],
   * })
   * await fs.aggregate(revenue.id, 42).read()
   * ```
   */
  readonly aggregates = {
    /** Every aggregate of the project, oldest first. */
    list: async (): Promise<Aggregate[]> =>
      (await this.manage<Schemas['Aggregate'][]>('GET', '/aggregates')).data.map(toAggregate),

    /** Pass back each cursor until it is '0', even if the page is empty. */
    breakouts: async (id: string, cursor = ''): Promise<BreakoutPage> => {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
      return (await this.manage<BreakoutPage>('GET', `/aggregates/${encodeURIComponent(id)}/breakouts${query}`)).data
    },

    /**
     * Creates an aggregate. It counts from now on; for a field aggregate the events from before are added a
     * while later. An aggregate cannot be changed afterwards, only deleted.
     */
    create: async (aggregate: NewAggregate): Promise<Aggregate> => {
      const body: Schemas['CreateAggregateRequest'] = {
        name: aggregate.name,
        ...(aggregate.series ? { series: aggregate.series } : {}),
        event: aggregate.event,
        method: aggregate.method ?? 'count',
        ...(aggregate.field ? { field: aggregate.field } : {}),
        ...(aggregate.type ? { type: aggregate.type } : {}),
        ...(aggregate.breakout?.length ? { breakout: aggregate.breakout } : {}),
      }
      return toAggregate((await this.manage<Schemas['Aggregate']>('POST', '/aggregates', body)).data)
    },

    /**
     * Deletes an aggregate and discards its value. Refused (`error.code === 'conflict'`) while a funnel names it:
     * delete the funnel first.
     */
    delete: async (id: string): Promise<void> => {
      await this.manage('DELETE', `/aggregates/${encodeURIComponent(id)}`)
    },
  }

  /**
   * The project's funnels and funnel templates.
   *
   * ```ts
   * const checkout = await fs.funnels.create({
   *   name: 'Checkout',
   *   discriminators: ['user_id'],
   *   steps: [
   *     { aggregate: views.id, within: '1h' },
   *     { aggregate: purchases.id, within: '7d' },
   *   ],
   * })
   * await fs.funnel(checkout.id).read() // [0, 0]
   * ```
   */
  readonly funnels = {
    /** Every funnel and template of the project, oldest first, with completions; templates with their instances. */
    list: async (): Promise<Funnel[]> => (await this.manage<Schemas['Funnel'][]>('GET', '/funnels')).data.map(toFunnel),

    /** Creates a funnel, or with `parameters` a template. A funnel cannot be changed afterwards, only deleted. */
    create: async (funnel: NewFunnel): Promise<Funnel> => {
      const body: Schemas['CreateFunnelRequest'] = {
        name: funnel.name,
        discriminators: funnel.discriminators,
        ...(funnel.parameters?.length ? { parameters: funnel.parameters } : {}),
        steps: (funnel.steps ?? []).map((step) => ({
          results: [...(step.aggregate === undefined ? [] : [step.aggregate]), ...(step.anyOf ?? [])].map((ref) => {
            const item = toItem(ref)
            return item.breakout.length > 0 ? { aggregate: item.id, breakout: [...item.breakout] } : { aggregate: item.id }
          }),
          window_seconds: seconds(step.within),
        })),
      }
      return toFunnel((await this.manage<Schemas['Funnel']>('POST', '/funnels', body)).data)
    },

    /**
     * Deletes a funnel and discards its completions. With an instance's ID, that instance alone; with a
     * template's, the template and every instance of it.
     */
    delete: async (id: string): Promise<void> => {
      await this.manage('DELETE', `/funnels/${encodeURIComponent(id)}`)
    },

    /**
     * Gives a template's parameters their values, which makes a funnel of its own. The same template and values
     * are always the same instance, so call this whenever you need the instance's ID.
     *
     * ```ts
     * const { id } = await fs.funnels.instantiate(template.id, { shop_id: 42 })
     * const steps = await fs.funnel(id).read()
     * ```
     */
    instantiate: async (
      template: string,
      values: Record<string, BreakoutValue>,
    ): Promise<FunnelInstance & { /** Whether this call made the instance, or it was there already. */ created: boolean }> => {
      const body: Schemas['InstantiateFunnelRequest'] = {
        values: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, String(value)])),
      }
      const { status, data } = await this.manage<Schemas['FunnelInstance']>(
        'POST',
        `/funnels/${encodeURIComponent(template)}/instances`,
        body,
      )
      return { ...toInstance(data), created: status === 201 }
    },
  }

  /**
   * The endpoint a page's `tokenUrl` points at, for anything that speaks the web's `Request` and `Response`
   * (Next.js route handlers, Hono, Bun, Deno, SvelteKit, Remix…).
   *
   * ```ts
   * // app/api/foldstream-token/route.ts
   * export const POST = fs.tokenHandler({
   *   authorize: async (scope, request) => (await getSession(request)) !== null,
   * })
   * ```
   */
  tokenHandler(options: TokenHandlerOptions): (request: Request) => Promise<Response> {
    if (typeof options?.authorize !== 'function') {
      throw new FoldstreamError('config', 'tokenHandler() needs `authorize`: it decides who may read what.')
    }
    return async (request) => {
      if (request.method !== 'POST') return json(405, { error: 'Ask for a token with POST.' })
      let scope: TokenScope
      try {
        scope = toScope(scopeItems((await request.json()) as TokenScope))
      } catch {
        return json(400, { error: 'Send what to read as JSON: { "aggregates": […], "funnels": […] }.' })
      }
      try {
        if (scope.breakouts?.length && !options.allowBreakouts) {
          return json(403, { error: 'Aggregate-wide subscriptions are disabled.' })
        }
        const allowed = await options.authorize(scope, request)
        if (allowed === false) return json(403, { error: 'You may not read this.' })
        const query: MintOptions = allowed === true ? scope : allowed
        return json(200, await this.mintToken({ ...query, ...(options.expiresIn ? { expiresIn: options.expiresIn } : {}) }))
      } catch (error) {
        // What the API says about the scope (an aggregate the project does not have) is for the page to hear.
        if (error instanceof FoldstreamError && error.status === 422) {
          return json(422, { error: 'invalid input', fields: error.fields })
        }
        this.report(error instanceof FoldstreamError ? error : new FoldstreamError('server', String(error), { cause: error }))
        return json(502, { error: 'A token could not be minted.' })
      }
    }
  }
}

/**
 * A Foldstream client for your server.
 *
 * ```ts
 * import { createFoldstreamServer } from 'foldstream/server'
 *
 * const fs = createFoldstreamServer() // FOLDSTREAM_PROJECT and FOLDSTREAM_KEY
 *
 * fs.track('purchase', { value: 49.99, shop_id: 42 })
 * const signups = await fs.aggregate('signups').read()
 * ```
 */
export function createFoldstreamServer(options: FoldstreamServerOptions = {}): FoldstreamServer {
  return new FoldstreamServer(options)
}

export { Foldstream, Results } from './core/client'
export type { CommonOptions, Live, ResultsData } from './core/client'
export { FoldstreamError } from './core/errors'
export type { FoldstreamErrorCode } from './core/errors'
export type { Status, Value } from './core/live'
export type { AggregateRef, BreakoutValue, Query, TokenScope } from './core/refs'
export type { EventProperties, EventValue, TrackOptions } from './core/track'
