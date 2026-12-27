import type { AgentEvent } from '@salpland/agent-host/protocol'

/** Closing the response or cancelling its reader terminates the provider and its brokers. */
export function agentStream(
  run: (send: (event: AgentEvent) => void, signal: AbortSignal) => Promise<void>,
  abort: AbortController,
  cleanup: () => void
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let closed = false
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: AgentEvent) => {
        if (!closed && !abort.signal.aborted)
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
      }
      try {
        await run(send, abort.signal)
      } catch (error) {
        send({
          type: 'error',
          message: error instanceof Error ? error.message : 'The agent host failed.'
        })
        send({ type: 'done' })
      } finally {
        cleanup()
        abort.abort()
        if (!closed) {
          closed = true
          controller.close()
        }
      }
    },
    cancel() {
      closed = true
      abort.abort()
      cleanup()
    }
  })
}
