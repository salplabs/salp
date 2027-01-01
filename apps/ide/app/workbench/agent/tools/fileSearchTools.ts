import { escapeRegExp } from '@salplabs/json-source'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import type { AgentSearchHit, AgentWorkspace } from '../changes/workspace'
import { captureTextRevision } from './toolSnapshots'
import { isImagePath } from './imageTools'
import { projectPath } from '../projectPaths'
import { done, numberOf, outsideProject, requirePath, textOf } from './toolInput'
import { formatReferences } from './featureTools'

export function matchGlob(pattern: string, path: string): boolean {
  const source = pattern.startsWith('**/') ? pattern : `**/${pattern.replace(/^\//, '')}`
  let expression = ''
  let index = 0
  while (index < source.length) {
    if (source.startsWith('**/', index)) {
      expression += '(?:.*/)?'
      index += 3
      continue
    }
    if (source.startsWith('**', index)) {
      expression += '.*'
      index += 2
      continue
    }
    const char = source[index] ?? ''
    if (char === '*') expression += '[^/]*'
    else if (char === '?') expression += '[^/]'
    else expression += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    index += 1
  }
  return new RegExp(`^${expression}$`).test(path)
}

/** Projects write JSON with either extension, and a search for one means both. */
function jsonGlobs(pattern: string): string[] {
  return pattern.endsWith('.json') ? [pattern, `${pattern}c`] : [pattern]
}

/** The folder a tool looks in, '' for the whole project, or null when it lies outside. */
export function projectFolder(value: string | null): string | null {
  const folder = (value ?? '').trim().replace(/[\\/]+$/, '')
  return folder === '' || folder === '.' ? '' : projectPath(folder)
}

/** Lines Read returns when no limit is given; longer files say where to continue. */
const READ_LINE_LIMIT = 2000
/** Leave room for the header in both the tool's character and broker's encoded-byte budgets. */
const READ_BODY_CHARS = 11_000
const READ_BODY_BYTES = 44_000

function formatRead(
  path: string,
  text: string,
  offset: number | null,
  limit: number | null,
  columnOffset: number
): { text: string; next: number | null; total: number; continuation?: string } {
  if (text.includes('\u0000')) return { text: `${path} is binary.`, next: null, total: 0 }
  const lines = text.split(/\r?\n/)
  const start = Math.min(lines.length || 1, Math.max(1, offset ?? 1))
  let end = Math.min(lines.length, start - 1 + Math.max(1, limit ?? READ_LINE_LIMIT))
  const width = String(Math.max(end, 1)).length
  const shown: string[] = []
  const encoder = new TextEncoder()
  const encodedSize = (value: string) => encoder.encode(JSON.stringify(value)).length
  let size = 0
  let bytes = 0
  let nextColumn: number | null = null
  for (let line = start; line <= end; line++) {
    const raw = lines[line - 1]!.slice(line === start ? columnOffset : 0)
    const prefix = `${String(line).padStart(width, ' ')}|`
    let row = prefix + raw
    if (size + row.length + 1 > READ_BODY_CHARS || bytes + encodedSize(row) > READ_BODY_BYTES) {
      // Prefer whole lines. Split only a line that cannot fit on an otherwise empty page.
      if (shown.length) {
        end = line - 1
        break
      }
      let low = 0
      let high = Math.min(raw.length, READ_BODY_CHARS - prefix.length - 1)
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if (encodedSize(prefix + raw.slice(0, middle)) <= READ_BODY_BYTES) low = middle
        else high = middle - 1
      }
      // Keep a surrogate pair together across pages.
      if (/[\uD800-\uDBFF]/.test(raw[low - 1] ?? '') && /[\uDC00-\uDFFF]/.test(raw[low] ?? ''))
        low--
      row = prefix + raw.slice(0, low)
      nextColumn = columnOffset + low
      end = line
    }
    shown.push(row)
    size += row.length + 1
    bytes += encodedSize(row)
    if (nextColumn !== null) break
  }
  const next = nextColumn !== null ? end : end < lines.length ? end + 1 : null
  const continuation =
    next === null
      ? undefined
      : `Continue with offset ${next}${nextColumn !== null ? ` and column_offset ${nextColumn}` : ''}.`
  if (start === 1 && columnOffset === 0 && next === null)
    return { text: `${path}\n${shown.join('\n')}`, next, total: lines.length }
  return {
    text: `${path} (lines ${start}-${end} of ${lines.length}.${continuation ? ` ${continuation}` : ''})\n${shown.join('\n')}`,
    next,
    total: lines.length,
    continuation
  }
}

/** Bound whole result rows before formatting, so continuation never skips clipped rows. */
function resultPage<T>(
  items: readonly T[],
  input: Record<string, unknown>,
  limit: number,
  format: (page: readonly T[]) => string,
  continuation: string
) {
  const offset = numberOf(input, 'offset') ?? 0
  const page = items.slice(offset, offset + limit)
  let body = page.length || !items.length ? format(page) : 'No results at this offset.'
  while (body.length > 11_000 && page.length > 1) {
    page.pop()
    body = format(page)
  }
  const next = Math.min(items.length, offset + page.length)
  const range = page.length ? `${offset + 1}-${next}` : 'none'
  const more = next < items.length ? ` Next: repeat with offset=${next}. ${continuation}` : ''
  const output =
    offset === 0 && next === items.length
      ? body
      : `${body}\n[Results ${range} of ${items.length}; ${next < items.length ? 'partial' : 'end of results'}.${more}]`
  return { output, offset, next, returned: page.length }
}

function formatSearch(
  hits: readonly AgentSearchHit[],
  mode: string,
  input: Record<string, unknown>,
  limit: number
): string {
  if (!hits.length) return 'No matches.'
  if (mode === 'files_with_matches') {
    return resultPage(
      [...new Set(hits.map(hit => hit.path))],
      input,
      limit,
      page => page.join('\n'),
      'Offsets count unique files.'
    ).output
  }
  if (mode === 'count') {
    const counts = new Map<string, number>()
    for (const hit of hits) counts.set(hit.path, (counts.get(hit.path) ?? 0) + 1)
    return resultPage(
      [...counts],
      input,
      limit,
      page => page.map(([path, count]) => `${path}:${count}`).join('\n'),
      'Counts include every occurrence in each file; offsets count files.'
    ).output
  }
  return resultPage(
    hits,
    input,
    limit,
    page => page.map(hit => `${hit.path}:${hit.line}:${hit.column}: ${hit.preview}`).join('\n'),
    'Offsets count matching occurrences; narrow path or glob if needed.'
  ).output
}

export async function readFile(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const path = requirePath(input)
  if (typeof path !== 'string') return path
  if (isImagePath(path)) return done(`${path} is an image; use ViewImage to look at it.`, false)
  const text = await workspace.readText(path)
  if (text == null)
    return done(`File not found: ${path}`, false, {
      version: 1,
      error: { code: 'FILE_NOT_FOUND', details: path }
    })
  const read = formatRead(
    path,
    text,
    numberOf(input, 'offset'),
    numberOf(input, 'limit'),
    numberOf(input, 'column_offset') ?? 0
  )
  const revision = captureTextRevision(workspace, path, text)
  return done(read.text, true, {
    version: 1,
    ...(revision ? { revisions: [{ path, after: revision }] } : {}),
    ...(read.next
      ? {
          completeness: {
            complete: false,
            total: read.total,
            nextOffset: read.next,
            reason: read.continuation
          }
        }
      : {})
  })
}

export async function globFiles(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const pattern = textOf(input, 'glob')
  if (!pattern?.trim()) return done('glob must be a string.', false)
  const root = projectFolder(textOf(input, 'path'))
  if (root == null) return outsideProject('path')
  const patterns = jsonGlobs(pattern)
  const files = (await workspace.listFiles())
    .map(file => file.replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(file => !root || file === root || file.startsWith(`${root}/`))
    .filter(file => patterns.some(glob => matchGlob(glob, file)))
    .sort()
  if (!files.length) return done('No files matched.')
  const limit = Math.min(200, Math.max(1, numberOf(input, 'limit') ?? 200))
  const { output, next, returned, offset } = resultPage(
    files,
    input,
    limit,
    page => page.join('\n'),
    'Offsets count files.'
  )
  return done(output, true, {
    version: 1,
    completeness: {
      complete: next >= files.length,
      returned,
      total: files.length,
      offset,
      ...(next < files.length ? { nextOffset: next } : {})
    }
  })
}

export async function grepFiles(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const pattern = textOf(input, 'pattern')
  if (!pattern) return done('pattern must be a string.', false)
  const glob = textOf(input, 'glob')
  const scope = projectFolder(textOf(input, 'path'))
  if (scope == null) return outsideProject('path')
  const globs = glob ? jsonGlobs(glob) : []
  const includeGlobs = scope
    ? [scope, `${scope}/**`]
    : globs.map(each => (each.startsWith('**/') ? each : `**/${each.replace(/^\//, '')}`))
  const found = await workspace.search({
    pattern,
    caseSensitive: input.case_insensitive !== true,
    includeGlobs
  })
  const hits = scope
    ? found.filter(
        hit =>
          (hit.path === scope || hit.path.startsWith(`${scope}/`)) &&
          (!glob || globs.some(each => matchGlob(each, hit.path)))
      )
    : found
  const mode = textOf(input, 'output_mode') ?? 'content'
  const limit = numberOf(input, 'head_limit') ?? 50
  if (!['content', 'files_with_matches', 'count'].includes(mode))
    return done('Unknown output_mode. Use content, files_with_matches or count.', false)
  return done(formatSearch(hits, mode, input, Math.min(200, Math.max(1, limit))))
}

export async function findReferences(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const identifier = textOf(input, 'identifier')?.trim()
  if (!identifier) return done('identifier must be a non-empty string.', false)
  const hits = await workspace.search({
    pattern: escapeRegExp(identifier),
    caseSensitive: true,
    includeGlobs: []
  })
  const glob = textOf(input, 'glob')
  const selected = glob ? hits.filter(hit => matchGlob(glob, hit.path)) : hits
  const limit = Math.min(400, Math.max(1, numberOf(input, 'limit') ?? 400))
  return done(
    `Text matches only; this is not a complete semantic reference graph.\n${resultPage(selected, input, limit, page => formatReferences(identifier, page), 'Offsets count matching occurrences; narrow glob if needed.').output}`
  )
}
