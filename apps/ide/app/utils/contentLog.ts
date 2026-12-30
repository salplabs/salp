import type { ProblemDiagnostic } from './problems'

// Bedrock exports use bare clocks or bracketed timestamps. Unknown levels still
// delimit records: they are retained as information, never swallowed by an error.
const LOG_PREFIX = /^\s*(?:\d{2}:\d{2}:\d{2}|\[\d{2}:\d{2}:\d{2}|\[\d{4}-\d{2}-\d{2})/
const PIPE_SEPARATOR = /\s+\|\s+/
const FILE_FIELD = /^[^|\r\n]+\.(?:jsonc?|mcfunction|[jt]s|lang|png|tga)(?::\d+(?::\d+)?)?$/i
const SCOPE_FIELD = /^\w+_definitions$/
const NAMESPACED_FIELD = /^[\w.-]+:[\w./-]+$/
const INDEXED_FIELD = /^[a-z_]+(?:\[\d+\])?$/
const LEADING_LOCATION =
  /^([^\s|]+\.(?:jsonc?|mcfunction|[jt]s|lang|png|tga)(?::\d+(?::\d+)?)?)\s*[-—:]?\s+(.+)$/s
const PROPERTY_PATH = /^\s*->\s*(.*?):\s+(.*)$/s
const ARROW_SEPARATOR = /\s*->\s*/
const PLUGIN_DISCOVERED = /^Plugin Discovered \[([^\]]+)\](.*)$/i
const PLUGIN_DISCOVERED_PREFIX = /^Plugin Discovered \[/i
const STACK_AT_SPLIT = /\s{2,}(?=at\s)/
const SCRIPT_FILE = /(?:^|\/)scripts\/(.+\.[jt]s)$/
const CANDIDATE_PATH =
  /((?:[A-Za-z]:\/|\/)?(?:[\w.@-]+\/)*[\w.@-]+\.(?:jsonc?|mcfunction|[jt]s|lang|png|tga))(?::(\d+)(?::(\d+))?)?/g
const STACK_FRAMES = /(?:^|\n|\s{2,})at\s+([^\n]*?)(?=\s{2,}at\s+|\n|$)|(?:^|\n)[^\n@]*@([^\n]+)/g
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:\//
/** Whitespace other than a plain space; such bodies take the regex split. */
const NON_SPACE_WHITESPACE = /[^\S ]/
/** A superset of what `STACK_FRAMES` can match, to skip the scan cheaply. */
const STACK_HINT = /@|(?:^|\s)at\s/
/** A superset of what `STACK_AT_SPLIT` can match. */
const STACK_AT_HINT = /\s\sat\s/

function isAbsoluteField(field: string): boolean {
  const c0 = field.charCodeAt(0)
  if (
    c0 === 47 ||
    /^%\w+%[\\/]/.test(field) ||
    /^(?:\.\.?[\\/])?(?:development_)?(?:behavior|resource)_packs[\\/]/i.test(field)
  )
    return true
  if (field.length >= 3 && field.charCodeAt(1) === 58) {
    const c2 = field.charCodeAt(2)
    if (c2 === 47 || c2 === 92) {
      return (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122)
    }
  }
  return false
}

function isFileField(field: string): boolean {
  return field.includes('.') && FILE_FIELD.test(field)
}

function isScopeField(field: string): boolean {
  return field.endsWith('_definitions') && SCOPE_FIELD.test(field)
}

function isContextField(field: string): boolean {
  return (
    isFileField(field) ||
    isAbsoluteField(field) ||
    isScopeField(field) ||
    NAMESPACED_FIELD.test(field) ||
    INDEXED_FIELD.test(field)
  )
}

type ParsedHeader = {
  category: string
  level: string
  body: string
  timestamp?: string
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57
}

function isSpace(code: number): boolean {
  return code === 32 || code === 9
}

/** Fast bracket-based parser for Bedrock log headers. */
function parseLogHeader(line: string): ParsedHeader | null {
  const len = line.length
  let pos = 0
  while (pos < len && isSpace(line.charCodeAt(pos))) pos++
  if (pos >= len) return null

  // The Dedicated Server puts the level inside the timestamp bracket.
  if (line.startsWith('[20')) {
    const server =
      /^\[([\d-]+ [\d:.,]+)\s+(ERROR|WARN(?:ING)?|INFO|DEBUG)\]\s*\[([^\]]+)\]\s*-?\s*(.*)$/i.exec(
        line
      )
    if (server)
      return {
        timestamp: server[1],
        level: server[2]!.toLowerCase(),
        category: server[3]!,
        body: server[4]!
      }
  }
  let timestamp: string | undefined
  const c0 = line.charCodeAt(pos)
  if (isDigit(c0)) {
    // Expect HH:MM:SS([.,]digits)?
    if (
      pos + 8 <= len &&
      isDigit(line.charCodeAt(pos + 1)) &&
      line.charCodeAt(pos + 2) === 58 &&
      isDigit(line.charCodeAt(pos + 3)) &&
      isDigit(line.charCodeAt(pos + 4)) &&
      line.charCodeAt(pos + 5) === 58 &&
      isDigit(line.charCodeAt(pos + 6)) &&
      isDigit(line.charCodeAt(pos + 7))
    ) {
      let tsEnd = pos + 8
      if (tsEnd < len && (line.charCodeAt(tsEnd) === 46 || line.charCodeAt(tsEnd) === 44)) {
        const fracStart = tsEnd + 1
        let fracEnd = fracStart
        while (fracEnd < len && isDigit(line.charCodeAt(fracEnd))) fracEnd++
        if (fracEnd > fracStart) tsEnd = fracEnd
      }
      timestamp = line.slice(pos, tsEnd)
      pos = tsEnd
      while (pos < len && isSpace(line.charCodeAt(pos))) pos++
    } else {
      return null
    }
  }

  if (pos >= len || line.charCodeAt(pos) !== 91) return null
  const firstClose = line.indexOf(']', pos + 1)
  if (firstClose <= pos + 1) return null

  let secondOpen = firstClose + 1
  while (secondOpen < len && isSpace(line.charCodeAt(secondOpen))) secondOpen++
  if (secondOpen >= len || line.charCodeAt(secondOpen) !== 91) return null
  const secondClose = line.indexOf(']', secondOpen + 1)
  if (secondClose <= secondOpen + 1) return null

  // If no timestamp yet and a third `[...]` immediately follows, the first bracket is the timestamp.
  let catStart = pos + 1
  let catEnd = firstClose
  let lvlStart = secondOpen + 1
  let lvlEnd = secondClose
  let bodyPos = secondClose + 1
  if (timestamp === undefined) {
    let thirdOpen = secondClose + 1
    while (thirdOpen < len && isSpace(line.charCodeAt(thirdOpen))) thirdOpen++
    if (thirdOpen < len && line.charCodeAt(thirdOpen) === 91) {
      const thirdClose = line.indexOf(']', thirdOpen + 1)
      if (thirdClose > thirdOpen + 1) {
        timestamp = line.slice(pos + 1, firstClose)
        catStart = secondOpen + 1
        catEnd = secondClose
        lvlStart = thirdOpen + 1
        lvlEnd = thirdClose
        bodyPos = thirdClose + 1
      }
    }
  }

  while (bodyPos < len && isSpace(line.charCodeAt(bodyPos))) bodyPos++
  if (bodyPos < len && (line.charCodeAt(bodyPos) === 45 || line.charCodeAt(bodyPos) === 58)) {
    bodyPos++
    while (bodyPos < len && isSpace(line.charCodeAt(bodyPos))) bodyPos++
  }

  return {
    category: line.slice(catStart, catEnd).trim(),
    level: line.slice(lvlStart, lvlEnd).trim().toLowerCase(),
    body: line.slice(bodyPos),
    timestamp
  }
}

type LogEntry = {
  category: string
  level: string
  body: string
  raw: string
  timestamp?: string
  incomplete?: boolean
  unrecognized?: boolean
  /** Character offset of the record's first line in the parsed text. */
  start: number
}

/**
 * Every nonblank record is retained; incomplete live writes stay informational.
 * Findings whose latest occurrence starts before `boundary` (a character offset,
 * e.g. where the log ended when the last build finished) are marked stale.
 */
export function parseContentLog(
  text: string,
  files: readonly string[],
  projectRoot = '',
  complete = false,
  boundary = 0,
  sources?: ReadonlyMap<string, string | null>,
  otherPacks?: Map<string, ProblemDiagnostic[]>
): Map<string, ProblemDiagnostic[]> {
  // Keep the original line endings for Copy Raw Log Entry, including export blanks.
  const bom = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const length = text.length
  const entries: LogEntry[] = []
  let current: LogEntry | undefined
  let position = bom
  let nextLf = text.indexOf('\n', bom)
  let nextCr = text.indexOf('\r', bom)
  while (position < length) {
    const start = position
    if (nextLf >= 0 && nextLf < start) nextLf = text.indexOf('\n', start)
    if (nextCr >= 0 && nextCr < start) nextCr = text.indexOf('\r', start)
    const lf = nextLf
    const cr = nextCr
    let lineEnd: number
    let nextPos: number
    if (lf < 0 && cr < 0) {
      lineEnd = length
      nextPos = length
    } else if (cr >= 0 && (lf < 0 || cr < lf)) {
      lineEnd = cr
      nextPos = cr + 1 === lf ? cr + 2 : cr + 1
    } else {
      lineEnd = lf
      nextPos = lf + 1
    }
    const hasEnding = nextPos > lineEnd
    const line = text.slice(start, lineEnd)
    const raw = hasEnding ? text.slice(start, nextPos) : line
    position = nextPos
    if (!raw) break
    if (!complete && !hasEnding && line) {
      entries.push({
        category: 'Pending',
        level: 'pending',
        body: line,
        raw,
        incomplete: true,
        start
      })
      break
    }
    const header = parseLogHeader(line)
    if (header) {
      current = {
        category: header.category,
        level: header.level,
        body: header.body,
        raw,
        timestamp: header.timestamp,
        start
      }
      entries.push(current)
    } else if (line.trim() && (!current || LOG_PREFIX.test(line))) {
      current = {
        category: 'Unrecognized',
        level: 'unknown',
        body: line,
        raw,
        unrecognized: true,
        start
      }
      entries.push(current)
    } else if (current) {
      current.raw += raw
      current.body += `\n${line}`
    }
  }

  const resolve = createLocationResolver(files, projectRoot)
  const result = new Map<string, ProblemDiagnostic[]>()
  const seen = new Map<string, number>()
  const diagnostics: ProblemDiagnostic[] = []
  const latestStarts: number[] = []
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!
    // Context identifies different objects with the same error. Because
    // `resolve(entry.body)` depends solely on `entry.body`, entries sharing
    // `(category, level, incomplete, body)` resolve to the same path and can be
    // deduplicated before resolving locations or constructing diagnostics.
    const key = `${entry.category.length}:${entry.category}|${entry.level.length}:${entry.level}|${entry.incomplete ? '1' : '0'}|${entry.body}`
    const existingIndex = seen.get(key)
    if (existingIndex !== undefined) {
      const existing = diagnostics[existingIndex]!
      existing.occurrences = (existing.occurrences ?? 1) + 1
      existing.raw = (existing.raw ?? '') + entry.raw
      existing.lastTimestamp = entry.timestamp
      latestStarts[existingIndex] = entry.start
      continue
    }
    const presentation = describeEntry(entry)
    const folder = presentation.packFolder
    const source = folder ? sources?.get(folder) : undefined
    const foreign = source === null
    // An explicit folder takes precedence over any relative path elsewhere
    // in the message. An unresolved folder stays visible at runtime level.
    const location = folder
      ? typeof source === 'string' && presentation.file
        ? resolve(presentation.file, source)
        : null
      : resolve(entry.body)
    const path = foreign && otherPacks ? folder! : (location?.path ?? '')
    const severity =
      entry.incomplete || !entry.body.trim() || entry.unrecognized
        ? 3
        : entry.level === 'error'
          ? 1
          : entry.level === 'warning' || entry.level === 'warn'
            ? 2
            : entry.level === 'verbose' || entry.level === 'debug' || entry.level === 'trace'
              ? 4
              : 3
    const diagnostic: ProblemDiagnostic = {
      provider: 'minecraft',
      severity,
      source: `Minecraft · ${entry.category}`,
      message: presentation.message,
      summary: problemSummary(presentation.message),
      context: presentation.context,
      packFolder: folder,
      logLevel: entry.level,
      firstTimestamp: entry.timestamp,
      lastTimestamp: entry.timestamp,
      raw: entry.raw,
      occurrences: 1,
      ...(location?.line
        ? {
            range: {
              start: { line: location.line - 1, character: (location.column ?? 1) - 1 },
              end: { line: location.line - 1, character: (location.column ?? 1) - 1 }
            }
          }
        : {})
    }
    const target = foreign && otherPacks ? otherPacks : result
    let items = target.get(path)
    if (!items) {
      items = []
      target.set(path, items)
    }
    items.push(diagnostic)
    const diagnosticIndex = diagnostics.length
    diagnostics.push(diagnostic)
    latestStarts.push(entry.start)
    seen.set(key, diagnosticIndex)
  }
  // Findings Minecraft has not repeated since the boundary may be fixed. It may
  // simply not have reloaded yet, so they stay listed, but marked.
  if (boundary > 0) {
    for (let index = 0; index < diagnostics.length; index++) {
      if (latestStarts[index]! < boundary) diagnostics[index]!.stale = true
    }
  }
  return result
}

function splitFolder(field: string) {
  const path = field.replaceAll('\\', '/').replace(/\/+$/, '')
  const match = /^(.*?\b(?:development_)?(?:behavior|resource)_packs\/[^/]+)\/(.+)$/i.exec(path)
  if (match) return { folder: match[1]!, file: match[2] }
  return { folder: isFileField(path) ? undefined : path, file: undefined }
}

/** Ask the native service about each distinct folder once, never on web imports. */
export function contentLogFolders(text: string) {
  const folders = new Set<string>()
  for (const line of text.replace(/^\uFEFF/, '').split(/[\r\n]/)) {
    if (!line.includes('|')) continue
    const header = parseLogHeader(line)
    if (!header) continue
    const { packFolder } = describeEntry({ ...header, raw: line, start: 0 })
    if (packFolder) folders.add(packFolder)
  }
  return folders
}

/** Strip only recognized location/context envelopes; the original stays in raw. */
function describeEntry(entry: LogEntry): {
  message: string
  context?: string
  packFolder?: string
  file?: string
} {
  if (entry.incomplete)
    return { message: 'Minecraft log entry is still being written.', context: entry.body.trim() }
  const trimmedBody = entry.body.trim()
  if (!trimmedBody)
    return {
      message: `Incomplete ${entry.level} log entry: no message was recorded.`,
      context: entry.category
    }
  if (entry.unrecognized) return { message: trimmedBody, context: 'Unrecognized log format' }
  // Script output is arbitrary text, including inline and multiline stacks.
  // Location-envelope cleanup must never interpret or rewrite its frames.
  if (
    entry.category.length === 9 &&
    entry.category.toLowerCase() === 'scripting' &&
    !PLUGIN_DISCOVERED_PREFIX.test(entry.body)
  ) {
    return { message: trimmedBody }
  }

  let body = trimmedBody
  let packFolder: string | undefined
  let file: string | undefined
  const context: string[] = []
  if (entry.body.includes('|')) {
    const rawParts =
      entry.body.includes(' | ') &&
      !NON_SPACE_WHITESPACE.test(entry.body) &&
      !entry.body.includes('  |') &&
      !entry.body.includes('|  ')
        ? entry.body.split(' | ')
        : entry.body.split(PIPE_SEPARATOR)
    if (rawParts.length > 1) {
      const parts = new Array<string>(rawParts.length)
      for (let index = 0; index < rawParts.length; index++) parts[index] = rawParts[index]!.trim()
      // A display name can precede the scope. It is not a pack identity.
      const start =
        isScopeField(parts[1] ?? '') ||
        (!isScopeField(parts[0]!) && !isAbsoluteField(parts[0]!) && isAbsoluteField(parts[1] ?? ''))
          ? 1
          : 0
      const first = parts[start]!
      // A plain scripted message can itself contain pipes. Only split a recognized
      // Bedrock location envelope, and preserve pipes once the human message starts.
      if (isFileField(first) || isAbsoluteField(first) || isScopeField(first)) {
        let boundary = -1
        for (let index = start + 1; index < parts.length; index++) {
          if (!isContextField(parts[index]!)) {
            boundary = index
            break
          }
        }
        const messageStart = boundary > 0 ? boundary : parts.length - 1
        body =
          messageStart === parts.length - 1
            ? parts[messageStart]!
            : parts.slice(messageStart).join(' | ')
        for (let index = start; index < messageStart; index++) {
          const field = parts[index]!
          if (isAbsoluteField(field)) {
            const location = splitFolder(field)
            packFolder ??= location.folder
            file ??= location.file
          } else if (!isScopeField(field)) {
            if (isFileField(field)) file ??= field
            context.push(field)
          }
        }
      }
    }
  }
  let message = body
  const firstWhitespace = message.search(/\s/)
  if (firstWhitespace > 0 && message.lastIndexOf('.', firstWhitespace) > 0) {
    const leadingLocation = LEADING_LOCATION.exec(message)
    if (leadingLocation) {
      const rawLoc = leadingLocation[1]!
      const normalized = rawLoc.includes('\\') ? rawLoc.replace(/\\/g, '/') : rawLoc
      const slash = normalized.lastIndexOf('/')
      context.push(slash >= 0 ? normalized.slice(slash + 1) : normalized)
      message = leadingLocation[2]!
    }
  }
  if (message.includes('->')) {
    const property = PROPERTY_PATH.exec(message)
    if (property) {
      context.push(property[1]!.split(ARROW_SEPARATOR).join(' → '))
      message = property[2]!
    }
  }
  if (message.length >= 18 && (message.charCodeAt(0) === 80 || message.charCodeAt(0) === 112)) {
    const discovery = PLUGIN_DISCOVERED.exec(message)
    if (discovery) {
      message = `Plugin discovered: ${discovery[1]}`
      const extra = discovery[2]?.trim()
      if (extra) context.push(extra)
    }
  }
  let contextText: string | undefined
  if (context.length === 1) {
    contextText = context[0] || undefined
  } else if (context.length > 1) {
    contextText = [...new Set(context)].join(' · ') || undefined
  }
  return { message: message.trim(), context: contextText, packFolder, file }
}

/** A compact row label only; details and clipboard actions use the full message. */
function problemSummary(message: string): string {
  const newline = message.indexOf('\n')
  const firstLine = newline >= 0 ? message.slice(0, newline) : message
  if (STACK_AT_HINT.test(firstLine)) {
    const split = firstLine.split(STACK_AT_SPLIT)
    return split[0]!.trim()
  }
  return firstLine.trim()
}

const PACK_PATH =
  /^((?:entities|entity|models|animations|animation_controllers|render_controllers|particles|textures|functions|texts|items|blocks|recipes)\/.+)$/
const PACK_SUFFIX =
  /(?:^|\/)((?:entities|entity|models|animations|animation_controllers|render_controllers|particles|textures|functions|texts|items|blocks|recipes)\/.+)$/

function createLocationResolver(files: readonly string[], projectRoot: string) {
  const exact = new Set(files)
  const relative = new Map<string, string | null>()
  const scripts = new Map<string, string | null>()
  for (let index = 0; index < files.length; index++) {
    const file = files[index]!
    const suffix = PACK_SUFFIX.exec(file)?.[1]
    if (suffix) relative.set(suffix, relative.has(suffix) ? null : file)
    // Minecraft frames are relative to the pack's scripts directory, e.g.
    // `salp/blocks.js`. Resolve only unique, existing authored JS/TS files.
    if (file.includes('scripts/')) {
      const script = SCRIPT_FILE.exec(file)?.[1]
      if (script) {
        scripts.set(script, scripts.has(script) ? null : file)
        const prefixed = `scripts/${script}`
        scripts.set(prefixed, scripts.has(prefixed) ? null : file)
      }
    }
  }
  const root = projectRoot.replace(/\\/g, '/').replace(/\/$/, '')
  const rootPrefix = root ? `${root}/` : ''
  const resolve = (message: string, stackFrame = false) => {
    if (!message.includes('.')) return null
    if (!stackFrame && !rootPrefix && !message.includes('\\')) {
      const pipe = message.indexOf(' | ')
      if (pipe > 0) {
        const candidate = message.slice(0, pipe).trim()
        if (exact.has(candidate)) {
          return { path: candidate, line: undefined, column: undefined }
        }
      }
    }
    let normalized = message.includes('\\') ? message.replace(/\\/g, '/') : message
    if (rootPrefix && normalized.includes(rootPrefix)) {
      normalized = normalized.replaceAll(rootPrefix, '')
    }
    CANDIDATE_PATH.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = CANDIDATE_PATH.exec(normalized)) !== null) {
      const path = match[1]!
      if (path.charCodeAt(0) === 47 || WINDOWS_DRIVE_PREFIX.test(path)) continue
      // Named or absolute paths for other packs must not borrow our assets.
      const resolved = exact.has(path)
        ? path
        : stackFrame && scripts.has(path)
          ? scripts.get(path)
          : PACK_PATH.test(path)
            ? relative.get(path)
            : null
      if (resolved) {
        const line = match[2] ? Number(match[2]) : Number.NaN
        const column = match[3] ? Number(match[3]) : Number.NaN
        if (stackFrame && (!Number.isSafeInteger(line) || line <= 0)) continue
        return {
          path: resolved,
          line: Number.isSafeInteger(line) && line > 0 ? line : undefined,
          column: Number.isSafeInteger(column) && column > 0 ? column : undefined
        }
      }
    }
    return null
  }
  return (message: string, source?: string) => {
    if (source !== undefined) {
      // Only an exact file under this pack can match, even for a root pack.
      const file = message.replaceAll('\\', '/')
      const position = /:(\d+)(?::(\d+))?$/.exec(file)
      const path = [source, file.slice(0, position?.index)].filter(Boolean).join('/')
      if (!exact.has(path)) return null
      const line = Number(position?.[1])
      const column = Number(position?.[2])
      return {
        path,
        line: Number.isSafeInteger(line) && line > 0 ? line : undefined,
        column: Number.isSafeInteger(column) && column > 0 ? column : undefined
      }
    }
    // Prefer a resolvable frame to file names merely mentioned in the error.
    // Support both V8/Bedrock `at fn (path:line)` and QuickJS `fn@path:line`.
    if (STACK_HINT.test(message)) {
      STACK_FRAMES.lastIndex = 0
      let frame: RegExpExecArray | null
      while ((frame = STACK_FRAMES.exec(message)) !== null) {
        const location = resolve(frame[1] ?? frame[2]!, true)
        if (location) return location
      }
    }
    return resolve(message)
  }
}

/** Resolve explicit paths only. Ambiguous or missing files remain project-level. */
export function resolveContentLocation(
  message: string,
  files: readonly string[],
  projectRoot: string
) {
  if (
    message.includes('|') &&
    describeEntry({ category: '', level: '', raw: message, body: message, start: 0 }).packFolder
  )
    return null
  return createLocationResolver(files, projectRoot)(message)
}
