import type { AgentEvent } from '@salplabs/agent-host/protocol'

/** Read newline-delimited JSON from a fetch body. The trailing partial line is kept until it closes. */
export async function readNdjson(
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: AgentEvent) => unknown
): Promise<void> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const take = async (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const parsed: unknown = JSON.parse(trimmed)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as { type?: unknown }).type !== 'string'
    ) {
      throw new Error('Agent host sent an unreadable event.')
    }
    await onEvent(parsed as AgentEvent)
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) await take(line)
    }
    buffer += decoder.decode()
    if (buffer.trim()) await take(buffer)
  } finally {
    reader.releaseLock()
  }
}
