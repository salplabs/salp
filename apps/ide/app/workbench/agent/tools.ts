import { validateTextureToolInput } from '@salpland/agent-host/textureContracts'
import { captureTextRevision, compactToolOutput, readToolResult } from './toolSnapshots'
import { validateStructureToolInput } from '@salpland/agent-host/structureContracts'
import { executeInspectionTool } from './inspectionTools'

import type { ToolResultData } from '@salpland/agent-host/toolResults'
import type { ToolResult } from '@salpland/agent-host/toolBroker'

import { inspectModel, viewModel, previewParticle } from './visualTools'
import { editStructure, inspectStructure, viewStructure } from './structureTools'

import { executeSemanticTool } from './semanticTools'

import {
  capabilityReport,
  toolAvailability,
  unavailableToolResult
} from '@salpland/agent-host/capabilities'

import { editVisualSource } from './modelCommands'
import { AuthoredPlanConflict } from '@salpland/ide-core/workspace'
import { errorMessage } from '@salpland/agent-host/protocol'
import { IDE_TOOLS } from '@salpland/agent-host/tools'
import {
  describePlan,
  describeFeatureBases,
  describeFeatureInspection,
  describeFeatureIssues,
  describeFeatureKinds,
  formatReferences,
  unsavedMessage,
  type AgentFeatureHost
} from './featureTools'
import { parseJsonc } from './jsonc'
import { plural } from '~/shared/featurePlanning'
import { isProjectInternalPath } from '@salpland/ide-runtime/protocol'
import { parseVanillaResourcePath } from '@salpland/ide-runtime/vanilla-resource'
import { isBinaryFile, projectPath } from './projectPaths'
import { viewImage, isImagePath } from './imageTools'
import {
  createModelTexture,
  editTexture,
  textureLayout,
  textureReferences,
  viewTexture
} from './textureTools'
import {
  formatKnowledge,
  formatSchema,
  pointerSegments,
  toPointer,
  type AgentKnowledgeHost
} from './knowledgeTools'
import { schemaLookupContext } from './schemaContext'
import { applyAgentEdits, applyExactEdit } from './batchEdits'
import { escapeRegExp } from '@salpland/json-source'
import { verifyAgentChanges, verifyChangesTool } from './verification'

import type { AgentDiagnostic, AgentSearchHit, AgentWorkspace } from './workspace'

export { AGENT_TOOLS, MUTATING_TOOLS } from '@salpland/agent-host/tools'
export { applyExactEdit }
export { scopeAgentWorkspace, type AgentDiagnostic, type AgentWorkspace } from './workspace'

export { projectPath } from './projectPaths'

/** Cursor-shaped tools, answered by the open Salp project instead of the CLI's sandbox. */
export const OUTPUT_LIMIT = 80_000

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
function projectFolder(value: string | null): string | null {
  const folder = (value ?? '').trim().replace(/[\\/]+$/, '')
  return folder === '' || folder === '.' ? '' : projectPath(folder)
}

export type ToolOutput = ToolResult

function done(output: string, ok = true, data?: ToolResultData): ToolOutput {
  return { ok, output, ...(data ? { data } : {}) }
}

function textOf(input: Record<string, unknown>, key: string): string | null {
  const value = input[key]
  return typeof value === 'string' ? value : null
}

function numberOf(input: Record<string, unknown>, key: string): number | null {
  const value = input[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(0, Math.floor(value))
}

function outsideProject(key: string): ToolOutput {
  return done(`${key} must stay inside the project.`, false, {
    version: 1,
    error: { code: 'PATH_OUTSIDE_PROJECT', details: key }
  })
}

function requirePath(input: Record<string, unknown>, key = 'path'): string | ToolOutput {
  const raw = textOf(input, key)
  if (raw == null)
    return done(`${key} must be a string.`, false, {
      version: 1,
      error: { code: 'INVALID_ARGUMENT', details: key }
    })
  const path = projectPath(raw)
  return path ?? outsideProject(key)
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

function formatDiagnostics(
  hits: readonly AgentDiagnostic[],
  paths: readonly string[] | undefined
): string {
  const selected = !paths?.length
    ? hits
    : hits.filter(hit => paths.some(path => hit.path === path || hit.path.startsWith(`${path}/`)))
  if (!selected.length) return 'No diagnostics.'
  const shown = selected.slice(0, 80)
  const lines = shown.map(hit => {
    const at = hit.line ? `:${hit.line}` : ''
    const source = hit.source ? ` [${hit.source}]` : ''
    return `${hit.path}${at} ${hit.severity}${source}: ${hit.message}`
  })
  if (selected.length > shown.length) lines.push(`…${selected.length - shown.length} more`)
  return lines.join('\n')
}

async function run(work: () => Promise<ToolOutput> | ToolOutput): Promise<ToolOutput> {
  try {
    return await work()
  } catch (error) {
    return done(errorMessage(error), false, {
      version: 1,
      error: {
        code: error instanceof AuthoredPlanConflict ? 'CONFLICT' : 'TOOL_FAILED',
        details: errorMessage(error)
      }
    })
  }
}

/** Run one registered tool through the canonical project workspace and its write guards. */
export function executeIdeTool(
  workspace: AgentWorkspace,
  name: string,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const spec = IDE_TOOLS.find(tool => tool.name === name)
  if (!spec)
    return Promise.resolve(
      done(`Unknown tool ${name}.`, false, { version: 1, error: { code: 'UNKNOWN_TOOL' } })
    )
  const invalid = validateTextureToolInput(name, input) ?? validateStructureToolInput(name, input)
  if (invalid) return Promise.resolve(done(`${invalid} Nothing was read or written.`, false))
  return run(async () => {
    const capabilities = workspace.capabilities ? await workspace.capabilities() : undefined
    const availability = toolAvailability(spec, capabilities, input)
    if (capabilities && availability.state !== 'ready')
      return unavailableToolResult(name, availability)
    if (name === 'GetCapabilities') return done(JSON.stringify(capabilityReport(capabilities)))
    if (name === 'ListFeatures' && capabilities && workspace.features) {
      const features = workspace.features
      return dispatch(
        {
          ...workspace,
          features: {
            ...features,
            kinds: () =>
              features.kinds().filter(kind => capabilities.features.ids.includes(kind.id))
          }
        },
        name,
        input
      )
    }
    return dispatch(workspace, name, input)
  }).then(result => (name === 'ReadToolResult' ? result : compactToolOutput(workspace, result)))
}

async function dispatch(
  workspace: AgentWorkspace,
  name: string,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  switch (name) {
    case 'ReadToolResult':
      return readToolResult(workspace, input)
    case 'InspectFeature':
    case 'FindSymbolReferences':
      return executeInspectionTool(workspace.inspection, name, input)

    case 'ApplyEdits':
      return applyAgentEdits(workspace, input)
    case 'VerifyChanges':
      return verifyChangesTool(workspace, input)

    case 'PlanRename':
    case 'ListCodeActions':
    case 'ApplySemanticPlan':
      return executeSemanticTool(workspace.semantic, name, input, async paths => {
        const { ok, output, data } = await verifyAgentChanges(workspace, paths)
        return {
          ok,
          output: `Applied semantic plan to ${paths.length} file(s).\n${output}`,
          data
        }
      })
    case 'Read':
      return readFile(workspace, input)
    case 'ViewImage':
      return viewImage(workspace, input)
    case 'ListDirectory': {
      const path = projectFolder(textOf(input, 'path'))
      if (path == null) return outsideProject('path')
      const entries = [...(await workspace.listDirectory(path))].filter(
        entry =>
          entry.name.toLowerCase() !== '.git' &&
          !isProjectInternalPath(`${path ? `${path}/` : ''}${entry.name}`.toLowerCase())
      )
      entries.sort((a, b) =>
        a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1
      )
      const lines = entries
        .slice(0, 300)
        .map(
          entry => `${path ? `${path}/` : ''}${entry.name}${entry.kind === 'directory' ? '/' : ''}`
        )
      if (entries.length > 300) lines.push(`…${entries.length - 300} more entries`)
      return done(lines.join('\n') || 'Directory is empty.')
    }
    case 'Glob':
      return globFiles(workspace, input)
    case 'Grep':
      return grepFiles(workspace, input)
    case 'EditModel':
      return editVisualSource(workspace, input, 'model', executeIdeTool)
    case 'EditAnimation':
      return editVisualSource(workspace, input, 'animation', executeIdeTool)
    case 'EditParticle':
      return editVisualSource(workspace, input, 'particle', executeIdeTool)
    case 'StrReplace':
      return replaceText(workspace, input)
    case 'Write':
      return writeFile(workspace, input)
    case 'Delete':
      return deleteFile(workspace, input)
    case 'GenerateUUID': {
      const count = input.count ?? 1
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 32)
        return done('count must be an integer from 1 to 32.', false)
      return done(Array.from({ length: count }, () => crypto.randomUUID()).join('\n'))
    }
    case 'ListFeatures':
      return listFeatures(workspace, input)
    case 'CreateFeature':
      return createFeature(workspace, input)
    case 'FindReferences':
      return findReferences(workspace, input)
    case 'LookupSchema':
      return lookupSchema(workspace, input)
    case 'BedrockDocs':
      return bedrockDocs(workspace, input)
    case 'VanillaExample':
      return vanillaExample(workspace, input)
    case 'InspectModel':
      return inspectModel(workspace, input)
    case 'ViewModel':
      return viewModel(workspace, input)
    case 'PreviewParticle':
      return previewParticle(workspace, input)
    case 'ViewTexture':
      return viewTexture(workspace, input)
    case 'EditTexture':
      return editTexture(workspace, input)
    case 'TextureLayout':
      return textureLayout(workspace, input)
    case 'CreateModelTexture':
      return createModelTexture(workspace, input)
    case 'TextureReferences':
      return textureReferences(workspace, input)
    case 'InspectStructure':
      return inspectStructure(workspace, input)
    case 'EditStructure':
      return editStructure(workspace, input)
    case 'ViewStructure':
      return viewStructure(workspace, input)
    case 'ReadLints':
      return readLints(workspace, input)
    case 'Build':
      return done(await workspace.build(), true, {
        version: 1,
        checks: [{ kind: 'build', state: 'passed' }]
      })
    case 'DraftFolder':
      return workspace.shellFolder
        ? done(
            `${await workspace.shellFolder()}\nRun commands in this folder. What they change there becomes part of your changes.`
          )
        : done('Commands cannot run in this project.', false)
    case 'GitStatus':
      return done(await workspace.gitStatus())
    case 'GitDiff':
      return gitDiff(workspace, input)
    default:
      return done(`Unknown tool ${name}.`, false)
  }
}

async function readFile(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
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

async function globFiles(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  // glob_pattern and target_directory are the names earlier sessions used.
  const pattern = textOf(input, 'glob') ?? textOf(input, 'glob_pattern')
  if (!pattern?.trim()) return done('glob must be a string.', false)
  const root = projectFolder(textOf(input, 'path') ?? textOf(input, 'target_directory'))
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

async function grepFiles(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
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

async function replaceText(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const path = requirePath(input)
  if (typeof path !== 'string') return path
  if (isBinaryFile(path)) return done(`${path} is binary. StrReplace only edits text files.`, false)
  const oldString = textOf(input, 'old_string')
  const newString = textOf(input, 'new_string')
  if (oldString == null || newString == null)
    return done('old_string and new_string must be strings.', false)
  const current = await workspace.readText(path)
  if (current == null) return done(`File not found: ${path}`, false)
  if (current.includes('\u0000')) return done(`${path} is binary.`, false)
  const edited = applyExactEdit(current, oldString, newString, input.replace_all === true)
  if (!edited.ok) return done(edited.message, false)
  await workspace.writeText(path, edited.text, { source: current })
  return withDiagnostics(workspace, [path], `Updated ${path}`)
}

async function writeFile(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const path = requirePath(input)
  if (typeof path !== 'string') return path
  if (isBinaryFile(path))
    return done(
      `${path} is binary. Write only accepts text. Use EditTexture with create to make a PNG.`,
      false
    )
  const contents = textOf(input, 'contents')
  if (contents == null) return done('contents must be a string.', false)
  await workspace.writeText(path, contents)
  return withDiagnostics(workspace, [path], `Wrote ${path}`)
}

async function deleteFile(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const path = requirePath(input)
  if (typeof path !== 'string') return path
  await workspace.remove(path)
  return done(`Deleted ${path}`, true, {
    version: 1,
    changedPaths: [path],
    checks: [
      {
        kind: 'text',
        state: 'not_run',
        message: 'Dependent references were not checked after deletion.'
      }
    ]
  })
}

async function readLints(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const raw = input.paths
  const paths = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string').map(projectPath)
    : undefined
  if (paths?.some(path => !path)) return done('paths must stay inside the project.', false)
  const scope = paths?.filter((path): path is string => !!path)
  const hits = (await workspace.diagnostics()).filter(
    hit => !scope || scope.some(path => hit.path === path || hit.path.startsWith(`${path}/`))
  )
  return done(formatDiagnostics(hits, undefined), true, diagnosticData(hits, scope))
}

async function gitDiff(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const raw = textOf(input, 'path')
  if (raw == null) return done(await workspace.gitDiff())
  const path = projectPath(raw)
  if (!path) return done('path must stay inside the project.', false)
  return done(await workspace.gitDiff(path))
}

/** How long a write waits for its diagnostics before answering without them. */
const WRITE_DIAGNOSTICS_TIMEOUT = 8_000

const DIAGNOSABLE = /\.(?:json|jsonc|lang|mcfunction|molang|[jt]s)$/i

/** Append the touched files' diagnostics so the model fixes its own mistakes in the same step. */
function diagnosticData(
  hits: readonly AgentDiagnostic[],
  paths?: readonly string[]
): ToolResultData {
  const errors = hits.filter(hit => hit.severity === 'error').length
  const warnings = hits.filter(hit => hit.severity === 'warning').length
  return {
    version: 1,
    diagnostics: [...hits],
    checks: [
      {
        kind: 'text',
        state: errors || warnings ? 'issues' : 'passed',
        errors,
        warnings,
        ...(paths ? { checkedPaths: [...paths] } : {})
      }
    ]
  }
}

async function withDiagnostics(
  workspace: AgentWorkspace,
  paths: readonly string[],
  message: string
): Promise<ToolOutput> {
  const checked = paths.filter(path => DIAGNOSABLE.test(path))
  const data: ToolResultData = { version: 1, changedPaths: [...paths] }
  if (!checked.length)
    return done(message, true, {
      ...data,
      checks: [
        {
          kind: 'text',
          state: 'not_run',
          message: 'These file types do not have text diagnostics.'
        }
      ]
    })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), WRITE_DIAGNOSTICS_TIMEOUT)
  })
  try {
    // A draft answers with the check that came with the edit, dependents included.
    const attributed = !!workspace.introduced
    const hits = await Promise.race([workspace.introduced?.() ?? workspace.diagnostics(), timeout])
    if (!hits)
      return done(
        `${message}\nDiagnostics are still running; call ReadLints before finishing.`,
        true,
        { ...data, checks: [{ kind: 'text', state: 'pending', checkedPaths: checked }] }
      )
    const relevant = attributed ? hits : hits.filter(hit => checked.includes(hit.path))
    return done(
      relevant.length
        ? `${message}\n${attributed ? 'New problems' : 'Diagnostics'}:\n${formatDiagnostics(relevant, undefined)}`
        : `${message}\n${attributed ? 'No new problems.' : 'Diagnostics: clean.'}`,
      true,
      { ...diagnosticData(relevant, checked), changedPaths: [...paths] }
    )
  } catch (error) {
    return done(`${message}\nDiagnostics unavailable: ${errorMessage(error)}`, true, {
      ...data,
      checks: [
        { kind: 'text', state: 'unavailable', message: errorMessage(error), checkedPaths: checked }
      ]
    })
  } finally {
    clearTimeout(timer)
  }
}

const FEATURE_SOURCES = ['vanilla', 'project', 'template'] as const
type AgentFeatureSource = (typeof FEATURE_SOURCES)[number]

type FeatureInput =
  | { error: string }
  | {
      features: AgentFeatureHost
      kind: ReturnType<AgentFeatureHost['kinds']>[number] | undefined
      source: AgentFeatureSource
      path: string | null
    }

async function featureInput(
  workspace: AgentWorkspace,
  input: Record<string, unknown>,
  allowed: readonly string[]
): Promise<FeatureInput> {
  const features = workspace.features
  if (!features) return { error: 'Create Feature is not available in this project.' }
  const unknown = Object.keys(input).filter(key => !allowed.includes(key))
  if (unknown.length)
    return {
      error: `${unknown.join(', ')} ${unknown.length === 1 ? 'does' : 'do'} not apply here. Arguments: ${allowed.join(', ')}.`
    }
  const kindId = textOf(input, 'kind')
  const kind = kindId ? features.kinds().find(entry => entry.id === kindId) : undefined
  if (kindId && !kind)
    return {
      error: `Unknown feature kind ${kindId}. Available: ${features
        .kinds()
        .map(entry => entry.id)
        .join(', ')}.`
    }
  if (input.source !== undefined && !FEATURE_SOURCES.includes(input.source as AgentFeatureSource))
    return { error: 'source must be vanilla, project or template.' }
  const given = textOf(input, 'path')
  // A `__vanilla__/` resource path names the release's file at its pack path.
  const resource = given ? parseVanillaResourcePath(given) : null
  const path = given ? (resource?.path ?? given) : null
  const sources = kind?.sources
  const explicit = input.source as AgentFeatureSource | undefined
  if (resource && explicit !== undefined && explicit !== 'vanilla')
    return { error: `${given} is a vanilla path; omit source or pass source vanilla.` }
  // An explicit source wins: a project whose packs are named `behavior_pack/`
  // reaches vanilla's file at the same path with source vanilla. Otherwise
  // the project's own pack folders decide first.
  const source: AgentFeatureSource =
    explicit ??
    (sources?.length === 1
      ? sources[0]!
      : resource
        ? 'vanilla'
        : given
          ? (features.sourceOf(given) ?? 'project')
          : (await features.vanillaAvailable())
            ? 'vanilla'
            : 'project')
  if (sources && !sources.includes(source))
    return {
      error: `${kindId} is a ${sources.join(' or ')} kind; omit source or pass source ${sources[0]}.`
    }
  if (!sources && source === 'template')
    return { error: `${kindId ?? 'This kind'} has no templates; use source vanilla or project.` }
  if (source === 'vanilla' && !(await features.vanillaAvailable()))
    return {
      error:
        'No vanilla release is downloaded. Use source project, or ask the user to download one in Settings > Vanilla Packs.'
    }
  return { features, kind, source, path }
}

async function listFeatures(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const allowed = textOf(input, 'path')
    ? ['kind', 'source', 'path']
    : ['kind', 'source', 'query', 'offset', 'limit']
  const resolved = await featureInput(workspace, input, allowed)
  if ('error' in resolved) return done(resolved.error, false)
  const { features, kind, source, path } = resolved
  if (!kind) {
    if (path || input.query !== undefined)
      return done(
        'kind is required with path or query. Call ListFeatures without arguments for kinds.',
        false
      )
    return done(
      describeFeatureKinds(features.kinds(), { vanilla: await features.vanillaAvailable() })
    )
  }
  if (path)
    return done(describeFeatureInspection(await features.inspect({ kind: kind.id, source, path })))
  const offset = input.offset ?? 0
  const limit = input.limit ?? 50
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0)
    return done('offset must be a non-negative integer.', false)
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200)
    return done('limit must be an integer from 1 to 200.', false)
  const output = describeFeatureBases(await features.list(kind.id, source), {
    kind: kind.id,
    source,
    query: textOf(input, 'query') ?? undefined,
    offset,
    limit
  })
  if (output.length > OUTPUT_LIMIT)
    return done('The listing exceeds the result budget. Lower limit or add a query.', false)
  return done(output)
}

const CREATE_FEATURE_ARGUMENTS = [
  'kind',
  'source',
  'path',
  'identifier',
  'name',
  'settings',
  'files',
  'copyLinkedFiles',
  'dryRun'
] as const

async function createFeature(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const resolved = await featureInput(workspace, input, CREATE_FEATURE_ARGUMENTS)
  if ('error' in resolved) return done(resolved.error, false)
  const { features, kind, source, path } = resolved
  if (!kind) return done('kind is required. Call ListFeatures for kinds.', false)
  if (!path) return done('path is required. Call ListFeatures with kind.', false)
  const identifier = textOf(input, 'identifier')
  if (!identifier) return done('identifier is required, e.g. demo:mud_pig.', false)
  const settings = input.settings ?? {}
  if (!settings || typeof settings !== 'object' || Array.isArray(settings))
    return done('settings must be an object keyed by setting key.', false)
  const files = input.files ?? {}
  if (
    !files ||
    typeof files !== 'object' ||
    Array.isArray(files) ||
    Object.values(files).some(choice => choice !== 'copy' && choice !== 'share')
  )
    return done('files must map file paths from ListFeatures to "copy" or "share".', false)
  for (const key of ['copyLinkedFiles', 'dryRun'] as const)
    if (input[key] !== undefined && typeof input[key] !== 'boolean')
      return done(`${key} must be a boolean.`, false)
  if (input.name !== undefined && typeof input.name !== 'string')
    return done('name must be a string.', false)
  const result = await features.plan({
    kind: kind.id,
    source,
    path,
    identifier,
    ...(typeof input.name === 'string' ? { name: input.name } : {}),
    settings: settings as Record<string, unknown>,
    files: files as Record<string, 'copy' | 'share'>,
    copyLinkedFiles: input.copyLinkedFiles === true
  })
  if (!result.ok) return done(describeFeatureIssues(result.issues), false)
  const { plan } = result
  for (const operation of plan.operations) {
    if (!projectPath(operation.path))
      return done(`The copy produced a path outside the project: ${operation.path}`, false)
  }
  if (input.dryRun === true)
    return done(
      [
        `Dry run: creating ${plan.identifier} from ${path} would write ${plural(plan.operations.length, 'file')}:`,
        describePlan(plan),
        ...(plan.conflicts.length
          ? [`Already in the project, so CreateFeature would refuse: ${plan.conflicts.join(', ')}`]
          : []),
        ...(plan.unsaved.length
          ? [`CreateFeature would refuse: ${unsavedMessage(plan.unsaved)}`]
          : []),
        'Nothing was written.'
      ].join('\n')
    )
  if (plan.conflicts.length)
    return done(
      `Already in the project: ${plan.conflicts.join(', ')}. Choose another identifier. Nothing was written.`,
      false
    )
  if (plan.unsaved.length)
    return done(`${unsavedMessage(plan.unsaved)} Nothing was written.`, false)
  const created = await features.commit(plan)
  const commands = created.nextSteps.flatMap(step => (step.command ? [step.command] : []))
  const summary = [
    `Created ${kind.label.toLowerCase()} ${created.identifier} ("${created.displayName}") from ${path} with ${plural(plan.operations.length, 'file')}:`,
    describePlan({ ...plan, conflicts: [] }),
    ...(commands.length ? [`Try it: ${commands.join(' or ')}`] : [])
  ].join('\n')
  return withDiagnostics(workspace, created.files, summary)
}

async function findReferences(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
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

function knowledgeOf(workspace: AgentWorkspace): AgentKnowledgeHost | ToolOutput {
  return workspace.knowledge ?? done('Bedrock knowledge is not available in this IDE.', false)
}

async function formatVersionOf(
  workspace: AgentWorkspace,
  path: string,
  effectiveSource: string | null
): Promise<string | null> {
  const read = async (file: string, source?: string | null) => {
    const text = source === undefined ? await workspace.readText(file) : source
    if (text === null || text.length > 128_000) return null
    try {
      const value = parseJsonc(text) as { format_version?: unknown }
      return typeof value?.format_version === 'string' ? value.format_version : null
    } catch {
      return null
    }
  }
  const own = await read(path, effectiveSource)
  if (own) return own
  const slash = path.lastIndexOf('/')
  const folder = slash < 0 ? '' : path.slice(0, slash)
  try {
    let inspected = 0
    for (const entry of await workspace.listDirectory(folder)) {
      if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue
      if (++inspected > 16) break
      const sibling = await read(folder ? `${folder}/${entry.name}` : entry.name)
      if (sibling) return sibling
    }
  } catch {
    // A planned folder may not exist yet.
  }
  return null
}

async function lookupSchema(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const knowledge = knowledgeOf(workspace)
  if ('output' in knowledge) return knowledge
  const path = requirePath(input)
  if (typeof path !== 'string') return path
  if (!/\.json$/i.test(path))
    return done('LookupSchema reads JSON files. Use a path ending in .json.', false)
  const pointer = toPointer(pointerSegments(textOf(input, 'pointer') ?? ''))
  const depth = Math.min(3, Math.max(1, numberOf(input, 'depth') ?? 1))
  const effectiveSource = await workspace.readText(path)
  const formatVersion =
    textOf(input, 'format_version')?.trim() ||
    (await formatVersionOf(workspace, path, effectiveSource))
  const context = schemaLookupContext(pointer, formatVersion, effectiveSource)
  const segments = pointerSegments(context.pointer)
  const parent = segments.length ? toPointer(segments.slice(0, -1)) : null
  const [model, parentModel] = await knowledge.schemaModels(
    path,
    context.source,
    parent === null ? [context.pointer] : [context.pointer, parent],
    depth > 1
  )
  const result = formatSchema({
    path,
    pointer,
    formatVersion,
    model: model ?? null,
    parent: parentModel ?? null,
    depth
  })
  const notes = [...context.notes]
  if (!context.complete && !result.ok && model?.fileType)
    notes.push(
      'Incomplete context means an empty projection is not proof that this property is unsupported.'
    )
  return Object.assign(
    done([result.output, ...notes.map(note => `Context: ${note}`)].join('\n'), result.ok),
    {
      data: {
        version: 1 as const,
        completeness: {
          complete: result.ok && context.complete && !model?.truncated,
          returned: model?.properties.length ?? 0,
          ...(notes.length
            ? { reason: notes.join(' ') }
            : model?.truncated
              ? { reason: 'Schema projection reached the request budget.' }
              : {})
        }
      }
    }
  )
}

async function bedrockDocs(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const knowledge = knowledgeOf(workspace)
  if ('output' in knowledge) return knowledge
  const url = textOf(input, 'url')?.trim()
  const query = textOf(input, 'query')?.trim()
  if (!url && !query) return done('Pass query to search or url to read a page.', false)
  const response = await knowledge.request(
    url ? { type: 'readDoc', url } : { type: 'searchDocs', query: query!, limit: 6 }
  )
  return done(formatKnowledge(response))
}

async function vanillaExample(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  const knowledge = knowledgeOf(workspace)
  if ('output' in knowledge) return knowledge
  const edition = input.preview === true ? ('preview' as const) : ('stable' as const)
  const path = textOf(input, 'path')?.trim()
  const identifier = textOf(input, 'identifier')?.trim()
  if (!path && !identifier)
    return done('Pass identifier to search, or path to read a listed file.', false)
  const response = await knowledge.request(
    path
      ? { type: 'readVanilla', path, edition }
      : { type: 'vanillaExample', identifier: identifier!, edition }
  )
  return done(formatKnowledge(response))
}
