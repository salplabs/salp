import { validateTextureToolInput } from '@salplabs/agent-host/textureContracts'
import { compactToolOutput, readToolResult } from './toolSnapshots'
import { validateStructureToolInput } from '@salplabs/agent-host/structureContracts'
import { executeInspectionTool } from './inspectionTools'

import type { ToolResultData } from '@salplabs/agent-host/toolResults'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'

import { inspectModel, viewModel, previewParticle } from './visualTools'
import { editStructure, inspectStructure, viewStructure } from './structureTools'

import { executeSemanticTool } from './semanticTools'

import {
  type AgentProjectCapabilities,
  capabilityReport,
  toolAvailability,
  unavailableToolResult
} from '@salplabs/agent-host/capabilities'

import { editVisualSource } from './modelCommands'
import { FileChangedError } from '@salplabs/ide-core/workspace'
import { errorMessage } from '@salplabs/agent-host/protocol'
import {
  findTool,
  type RegisteredTool,
  type IdeToolName,
  type ThreadToolName
} from '@salplabs/agent-host/tools'
import {
  describePlan,
  describeFeatureBases,
  describeFeatureInspection,
  describeFeatureIssues,
  describeFeatureKinds,
  unsavedMessage,
  type AgentFeatureHost
} from './featureTools'
import { lookupSchema, bedrockDocs, vanillaExample } from './knowledgeRequests'
import { projectFolder, readFile, globFiles, grepFiles, findReferences } from './fileSearchTools'
import { plural } from '~/project/featurePlanning'
import { isProjectInternalPath } from '@salplabs/ide-runtime/protocol'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { isBinaryFile, projectPath } from '../projectPaths'
import { viewImage } from './imageTools'
import {
  createModelTexture,
  editTexture,
  textureLayout,
  textureReferences,
  viewTexture
} from './textureTools'
import { applyAgentEdits, applyExactEdit } from './batchEdits'
import { done, outsideProject, requirePath, textOf } from './toolInput'
import { verifyAgentChanges, verifyChangesTool } from '../changes/verification'

import type { AgentDiagnostic, AgentWorkspace } from '../changes/workspace'

export { findTool } from '@salplabs/agent-host/tools'
export {
  scopeAgentWorkspace,
  type AgentDiagnostic,
  type AgentWorkspace
} from '../changes/workspace'

/** Cursor-shaped tools, answered by the open Salp project instead of the CLI's sandbox. */
export const OUTPUT_LIMIT = 80_000

function formatDiagnostics(selected: readonly AgentDiagnostic[]): string {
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

export function unknownTool(name: string) {
  return done(`Unknown tool ${name}.`, false, { version: 1, error: { code: 'UNKNOWN_TOOL' } })
}

export async function executeIdeTool(
  workspace: AgentWorkspace,
  tool: string | RegisteredTool,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const spec = typeof tool === 'string' ? findTool(tool) : tool
  if (!spec) return unknownTool(String(tool))
  const { name } = spec
  const invalid = validateTextureToolInput(name, input) ?? validateStructureToolInput(name, input)
  if (invalid) return done(`${invalid} Nothing was read or written.`, false)
  let result: ToolResult
  try {
    const capabilities = workspace.capabilities ? await workspace.capabilities() : undefined
    const availability = toolAvailability(spec, capabilities, input)
    if (capabilities && availability.state !== 'ready')
      result = unavailableToolResult(name, availability)
    else if ('thread' in spec || spec.name === 'AskUser')
      result = done(`Unknown tool ${name}.`, false)
    else result = await dispatch(workspace, spec.name, input, capabilities)
  } catch (error) {
    const details = errorMessage(error)
    result = done(details, false, {
      version: 1,
      error: { code: error instanceof FileChangedError ? 'CONFLICT' : 'TOOL_FAILED', details }
    })
  }
  return name === 'ReadToolResult' ? result : compactToolOutput(workspace, result)
}

async function dispatch(
  workspace: AgentWorkspace,
  name: Exclude<IdeToolName, ThreadToolName | 'AskUser'>,
  input: Record<string, unknown>,
  capabilities?: AgentProjectCapabilities
): Promise<ToolResult> {
  switch (name) {
    case 'GetCapabilities':
      return done(JSON.stringify(capabilityReport(capabilities)))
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
      return listFeatures(workspace, input, capabilities?.features.ids)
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
  }
}

async function replaceText(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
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
): Promise<ToolResult> {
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
): Promise<ToolResult> {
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
): Promise<ToolResult> {
  const raw = input.paths
  const paths = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string').map(projectPath)
    : undefined
  if (paths?.some(path => !path)) return done('paths must stay inside the project.', false)
  const scope = paths?.filter((path): path is string => !!path)
  const hits = (await workspace.diagnostics()).filter(
    hit => !scope || scope.some(path => hit.path === path || hit.path.startsWith(`${path}/`))
  )
  return done(formatDiagnostics(hits), true, diagnosticData(hits, scope))
}

async function gitDiff(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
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
): Promise<ToolResult> {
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
        ? `${message}\n${attributed ? 'New problems' : 'Diagnostics'}:\n${formatDiagnostics(relevant)}`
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
      kinds: AgentFeatureHost['kinds']
      kind: ReturnType<AgentFeatureHost['kinds']>[number] | undefined
      source: AgentFeatureSource
      path: string | null
    }

async function featureInput(
  features: AgentWorkspace['features'],
  input: Record<string, unknown>,
  allowed: readonly string[],
  ids?: readonly string[]
): Promise<FeatureInput> {
  if (!features) return { error: 'Create Feature is not available in this project.' }
  const unknown = Object.keys(input).filter(key => !allowed.includes(key))
  if (unknown.length)
    return {
      error: `${unknown.join(', ')} ${unknown.length === 1 ? 'does' : 'do'} not apply here. Arguments: ${allowed.join(', ')}.`
    }
  const kinds = () =>
    ids ? features.kinds().filter(kind => ids.includes(kind.id)) : features.kinds()
  const kindId = textOf(input, 'kind')
  const kind = kindId ? kinds().find(entry => entry.id === kindId) : undefined
  if (kindId && !kind)
    return {
      error: `Unknown feature kind ${kindId}. Available: ${kinds()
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
  return { features, kind, source, path, kinds }
}

async function listFeatures(
  workspace: AgentWorkspace,
  input: Record<string, unknown>,
  ids?: readonly string[]
): Promise<ToolResult> {
  const allowed = textOf(input, 'path')
    ? ['kind', 'source', 'path']
    : ['kind', 'source', 'query', 'offset', 'limit']
  const resolved = await featureInput(workspace.features, input, allowed, ids)
  if ('error' in resolved) return done(resolved.error, false)
  const { features, kind, source, path } = resolved
  if (!kind) {
    if (path || input.query !== undefined)
      return done(
        'kind is required with path or query. Call ListFeatures without arguments for kinds.',
        false
      )
    return done(
      describeFeatureKinds(resolved.kinds(), { vanilla: await features.vanillaAvailable() })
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
): Promise<ToolResult> {
  const resolved = await featureInput(workspace.features, input, CREATE_FEATURE_ARGUMENTS)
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
