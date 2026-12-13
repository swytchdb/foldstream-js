# Foldstream JavaScript SDK

Build real-time analytics into your applications. Foldstream collects events, computes aggregates and conversion funnels, and delivers live results directly to your application or customer-facing dashboards.

The JavaScript SDK supports event collection, programmatic analytics configuration, scoped browser access, and live subscriptions. React hooks and Vue composables integrate live results into your existing UI.

## Installation

Install [`@foldstream/sdk`](https://www.npmjs.com/package/@foldstream/sdk) from npm.

```sh
npm install @foldstream/sdk
```

The SDK includes TypeScript declarations and supports ES modules and CommonJS. It has no runtime dependencies. Server-side usage requires Node.js 18 or later (or a compatible runtime with the Fetch API). React 18+ and Vue 3.3+ are optional peer dependencies.

| Import | Purpose |
| --- | --- |
| `@foldstream/sdk` | Browser event collection and live analytics |
| `@foldstream/sdk/server` | Server-side event collection, analytics management, and token issuance |
| `@foldstream/sdk/react` | React provider and hooks |
| `@foldstream/sdk/vue` | Vue plugin and composables |

## Quickstart

Create a project in the [Foldstream console](https://console.foldstream.tech) and obtain its slug and backend key from project settings.

Set the following environment variables on your server:

```sh
export FOLDSTREAM_PROJECT=my-shop
export FOLDSTREAM_KEY=your-backend-key
```

Create a client and define an aggregate that counts purchases:

```ts
import { createFoldstreamServer } from '@foldstream/sdk/server'

const fs = createFoldstreamServer()

const purchases = await fs.aggregates.create({
  name: 'Purchases',
  event: 'purchase',
})

console.log('Aggregate ID:', purchases.id)

await fs.track('purchase', {
  order_id: 'order-123',
  value: 49.99,
  currency: 'EUR',
})
```

Save the aggregate ID in your application configuration. Create definitions during setup rather than on every application request.

Subscribe to the aggregate to receive its current value and subsequent updates:

```ts
const unsubscribe = fs.aggregate(purchases.id).subscribe(value => {
  if (value !== undefined) console.log('Purchases:', value)
})
```

Events are processed asynchronously. The initial result may arrive before the submitted event has been processed.

Call `unsubscribe()` when the subscription is no longer needed, and `fs.close()` when disposing of the client.

## Collecting events

Events can be submitted from a server or directly from a browser. Browser event collection requires only the project slug.

```ts
import { createFoldstream } from '@foldstream/sdk'

const fs = createFoldstream({ project: 'my-shop' })

fs.track('page_view', {
  path: window.location.pathname,
})
```

An event consists of a name and optional properties. Properties support strings, numbers, booleans, bigints, dates and arrays of those values. Values are transmitted as text; dates use ISO 8601. Null and undefined values are omitted. The property names `event` and `eid` are reserved.

Fields used as aggregate breakouts or funnel discriminators must have exactly one value per event.

### Event identity and delivery

The SDK generates an event ID and reuses it when retrying delivery. To identify a business event across separate calls, supply your own stable ID:

```ts
await fs.track(
  'purchase',
  { order_id: 'order-123', value: 49.99, shop_id: 42 },
  { id: 'purchase:order-123' },
)
```

Repeated submissions of the same event ID within the approximately ten-minute deduplication window are counted once.

`track()` resolves to a boolean and does not reject. It retries transient delivery failures up to twice and reports failures through `onError`. You can omit `await` when event delivery should not block application work.

A successful return indicates that the collection request was sent, not that the event was admitted or processed. Browser requests use `no-cors` and `keepalive`; the SDK does not provide a persistent offline event queue.

## Aggregates

Aggregates compute numeric results from incoming events. Define them in the console or programmatically using a server client.

| Method | Description |
| --- | --- |
| `count` | Count event occurrences or values of a specified field |
| `count_distinct` | Count distinct values of a field |
| `sum` | Sum an integer or decimal field |

For field-based aggregates, declare the field type (`string`, `integer`, `decimal`, or `boolean`). A sum requires an integer or decimal field.

```ts
const revenue = await fs.aggregates.create({
  name: 'Revenue',
  event: 'purchase',
  method: 'sum',
  field: 'value',
  type: 'decimal',
})

const customers = await fs.aggregates.create({
  name: 'Unique customers',
  event: 'purchase',
  method: 'count_distinct',
  field: 'customer_id',
  type: 'string',
})
```

Read an aggregate using the ID returned when it was created:

```ts
const total = await fs.aggregate(revenue.id).read()
```

### Breakouts

A breakout calculates a separate result for each combination of property values. Use breakouts to provide customer-specific, product-specific or device-specific analytics from a single definition.

```ts
const shopRevenue = await fs.aggregates.create({
  name: 'Revenue by shop',
  event: 'purchase',
  field: 'value',
  type: 'decimal',
  method: 'sum',
  breakout: ['shop_id'],
})

const total = await fs.aggregate(shopRevenue.id, 42).read()
```

Definitions support up to five breakout fields, subject to your plan. Supply values in the order in which the fields were defined. Breakout values are compared as text, and the SDK handles encoding.

### List breakout combinations

Use a backend key to read recorded combinations and their current values in pages.

```ts
const page = await fs.aggregates.breakouts(shopRevenue.id)
```

Each row lists the breakout values in field order. Pass the returned cursor as the last argument to fetch the next page, even after an empty page. Stop when the cursor is `"0"`.

### Stream all combinations

Subscribe once to receive each recorded combination and subsequent new or changed rows. Use the complete ordered tuple as the row key and replace the value on each update. A reconnect can repeat rows.

```ts
const stop = fs.subscribeBreakouts(shopRevenue.id, ({ breakout, value }) => {
  console.log(breakout, value)
})
// Call stop() when the dashboard closes.
```

For browser access, use `mintToken({ breakouts: [shopRevenue.id] })` on the server only when the viewer may see **every current and future combination**. Exact grants stay scoped to their original rows. The SDK token handler rejects aggregate-wide requests by default. Enable `allowBreakouts` only when your authorization callback validates these grants.

### Managing definitions

```ts
const aggregates = await fs.aggregates.list()
await fs.aggregates.delete(revenue.id)
```

Aggregate definitions are immutable. Creating a replacement requires a new definition. Deleting an aggregate removes its results and is refused while a funnel references it.

Creation is subject to plan allowances. Field-based aggregates can receive historical values through backfill; inspect the definition's `backfilling` property to determine whether that process is pending.

## Funnels

Funnels measure progression through an ordered sequence of events. Each step references an aggregate result, and discriminator fields identify the entity progressing through the funnel.

```ts
const views = await fs.aggregates.create({
  name: 'Product views by shop',
  event: 'product_view',
  breakout: ['shop_id'],
})

const purchases = await fs.aggregates.create({
  name: 'Purchases by shop',
  event: 'purchase',
  breakout: ['shop_id'],
})

const conversion = await fs.funnels.create({
  name: 'Shop 42 conversion',
  discriminators: ['user_id'],
  steps: [
    { aggregate: [views.id, 42], within: '1h' },
    { aggregate: [purchases.id, 42], within: '7d' },
  ],
})
```

Submit events with the same discriminator value to associate them with the same journey:

```ts
await fs.track('product_view', { shop_id: 42, user_id: 'user-123' })
await fs.track('purchase', { shop_id: 42, user_id: 'user-123' })
```

Read the funnel by ID:

```ts
const completions = await fs.funnel(conversion.id).read()
```

The result contains one completion count per step in definition order. Each step has a time window, specified in seconds or using a duration such as `30m`, `1h`, or `7d`, up to 28 days. Use `anyOf` instead of `aggregate` to allow a step to match any of several aggregate results.

## Funnel templates

Define a conversion funnel once and instantiate it for each customer, shop, or other entity. A template declares parameters corresponding to breakout fields and leaves those values unbound in its steps.

Using the aggregates from the previous example:

```ts
const template = await fs.funnels.create({
  name: 'Shop conversion',
  discriminators: ['user_id'],
  parameters: ['shop_id'],
  steps: [
    { aggregate: [views.id, ''], within: '1h' },
    { aggregate: [purchases.id, ''], within: '7d' },
  ],
})

const instance = await fs.funnels.instantiate(template.id, {
  shop_id: 42,
})

const completions = await fs.funnel(instance.id).read()
```

Instantiating the same template with the same parameter values returns the same instance ID. The `created` property indicates whether the call created a new instance.

Templates consume a funnel allowance; their instances do not consume additional funnel allowances. Each instance has its own completion counts. Read and subscribe to the instance ID, not the template ID.

```ts
const funnels = await fs.funnels.list()

await fs.funnels.delete(instance.id) // Delete one instance
await fs.funnels.delete(template.id) // Delete the template and all remaining instances
```

Funnels and templates are immutable.

## Secure browser access

Backend keys authorize access to all results and definition management within their project. Keep them on your server. Never include a backend key in client-side code.

Browser tokens grant temporary access to specific aggregate results and funnel instances. Your application determines which results each authenticated user may access.

### Issue a scoped token

After authenticating a user and resolving the shop and funnel instance they are authorized to access, issue a token on your server:

```ts
const token = await fs.mintToken({
  aggregates: [[shopRevenue.id, authorizedShopId]],
  funnels: [authorizedFunnelInstanceId],
  expiresIn: 900,
})
```

Return the token response to the browser. The default lifetime is 15 minutes; the maximum is one hour.

### Automatic token issuance

The server SDK provides `tokenHandler()` for frameworks that support the standard `Request` and `Response` interfaces. It accepts a requested result scope and calls your authorization function before issuing a token.

The following Next.js route illustrates an explicit allowlist for a shop dashboard. The application-specific `getDashboardAccess` function must authenticate the request and resolve the user's authorized shop and funnel instance from trusted server-side data. `SHOP_REVENUE_ID` is the configured aggregate ID.

```ts
// app/api/foldstream-token/route.ts
import { createFoldstreamServer } from '@foldstream/sdk/server'
import { getDashboardAccess, SHOP_REVENUE_ID } from '@/lib/dashboard-access'

const fs = createFoldstreamServer()

export const POST = fs.tokenHandler({
  authorize: async (scope, request) => {
    const access = await getDashboardAccess(request)
    if (!access) return false

    const aggregatesAllowed = scope.aggregates.every(ref =>
      typeof ref !== 'string' &&
      ref.id === SHOP_REVENUE_ID &&
      ref.breakout.length === 1 &&
      ref.breakout[0] === String(access.shopId)
    )

    const funnelsAllowed = scope.funnels.every(
      id => id === access.funnelInstanceId
    )

    return aggregatesAllowed && funnelsAllowed
  },
})
```

Validate every requested aggregate ID, its complete breakout combination, and every funnel ID. Authentication alone does not establish access to a result.

The authorization callback may return `true` to approve the requested scope, `false` to deny it, or a query defining the scope to issue instead.

Configure the browser client to use this endpoint:

```ts
import { createFoldstream } from '@foldstream/sdk'

const fs = createFoldstream({
  project: 'my-shop',
  tokenUrl: '/api/foldstream-token',
})
```

The SDK requests scoped tokens and renews them as needed. For custom authentication flows, supply a `token` provider function instead of `tokenUrl`. A fixed token can also be supplied, but cannot be renewed automatically.

## Live results

Use the same result APIs on the server and in the browser, subject to the client's permissions.

### Read once

```ts
const results = await fs.read({
  aggregates: [[shopRevenueId, 42]],
  funnels: [conversionInstanceId],
})

console.log(results.value(shopRevenueId, 42))
console.log(results.funnel(conversionInstanceId))
```

### Subscribe to a result

```ts
const stop = fs.aggregate(shopRevenueId, 42).subscribe(value => {
  console.log(value)
})

// When the result is no longer needed:
stop()
```

Each result exposes `get()`, `subscribe()`, `read()` and an `error` property. Before the first value arrives, `get()` returns `undefined`.

### Watch several results

```ts
const stop = fs.watch({
  aggregates: [[shopRevenueId, 42]],
  funnels: [conversionInstanceId],
}, results => {
  renderDashboard(
    results.value(shopRevenueId, 42),
    results.funnel(conversionInstanceId),
  )
})
```

Alternatively, consume results as an asynchronous iterator:

```ts
for await (const results of fs.stream({
  aggregates: [[shopRevenueId, 42]],
  funnels: [conversionInstanceId],
})) {
  console.log(results.value(shopRevenueId, 42))
}
```

The SDK pools subscriptions on each client, with up to 100 results per SSE connection. It reconnects automatically and retains the most recent values during interruptions. Updates represent current aggregate and funnel values, not an individual notification for every ingested event.

## React

Create a browser client once and provide it to your application.

```tsx
import { createFoldstream } from '@foldstream/sdk'
import { FoldstreamProvider, useAggregate, useFunnel } from '@foldstream/sdk/react'

const fs = createFoldstream({
  project: 'my-shop',
  tokenUrl: '/api/foldstream-token',
})

function Dashboard({ revenueId, shopId, funnelId }: {
  revenueId: string
  shopId: number
  funnelId: string
}) {
  const revenue = useAggregate(revenueId, shopId)
  const steps = useFunnel(funnelId)

  return (
    <section>
      <p>Revenue: {revenue?.toFixed(2) ?? 'Loading…'}</p>
      <p>Conversions: {steps?.at(-1) ?? 'Loading…'}</p>
    </section>
  )
}

export function App(props: {
  revenueId: string
  shopId: number
  funnelId: string
}) {
  return (
    <FoldstreamProvider client={fs}>
      <Dashboard {...props} />
    </FoldstreamProvider>
  )
}
```

The hooks subscribe and unsubscribe as components mount and unmount. Null or undefined IDs and breakout arguments defer the subscription until the required values are available.

Use `useFoldstream()` to access the client, `useLive()` for a custom live result, and `useFoldstreamStatus()` to display connection status.

## Vue

Install the plugin with a browser client:

```ts
import { createApp } from 'vue'
import { createFoldstream } from '@foldstream/sdk'
import { foldstreamPlugin } from '@foldstream/sdk/vue'
import App from './App.vue'

const fs = createFoldstream({
  project: 'my-shop',
  tokenUrl: '/api/foldstream-token',
})

createApp(App).use(foldstreamPlugin(fs)).mount('#app')
```

Subscribe to results from a component:

```vue
<script setup lang="ts">
import { useAggregate, useFunnel } from '@foldstream/sdk/vue'

const props = defineProps<{
  revenueId: string
  shopId: number
  funnelId: string
}>()

const revenue = useAggregate(() => props.revenueId, () => props.shopId)
const steps = useFunnel(() => props.funnelId)
</script>

<template>
  <p>Revenue: {{ revenue?.toFixed(2) ?? 'Loading…' }}</p>
  <p>Conversions: {{ steps?.at(-1) ?? 'Loading…' }}</p>
</template>
```

Arguments can be values, refs, or getters. Subscriptions follow reactive changes and are released when the component scope is disposed.

The Vue integration also exports `useFoldstream()`, `useLive()`, `useFoldstreamStatus()`, and `provideFoldstream()`.

## Server-side rendering

Read results on your server after authorizing access to them, then pass the serialized result data to your browser client:

```ts
const initial = (await server.read({
  aggregates: [[shopRevenueId, authorizedShopId]],
})).toJSON()
```

```ts
const fs = createFoldstream({
  project: 'my-shop',
  tokenUrl: '/api/foldstream-token',
  initial,
})
```

The React and Vue bindings can display seeded values during server rendering and subscribe to updates on the client. Only serialize results the current user is authorized to see.

## Connection status and error handling

The client exposes its connection status through `fs.status` and `fs.onStatus(listener)`:

| Status | Meaning |
| --- | --- |
| `idle` | No results are being watched |
| `connecting` | Opening the initial connection |
| `live` | Result streams are connected |
| `reconnecting` | Re-establishing a lost connection |

Configure an error handler when creating either client:

```ts
const fs = createFoldstream({
  project: 'my-shop',
  tokenUrl: '/api/foldstream-token',
  onError: error => {
    console.error(error.code, error.status, error.message)
  },
})
```

Request methods reject on failure. Event delivery and background subscription failures are reported through `onError`, which defaults to console logging. A result that cannot be read exposes its error through the live result's `error` property.

The SDK attempts to isolate invalid or unauthorized results so other subscriptions can continue.

| Error code | HTTP status | Meaning |
| --- | --- | --- |
| `network` | 0 | Network or transport failure |
| `config` | 0 | Invalid SDK configuration |
| `bad_request` | 400 | Malformed request |
| `unauthorized` | 401 | Missing or invalid credentials |
| `forbidden` | 403 | Insufficient permissions or plan allowance |
| `not_found` | 404 | Resource not found |
| `conflict` | 409 | Operation conflicts with current resource state |
| `invalid` | 422 | Input validation failed |
| `server` | 5xx | Server error |

`FoldstreamError` includes `code`, `status`, and `message`, with validation details in `fields` when available.

## API specification

The [OpenAPI specification](openapi/foldstream.v1.yaml) describes the developer API and event collector. It is also included in the npm package as `@foldstream/sdk/openapi.yaml`.

## Development

```sh
npm install
npm run check
```

The check command regenerates API types, runs TypeScript checks and tests, and builds the distribution.

## License

MIT. See [LICENSE](LICENSE).

## Time series and presence

Current reads and streams show the current UTC interval. A 25-second activity window at five-second resolution includes the current interval and the next five. Use distinct visitor IDs for presence. For longer history, replace the activity window with rollups, each with a larger interval and longer retention. Range reads return up to 10,000 points with start times in Unix milliseconds.

```ts
const active = await fs.aggregates.create({
  name: 'Presence', event: 'heartbeat', field: 'visitor', type: 'string', method: 'count_distinct',
  series: { interval: '5s', retention: '1h', activity_frequency: '25s' },
})
const history = await fs.series(active.id, { from: Date.now() - 60000, to: Date.now(), interval: '5s' })
```
