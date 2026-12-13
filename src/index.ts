import { Foldstream, type CommonOptions, type Credential } from './core/client'
import { FoldstreamError } from './core/errors'
import { resolveFetch } from './core/http'
import { TokenSource, providerFromUrl, type TokenProvider } from './core/token'

export interface FoldstreamOptions extends CommonOptions {
  /**
   * How the page gets a browser token: a function that asks your server for one, or a token you already have.
   * A function is called again when the token is about to expire, and with what the page wants to read.
   *
   * ```ts
   * token: (scope) => fetch('/api/foldstream-token', { method: 'POST', body: JSON.stringify(scope) }).then((r) => r.json())
   * ```
   */
  token?: string | TokenProvider
  /**
   * Shorthand for the function above: a URL on your server that takes the scope as a JSON POST and answers
   * `{ token, expires_at }`. `fs.tokenHandler()` from `foldstream/server` is that endpoint.
   */
  tokenUrl?: string
}

/**
 * A Foldstream client for a page.
 *
 * ```ts
 * const fs = createFoldstream({ project: 'my-shop', tokenUrl: '/api/foldstream-token' })
 *
 * fs.track('viewed', { product_id: 7 })
 * fs.aggregate('signups').subscribe((n) => { counter.textContent = String(n ?? '—') })
 * ```
 *
 * Without `token` or `tokenUrl` it can only send events.
 */
export function createFoldstream(options: FoldstreamOptions): Foldstream {
  if (typeof options?.token === 'string' && options.token.startsWith('fsk_')) {
    throw new FoldstreamError(
      'config',
      'That is a backend key. Keep it on your server (foldstream/server) and give the page a token minted with it.',
    )
  }
  let credential: Credential
  if (typeof options?.token === 'function') credential = new TokenSource(options.token)
  else if (typeof options?.token === 'string') {
    const token = options.token
    credential = { get: async () => token }
  } else if (options?.tokenUrl) {
    credential = new TokenSource(providerFromUrl(options.tokenUrl, resolveFetch(options.fetch)))
  } else {
    credential = {
      get: async () => {
        throw new FoldstreamError('config', 'Reading results needs a browser token: pass `token` or `tokenUrl` to createFoldstream().')
      },
    }
  }
  return new Foldstream(options, credential)
}

export { Foldstream, Results } from './core/client'
export type { CommonOptions, Live, ResultsData } from './core/client'
export { FoldstreamError } from './core/errors'
export type { FoldstreamErrorCode } from './core/errors'
export type { BreakoutRow, Status, Value } from './core/live'
export type { AggregateRef, BreakoutValue, Query, TokenScope } from './core/refs'
export type { TokenAnswer, TokenProvider } from './core/token'
export type { EventProperties, EventValue, TrackOptions } from './core/track'
