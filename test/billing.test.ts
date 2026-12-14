import { expect, it } from 'vitest'
import { createFoldstreamServer } from '../src/server'
import { createFoldstream } from '../src/index'

it('manages billing only on the server', async () => {
  const calls: unknown[] = []
  const client = createFoldstreamServer({ project: 'my-shop', key: 'fsk_test', fetch: async (url, init) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fsk_test')
    calls.push([new URL(url).pathname, init?.body && JSON.parse(String(init.body))])
    return Response.json({ estimate: { overage_cents: 25 }, url: 'https://portal.example', pending_plan: 'free' })
  } })
  const browser = createFoldstream({ project: 'my-shop' })
  expect('billing' in browser || 'choosePlan' in browser || 'billingPortal' in browser).toBe(false)
  const back = 'https://example.org/billing'
  expect((await client.billing()).estimate?.overage_cents).toBe(25)
  expect((await client.choosePlan('free', { successUrl: back, cancelUrl: back })).pending_plan).toBe('free')
  expect(await client.billingPortal(back)).toBe('https://portal.example')
  expect(calls).toEqual([
    ['/v1/projects/my-shop/billing', undefined],
    ['/v1/projects/my-shop/billing/plan', { plan: 'free', success_url: back, cancel_url: back }],
    ['/v1/projects/my-shop/billing/portal', { return_url: back }],
  ])
  browser.close()
  client.close()
})
