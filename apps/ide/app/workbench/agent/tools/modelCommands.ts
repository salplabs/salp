import { IDE_TOOLS } from '@salplabs/agent-host/tools'
import {
  MAX_VISUAL_SOURCE_BYTES,
  validateVisualCommands,
  type AnimationKeyCommand,
  type ModelVectorCommand,
  type ParticleCommand
} from '@salplabs/agent-host/modelCommands'
import type { AgentWorkspace } from '../changes/workspace'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import { projectPath } from '../projectPaths'
import { captureTextRevision, resolveTextRevision } from './toolSnapshots'
const failure = (output: string, code: string): ToolResult =>
  Object.assign({ ok: false, output }, { data: { version: 1 as const, error: { code } } })
/** Source generation never writes. ApplyEdits owns all physical effects and the one verification pass. */
export async function editVisualSource(
  workspace: AgentWorkspace,
  input: Record<string, unknown>,
  kind: 'model' | 'animation' | 'particle',
  execute: (
    workspace: AgentWorkspace,
    name: string,
    input: Record<string, unknown>
  ) => Promise<ToolResult>
): Promise<ToolResult> {
  // A particle file holds one effect, so only models and animations name what they edit.
  const selector = kind === 'model' ? 'geometry' : kind === 'animation' ? 'animation' : undefined
  const path = typeof input.path === 'string' ? projectPath(input.path) : null
  const identifier = selector ? input[selector] : 'particle_effect'
  if (
    !path ||
    !/\.jsonc?$/i.test(path) ||
    typeof identifier !== 'string' ||
    !identifier ||
    identifier.length > 128 ||
    ['__proto__', 'constructor', 'prototype'].includes(identifier) ||
    (typeof input.expected_source !== 'string' && typeof input.expected_revision !== 'string') ||
    Object.hasOwn(input, 'expected_source') === Object.hasOwn(input, 'expected_revision') ||
    Object.keys(input).some(
      key =>
        ![
          'path',
          ...(selector ? [selector] : []),
          'expected_source',
          'expected_revision',
          'commands'
        ].includes(key)
    )
  )
    return failure(
      `Provide path, ${selector ? `${selector}, ` : ''}exactly one of expected_source or expected_revision, and commands. Nothing was written.`,
      'INVALID_ARGUMENT'
    )
  const invalid = validateVisualCommands(kind, input.commands)
  if (invalid) return failure(invalid, 'INVALID_ARGUMENT')
  const expected =
    typeof input.expected_source === 'string'
      ? input.expected_source
      : resolveTextRevision(workspace, path, input.expected_revision)
  if (expected === undefined)
    return failure(
      'Revision expired or belongs to another file or turn. Read or inspect again.',
      'REVISION_EXPIRED'
    )
  if (new TextEncoder().encode(expected).length > MAX_VISUAL_SOURCE_BYTES)
    return failure('The source exceeds the 240 KB UTF-8 command budget.', 'INVALID_ARGUMENT')
  const batch = IDE_TOOLS.find(tool => tool.name === 'ApplyEdits')
  if (!batch)
    return failure(
      'These commands require the bounded ApplyEdits capability. Nothing was written.',
      'UNAVAILABLE'
    )
  const properties = batch.inputSchema.properties as Record<string, unknown> | undefined
  if (kind === 'animation' && !properties?.guards)
    return failure(
      'Animation commands require ApplyEdits read preconditions to protect curve metadata. Nothing was written.',
      'UNAVAILABLE'
    )
  const toolkit = await workspace.modelCommands?.()
  if (!toolkit) return failure('Model commands are unavailable in this project.', 'UNAVAILABLE')
  const source = await workspace.readText(path)
  if (source !== expected)
    return failure('The source changed. Read and inspect it again before retrying.', 'CONFLICT')
  const guards = new Map<string, string | null>()
  let edited: string
  try {
    edited =
      kind === 'model'
        ? await toolkit.model(source, identifier, input.commands as ModelVectorCommand[])
        : kind === 'particle'
          ? await toolkit.particle(source, input.commands as ParticleCommand[])
          : await toolkit.animation(
              source,
              identifier,
              input.commands as AnimationKeyCommand[],
              path,
              async path => {
                const value = await workspace.readText(path)
                guards.set(path, value)
                return value
              }
            )
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error), 'UNSUPPORTED_EDIT')
  }
  if (new TextEncoder().encode(edited).length > MAX_VISUAL_SOURCE_BYTES)
    return failure('The edited source exceeds the 240 KB UTF-8 command budget.', 'INVALID_ARGUMENT')
  if (edited === source)
    return { ok: true, output: 'The selected values already match. No files were written.' }
  const result = await execute(workspace, 'ApplyEdits', {
    edits: [{ path, expected_source: source, source: edited }],
    ...(guards.size
      ? { guards: [...guards].map(([path, expected_source]) => ({ path, expected_source })) }
      : {})
  })
  const revision = result.ok ? captureTextRevision(workspace, path, edited) : undefined
  return revision
    ? {
        ...result,
        data: {
          ...result.data,
          version: 1,
          revisions: [
            {
              path,
              ...(typeof input.expected_revision === 'string'
                ? { before: input.expected_revision }
                : {}),
              after: revision
            }
          ]
        }
      }
    : result
}
