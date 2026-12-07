import { FoldstreamError, errorFromResponse, isAbort } from './errors'

export const DEFAULT_API_URL = 'https://api.foldstream.tech'
export const DEFAULT_COLLECT_URL = 'https://events.foldstream.tech'

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>

export function resolveFetch(given: Fetch | undefined): Fetch {
  if (given) return given
  if (typeof globalThis.fetch !== 'function') {
    throw new FoldstreamError('config', 'This runtime has no fetch. Pass one as the `fetch` option.')
  }
  // Called through globalThis each time, so that a fetch patched later (by a test, by instrumentation) is used.
  return (input, init) => globalThis.fetch(input, init)
}

export function trimUrl(url: string): string {
  return url.replace(/\/+$/, '')
}

export interface CallOptions {
  method?: 'GET' | 'POST' | 'DELETE'
  query?: URLSearchParams
  body?: unknown
  token: string
  signal?: AbortSignal
  accept?: string
}

/**
 * One request to the developer API. Only `Authorization`, and `Accept` on a GET, are sent besides the body: the
 * API's cross-origin preflight allows nothing else.
 */
export async function call(fetcher: Fetch, url: string, options: CallOptions): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${options.token}` }
  if (options.accept) headers.Accept = options.accept
  const init: RequestInit = { method: options.method ?? 'GET', headers, signal: options.signal ?? null }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }
  const query = options.query?.toString()
  let res: Response
  try {
    res = await fetcher(query ? `${url}?${query}` : url, init)
  } catch (cause) {
    if (isAbort(cause)) throw cause
    throw new FoldstreamError('network', `Foldstream could not be reached: ${describe(cause)}`, { cause })
  }
  if (!res.ok) throw await errorFromResponse(res)
  return res
}

export function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
