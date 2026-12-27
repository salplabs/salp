/** Optional, versioned facts alongside a tool's compact human-readable result. */
export type ToolDiagnostic = {
  path: string
  line: number | null
  severity: 'error' | 'warning' | 'info'
  message: string
  source?: string
  code?: string
}
const CHECK_KINDS = ['text', 'binary', 'links', 'build', 'preview'] as const
const CHECK_STATES = ['passed', 'issues', 'failed', 'pending', 'unavailable', 'not_run'] as const
export type ToolCheck = {
  kind: (typeof CHECK_KINDS)[number]
  state: (typeof CHECK_STATES)[number]
  message?: string
  checkedPaths?: string[]
  errors?: number
  warnings?: number
}
export type ToolResultData = {
  version: 1
  diagnostics?: ToolDiagnostic[]
  checks?: ToolCheck[]
  changedPaths?: string[]
  revisions?: { path: string; before?: string | number; after?: string | number }[]
  result?: { handle: string; characters: number; offset: number; nextOffset?: number }
  completeness?: {
    complete: boolean
    returned?: number
    total?: number
    offset?: number
    nextOffset?: number
    reason?: string
  }
  error?: { code: string; retryable?: boolean; details?: string }
}

/** Metadata travels as a second text block, apart from readable content and images. */
export type StructuredToolOutput = { salpResult: 1; ok: boolean; data?: ToolResultData }
export const RESULT_TEXT_PREFIX = 'Salp tool metadata:\n'

/** Starts the one line that tells the model what the readable result leaves out. */
const NOTE_PREFIX = '[salp] '

/** Of a tool's facts, only those the model needs for its next call and cannot read above. */
export function modelNote(data: ToolResultData, output: string): string | null {
  const notes: string[] = []
  const after = data.revisions?.filter(entry => entry.after !== undefined) ?? []
  for (const { path, after: revision } of after)
    notes.push(`revision${after.length > 1 ? ` of ${path}` : ''}: ${revision}`)
  const next = data.result ? data.result.nextOffset : data.completeness?.nextOffset
  if (next !== undefined && !output.includes(`offset=${next}`)) notes.push(`next offset: ${next}`)
  const { reason } = data.completeness ?? {}
  if (reason && !data.result && !output.includes(reason)) notes.push(reason)
  const { details } = data.error ?? {}
  if (details && !output.includes(details)) notes.push(details)
  return notes.length ? NOTE_PREFIX + notes.join('; ').replace(/\s+/g, ' ') : null
}

const encoder = new TextEncoder()
const MAX_DATA_BYTES = 32_000
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
const string = (value: unknown, max = 8000): value is string =>
  typeof value === 'string' && value.length <= max
const number = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
function projectPath(value: unknown, root = false): value is string {
  return (
    string(value, 1024) &&
    ((root && value === '') ||
      (!!value &&
        !/^(?:\/|\\|[A-Za-z]:|[a-z][a-z0-9+.-]*:)/i.test(value) &&
        !value.includes('\\') &&
        !/[\u0000-\u001f]/.test(value) &&
        !value.split('/').some(part => part === '..' || part === '.' || part === '')))
  )
}
function list<T>(value: unknown, max: number, read: (entry: unknown) => T | null): T[] | null {
  if (!Array.isArray(value) || value.length > max) return null
  const result: T[] = []
  for (const entry of value) {
    const parsed = read(entry)
    if (parsed === null) return null
    result.push(parsed)
  }
  return result
}

/** Reject malformed/newer/oversized metadata whole; never turn a partial diagnostic list into "clean". */
export function sanitizeToolData(value: unknown): ToolResultData | undefined {
  const input = record(value)
  if (!input || input.version !== 1) return undefined
  const data: ToolResultData = { version: 1 }
  if (input.diagnostics !== undefined) {
    const diagnostics = list(input.diagnostics, 1000, (value): ToolDiagnostic | null => {
      const hit = record(value)
      if (
        !hit ||
        !projectPath(hit.path, true) ||
        !(hit.line === null || (number(hit.line) && hit.line > 0)) ||
        typeof hit.severity !== 'string' ||
        !['error', 'warning', 'info'].includes(hit.severity) ||
        !string(hit.message)
      )
        return null
      if (
        (hit.source !== undefined && !string(hit.source)) ||
        (hit.code !== undefined && !string(hit.code))
      )
        return null
      return {
        path: hit.path,
        line: hit.line as number | null,
        severity: hit.severity as ToolDiagnostic['severity'],
        message: hit.message,
        ...(hit.source === undefined ? {} : { source: hit.source as string }),
        ...(hit.code === undefined ? {} : { code: hit.code as string })
      }
    })
    if (!diagnostics) return undefined
    data.diagnostics = diagnostics
  }
  if (input.checks !== undefined) {
    const checks = list(input.checks, 100, (value): ToolCheck | null => {
      const check = record(value)
      if (
        !check ||
        !CHECK_KINDS.includes(check.kind as ToolCheck['kind']) ||
        !CHECK_STATES.includes(check.state as ToolCheck['state'])
      )
        return null
      if (
        (check.message !== undefined && !string(check.message)) ||
        (check.errors !== undefined && !number(check.errors)) ||
        (check.warnings !== undefined && !number(check.warnings))
      )
        return null
      const checkedPaths =
        check.checkedPaths === undefined
          ? undefined
          : list(check.checkedPaths, 1000, value => (projectPath(value, true) ? value : null))
      if (checkedPaths === null) return null
      return {
        kind: check.kind as ToolCheck['kind'],
        state: check.state as ToolCheck['state'],
        ...(check.message === undefined ? {} : { message: check.message as string }),
        ...(checkedPaths === undefined ? {} : { checkedPaths }),
        ...(check.errors === undefined ? {} : { errors: check.errors as number }),
        ...(check.warnings === undefined ? {} : { warnings: check.warnings as number })
      }
    })
    if (!checks) return undefined
    data.checks = checks
  }
  if (input.changedPaths !== undefined) {
    const changedPaths = list(input.changedPaths, 1000, value =>
      projectPath(value) ? value : null
    )
    if (!changedPaths) return undefined
    data.changedPaths = changedPaths
  }
  if (input.revisions !== undefined) {
    const revisions = list(input.revisions, 1000, value => {
      const revision = record(value)
      if (!revision || !projectPath(revision.path)) return null
      const token = (value: unknown) => string(value) || number(value)
      if (
        (revision.before !== undefined && !token(revision.before)) ||
        (revision.after !== undefined && !token(revision.after))
      )
        return null
      return {
        path: revision.path,
        ...(revision.before === undefined ? {} : { before: revision.before as string | number }),
        ...(revision.after === undefined ? {} : { after: revision.after as string | number })
      }
    })
    if (!revisions) return undefined
    data.revisions = revisions
  }
  if (input.completeness !== undefined) {
    const complete = record(input.completeness)
    if (
      !complete ||
      typeof complete.complete !== 'boolean' ||
      (complete.reason !== undefined && !string(complete.reason))
    )
      return undefined
    data.completeness = {
      complete: complete.complete,
      ...(complete.reason === undefined ? {} : { reason: complete.reason as string })
    }
    for (const field of ['returned', 'total', 'offset', 'nextOffset'] as const) {
      if (complete[field] !== undefined) {
        if (!number(complete[field])) return undefined
        data.completeness[field] = complete[field] as number
      }
    }
  }
  if (input.result !== undefined) {
    const result = record(input.result)
    if (
      !result ||
      !string(result.handle, 96) ||
      !/^result_[a-f0-9-]{36}$/.test(result.handle) ||
      !number(result.characters) ||
      !number(result.offset) ||
      (result.nextOffset !== undefined && !number(result.nextOffset))
    )
      return undefined
    data.result = {
      handle: result.handle,
      characters: result.characters,
      offset: result.offset,
      ...(result.nextOffset === undefined ? {} : { nextOffset: result.nextOffset as number })
    }
  }
  if (input.error !== undefined) {
    const error = record(input.error)
    if (
      !error ||
      !string(error.code, 96) ||
      !/^[A-Za-z][A-Za-z0-9_.:-]{0,95}$/.test(error.code) ||
      (error.retryable !== undefined && typeof error.retryable !== 'boolean') ||
      (error.details !== undefined && !string(error.details))
    )
      return undefined
    data.error = {
      code: error.code,
      ...(error.retryable === undefined ? {} : { retryable: error.retryable as boolean }),
      ...(error.details === undefined ? {} : { details: error.details as string })
    }
  }
  return encoder.encode(JSON.stringify(data)).length <= MAX_DATA_BYTES ? data : undefined
}

export function incompleteToolData(
  data: ToolResultData | undefined,
  reason: string
): ToolResultData {
  return { ...data, version: 1, completeness: { ...data?.completeness, complete: false, reason } }
}

function structuredOutput(value: unknown): StructuredToolOutput | undefined {
  const body = record(value)
  if (!body || body.salpResult !== 1 || typeof body.ok !== 'boolean') return undefined
  const data = sanitizeToolData(body.data)
  return { salpResult: 1, ok: body.ok, ...(data ? { data } : {}) }
}

function markedOutput(text: string): { index: number; result: StructuredToolOutput } | undefined {
  const index = text.lastIndexOf(RESULT_TEXT_PREFIX)
  if (index < 0 || (index > 0 && text[index - 1] !== '\n')) return undefined
  const json = text.slice(index + RESULT_TEXT_PREFIX.length)
  if (json.length > 40_000) return undefined
  try {
    const result = structuredOutput(JSON.parse(json))
    return result ? { index, result } : undefined
  } catch {
    return undefined
  }
}

/** Accept both preserved MCP blocks and the flattened text shape permitted by pinned runner SDKs. */
export function readStructuredToolOutput(
  value: unknown,
  content?: unknown
): StructuredToolOutput | undefined {
  const direct = structuredOutput(value)
  if (direct) return direct
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? record(content.at(-1))?.text
        : undefined
  return typeof text === 'string' ? markedOutput(text)?.result : undefined
}

export function readableToolText(content: unknown): string {
  const readable = (text: string) => {
    const metadata = markedOutput(text)
    if (metadata) return text.slice(0, metadata.index).trimEnd()
    const note = text.lastIndexOf('\n') + 1
    return text.startsWith(NOTE_PREFIX, note) ? text.slice(0, note).trimEnd() : text
  }
  if (typeof content === 'string') return readable(content)
  if (!Array.isArray(content)) return ''
  return content
    .flatMap(entry => {
      const block = record(entry)
      const value =
        typeof block?.text === 'string'
          ? block.text
          : typeof block?.content === 'string'
            ? block.content
            : undefined
      if (value === undefined) return []
      const text = readable(value)
      return text ? [text] : []
    })
    .join('\n')
}

/** An image a tool showed the model, kept for the transcript so the user sees what the agent saw. */
export type ToolResultImage = {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  data: string
}
const IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
export const MAX_TOOL_IMAGES = 4
/** Base64 characters across shown images; leaves room for text within the 1 MB native event frame. */
export const MAX_TOOL_IMAGE_CHARS = 800_000

/** Read MCP (`{ data, mimeType }`) and Anthropic (`{ source: { media_type, data } }`) image blocks; oversized ones are dropped. */
export function readToolImages(content: unknown): ToolResultImage[] {
  if (!Array.isArray(content)) return []
  const images: ToolResultImage[] = []
  let budget = MAX_TOOL_IMAGE_CHARS
  for (const entry of content) {
    const block = record(entry)
    if (block?.type !== 'image' || images.length >= MAX_TOOL_IMAGES) continue
    const source = record(block.source)
    const mimeType = source ? source.media_type : block.mimeType
    const data = source ? (source.type === 'base64' ? source.data : undefined) : block.data
    if (
      typeof mimeType !== 'string' ||
      !IMAGE_TYPES.includes(mimeType) ||
      typeof data !== 'string' ||
      data.length > budget ||
      !/^[A-Za-z0-9+/]+=*$/.test(data)
    )
      continue
    budget -= data.length
    images.push({ mimeType: mimeType as ToolResultImage['mimeType'], data })
  }
  return images
}
