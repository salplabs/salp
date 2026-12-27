import {
  MAX_TOOL_IMAGES,
  MAX_TOOL_IMAGE_CHARS,
  incompleteToolData,
  sanitizeToolData,
  type ToolResultData
} from './toolResults'

/** A PNG the tool shows the model, e.g. an enlarged texture preview. */
type ToolImage = { mimeType: 'image/png'; data: string }

export type ToolResult = {
  ok: boolean
  output: string
  images?: ToolImage[]
  data?: ToolResultData
}

/** Accept only well-formed PNG payloads within the size budget; anything else is dropped. */
function sanitizeToolImages(value: unknown): ToolImage[] {
  if (!Array.isArray(value)) return []
  const images: ToolImage[] = []
  let budget = MAX_TOOL_IMAGE_CHARS
  for (const entry of value.slice(0, MAX_TOOL_IMAGES)) {
    if (!entry || typeof entry !== 'object') continue
    const { mimeType, data } = entry as Record<string, unknown>
    if (
      mimeType !== 'image/png' ||
      typeof data !== 'string' ||
      data.length > budget ||
      !/^[A-Za-z0-9+/]+=*$/.test(data)
    )
      continue
    budget -= data.length
    images.push({ mimeType, data })
  }
  return images
}

/** Sanitize both transports to one bounded, serializable result without changing admitted effects. */
export function sanitizeToolResult(value: unknown): ToolResult {
  const input = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  if (typeof input.ok !== 'boolean' || typeof input.output !== 'string')
    return {
      ok: false,
      output: 'The tool returned an invalid result; inspect project state before retrying a write.',
      data: {
        version: 1,
        error: { code: 'INVALID_TOOL_RESULT', retryable: false },
        completeness: { complete: false }
      }
    }
  let output = typeof input.output === 'string' ? input.output : ''
  let data = sanitizeToolData(input.data)
  if (input.data !== undefined && !data)
    data = {
      version: 1,
      error: {
        code: 'UNSUPPORTED_RESULT_DATA',
        details: 'Structured tool metadata was malformed, oversized or unsupported.'
      },
      completeness: {
        complete: false,
        reason: 'Use readable output; structured metadata is unavailable.'
      }
    }
  const encodedLength = (text: string) => new TextEncoder().encode(JSON.stringify(text)).length
  if (encodedLength(output) > 100_000) {
    let low = 0
    let high = output.length
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (encodedLength(output.slice(0, middle)) <= 99_950) low = middle
      else high = middle - 1
    }
    output = output.slice(0, low).replace(/[\uD800-\uDBFF]$/, '') + '\n…[truncated]'
    data = incompleteToolData(
      data,
      'Readable output exceeded the transport budget; narrow the request.'
    )
  }
  const images = sanitizeToolImages(input.images)
  if (
    input.images !== undefined &&
    (!Array.isArray(input.images) || images.length < input.images.length)
  )
    data = incompleteToolData(
      data,
      'One or more preview images were unsupported or exceeded the transport budget.'
    )
  return {
    ok: input.ok === true,
    output,
    ...(images.length ? { images } : {}),
    ...(data ? { data } : {})
  }
}

type ToolBroker = {
  /** `timeout` is for tools that wait for something themselves. */
  wait: (id: string, signal?: AbortSignal, timeout?: number) => Promise<ToolResult>
  complete: (id: string, result: ToolResult) => boolean
}

const TIMED_OUT = 'The IDE did not answer this tool call.'
const STOPPED = 'The turn was stopped before the tool finished.'

/** Holds an IDE tool call until the editor posts a result, or fails it on abort. */
export function createToolBroker(timeoutMs = 120_000): ToolBroker {
  const waiters = new Map<string, (result: ToolResult) => void>()
  return {
    wait(id, signal, timeout = timeoutMs) {
      return new Promise(resolve => {
        let settled = false
        const finish = (result: ToolResult) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          waiters.delete(id)
          resolve(result)
        }
        const onAbort = () =>
          finish({
            ok: false,
            output: STOPPED,
            data: { version: 1, error: { code: 'TURN_STOPPED', retryable: false } }
          })
        const timer = setTimeout(
          () =>
            finish({
              ok: false,
              output: TIMED_OUT,
              data: {
                version: 1,
                error: {
                  code: 'TOOL_TIMEOUT',
                  retryable: false,
                  details:
                    'Completion is unknown. Inspect current project state before retrying a write.'
                }
              }
            }),
          timeout
        )
        waiters.set(id, finish)
        if (signal?.aborted)
          finish({
            ok: false,
            output: STOPPED,
            data: { version: 1, error: { code: 'TURN_STOPPED', retryable: false } }
          })
        else signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
    complete(id, result) {
      const finish = waiters.get(id)
      if (!finish) return false
      finish(sanitizeToolResult(result))
      return true
    }
  }
}
