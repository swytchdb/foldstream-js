export type FoldstreamErrorCode =
  /** The request never got an answer: offline, DNS, a dropped connection. */
  | 'network'
  /** 400: the request body was not what the API expects. */
  | 'bad_request'
  /** 401: no credential, or one that is unknown, revoked or expired. */
  | 'unauthorized'
  /** 403: the credential is valid but does not allow this. */
  | 'forbidden'
  /** 404: the project has no such thing. */
  | 'not_found'
  /** 409: it cannot be done as things stand, such as deleting an aggregate a funnel uses. */
  | 'conflict'
  /** 422: the input cannot be used; `fields` says why. */
  | 'invalid'
  /** 5xx, or an answer the SDK could not read. */
  | 'server'
  /** The SDK was set up or called in a way that cannot work. */
  | 'config'

/** Every failure the SDK reports is one of these. */
export class FoldstreamError extends Error {
  override readonly name = 'FoldstreamError'
  readonly code: FoldstreamErrorCode
  /** The HTTP status, or 0 when there was no answer. */
  readonly status: number
  /** With `invalid`: what is wrong with each part of the input, as the API words it. */
  readonly fields?: Readonly<Record<string, string>>

  constructor(
    code: FoldstreamErrorCode,
    message: string,
    options: { status?: number; fields?: Record<string, string>; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.code = code
    this.status = options.status ?? 0
    if (options.fields) this.fields = options.fields
  }
}

const codes: Record<number, FoldstreamErrorCode> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  422: 'invalid',
}

/** Reads the API's `{"error": …, "fields": …}` answer into an error. */
export async function errorFromResponse(res: Response): Promise<FoldstreamError> {
  let message = `Foldstream answered ${res.status}`
  let fields: Record<string, string> | undefined
  try {
    const body = (await res.json()) as { error?: unknown; fields?: unknown }
    if (typeof body.error === 'string') message = body.error
    if (body.fields && typeof body.fields === 'object') {
      fields = body.fields as Record<string, string>
      const details = Object.values(fields).join(' ')
      if (details) message = `${message}: ${details}`
    }
  } catch {
    // Not JSON: a proxy's error page, most likely. The status is all there is to say.
  }
  return new FoldstreamError(codes[res.status] ?? 'server', message, { status: res.status, fields })
}

export function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
}
