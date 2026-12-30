/** One server-sent event. */
export interface ServerSentEvent {
  id: string | undefined
  event: string
  data: string
}

/**
 * Reads server-sent events. An event that is cut off before its blank line is
 * left out, as the standard says. Aborting ends the events, even if the `fetch`
 * that gave the body doesn't do that. `onBytes` runs for everything that
 * arrives, comments included.
 */
export async function* parseEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onBytes: () => void
): AsyncGenerator<ServerSentEvent> {
  const reader = body.getReader()
  const cancel = () => void reader.cancel().catch(() => {})
  signal.addEventListener("abort", cancel)
  // An abort that came before this doesn't fire the event again.
  if (signal.aborted) cancel()
  const decoder = new TextDecoder()
  let rest = ""
  let id: string | undefined
  let event = ""
  let data: string[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      onBytes()
      rest += decoder.decode(value, { stream: true })
      // A \r at the end may be the first half of \r\n.
      const lines = rest.split(/\r\n|\n|\r(?!$)/)
      rest = lines.pop()!
      for (const line of lines) {
        if (line === "") {
          if (data.length)
            yield { id, event: event || "message", data: data.join("\n") }
          event = ""
          data = []
          continue
        }
        const colon = line.indexOf(":")
        const field = colon < 0 ? line : line.slice(0, colon)
        const text = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "")
        if (field === "id") id = text
        else if (field === "event") event = text
        else if (field === "data") data.push(text)
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel)
    cancel()
  }
}
