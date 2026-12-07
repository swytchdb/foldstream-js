export interface ServerSentEvent {
  event: string
  data: string
}

/**
 * Reads a `text/event-stream` body. `onActivity` is called for every chunk received, comments included, which is
 * how a caller notices a connection that has gone quiet; `onRetry` for the server's reconnection time.
 */
export async function* readEvents(
  body: ReadableStream<Uint8Array>,
  on: { activity?: () => void; retry?: (ms: number) => void } = {},
): AsyncGenerator<ServerSentEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let event = ''
  let data: string[] = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      on.activity?.()
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const end = buffer.search(/\r\n|\n|\r/)
        if (end < 0) break
        // A lone \r at the very end may be the first half of \r\n: wait for more.
        if (buffer[end] === '\r' && end === buffer.length - 1) break
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + (buffer.startsWith('\r\n', end) ? 2 : 1))
        if (line === '') {
          if (data.length > 0) yield { event: event || 'message', data: data.join('\n') }
          event = ''
          data = []
          continue
        }
        if (line.startsWith(':')) continue
        const colon = line.indexOf(':')
        const field = colon < 0 ? line : line.slice(0, colon)
        let text = colon < 0 ? '' : line.slice(colon + 1)
        if (text.startsWith(' ')) text = text.slice(1)
        if (field === 'event') event = text
        else if (field === 'data') data.push(text)
        else if (field === 'retry' && /^\d+$/.test(text)) on.retry?.(Number(text))
      }
    }
  } finally {
    // Leaving early, by break or by error, lets go of the connection.
    reader.cancel().catch(() => {})
  }
}
