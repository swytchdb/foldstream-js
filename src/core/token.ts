import type { Credential } from './client'
import { FoldstreamError, errorFromResponse } from './errors'
import { describe, type Fetch } from './http'
import { toScope, type Item, type TokenScope } from './refs'

/** What a token provider may answer with: the token, or the token with when it expires. */
export type TokenAnswer =
  | string
  | {
      token: string
      /** As the API's mint answer has it. */
      expires_at?: string
      expiresAt?: string | number | Date
    }

/**
 * Gets a browser token from your server. `scope` lists what the page is about to read, in the shape of a mint
 * request, so a server can mint exactly that (after deciding whether this user may read it) or ignore it and mint
 * what it always mints.
 */
export type TokenProvider = (scope: TokenScope) => TokenAnswer | Promise<TokenAnswer>

interface Held {
  token: string
  expires: number
  covers: Set<string>
}

/** Ask for a new token this long before the one held expires. */
const margin = 10_000

/**
 * Browser tokens from a provider, kept until they are about to expire. The provider is asked for exactly what a
 * request reads, and a token is used again for any request it was asked to cover.
 */
export class TokenSource implements Credential {
  private held: Held[] = []
  private pending: Array<{ covers: Set<string>; token: Promise<string> }> = []

  constructor(private readonly provider: TokenProvider) {}

  async get(items: readonly Item[]): Promise<string> {
    const now = Date.now()
    this.held = this.held.filter((h) => h.expires - now > margin)
    const covered = (covers: Set<string>) => items.every((item) => covers.has(item.key))
    const held = this.held.find((h) => covered(h.covers))
    if (held) return held.token
    const pending = this.pending.find((p) => covered(p.covers))
    if (pending) return pending.token

    const covers = new Set(items.map((item) => item.key))
    const entry = { covers, token: this.ask(items, covers) }
    this.pending.push(entry)
    try {
      return await entry.token
    } finally {
      this.pending = this.pending.filter((p) => p !== entry)
    }
  }

  private async ask(items: readonly Item[], covers: Set<string>): Promise<string> {
    let answer: TokenAnswer
    try {
      answer = await this.provider(toScope(items))
    } catch (cause) {
      if (cause instanceof FoldstreamError) throw cause
      throw new FoldstreamError('network', `Your token provider failed: ${describe(cause)}`, { cause })
    }
    const token = typeof answer === 'string' ? answer : answer?.token
    if (typeof token !== 'string' || token === '') {
      throw new FoldstreamError('config', 'Your token provider must answer with a token, or with { token, expires_at }.')
    }
    let expires = Infinity
    if (typeof answer === 'object') {
      const at = answer.expiresAt ?? answer.expires_at
      const time = at instanceof Date ? at.getTime() : typeof at === 'number' ? at : at ? Date.parse(at) : NaN
      if (!Number.isNaN(time)) expires = time
    }
    this.held.push({ token, expires, covers })
    if (this.held.length > 8) this.held.shift()
    return token
  }

  renew(): void {
    this.held = []
  }
}

/** A provider that POSTs the scope to a URL of your own, with the page's cookies if it is on the same origin. */
export function providerFromUrl(url: string, fetcher: Fetch): TokenProvider {
  return async (scope) => {
    let res: Response
    try {
      res = await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(scope),
        credentials: 'same-origin',
      })
    } catch (cause) {
      throw new FoldstreamError('network', `${url} could not be reached for a token: ${describe(cause)}`, { cause })
    }
    if (!res.ok) throw await errorFromResponse(res)
    return (await res.json()) as TokenAnswer
  }
}
