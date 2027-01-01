import { FileChangedError } from '@salplabs/ide-core/workspace'
import type { AgentWorkspace } from '../changes/workspace'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import { isBinaryFile, projectPath } from '../projectPaths'
import { captureTextRevision, resolveTextRevision } from './toolSnapshots'
import { verifyAgentChanges } from '../changes/verification'

const MAX_BATCH_FILES = 32
const MAX_BATCH_BYTES = 512_000
type AgentTextGuard = { path: string; expectedSource: string | null }
type AgentTextEdit = AgentTextGuard & { source: string }
export type AgentBatchHost = {
  /** All edits apply, or none. */
  apply(
    edits: readonly AgentTextEdit[],
    isCurrent?: () => boolean,
    guards?: readonly AgentTextGuard[]
  ): Promise<void>
}

function failure(
  output: string,
  code: string,
  options: { changedPaths?: string[]; details?: string } = {}
): ToolResult {
  return Object.assign(
    { ok: false, output },
    {
      data: {
        version: 1 as const,
        ...(options.changedPaths ? { changedPaths: options.changedPaths } : {}),
        error: { code, ...(options.details ? { details: options.details } : {}) }
      }
    }
  )
}

export function applyExactEdit(
  source: string,
  oldString: string,
  newString: string,
  replaceAll: boolean
): { ok: true; text: string } | { ok: false; message: string } {
  if (!oldString) return { ok: false, message: 'old_string is empty.' }
  if (oldString === newString)
    return { ok: false, message: 'old_string and new_string are the same.' }
  const hits = source.split(oldString).length - 1
  if (hits === 0)
    return {
      ok: false,
      message: 'old_string was not found. Read the file and copy the exact text.'
    }
  if (hits > 1 && !replaceAll)
    return {
      ok: false,
      message: `old_string matched ${hits} times. Add surrounding lines, or set replace_all.`
    }
  return {
    ok: true,
    text: replaceAll
      ? source.replaceAll(oldString, () => newString)
      : source.replace(oldString, () => newString)
  }
}

/** Validate the entire bounded plan before reading files or admitting physical effects. */
export function validateAgentTextEdits(
  value: unknown,
  guardValue: unknown = []
): { edits: AgentTextEdit[]; guards: AgentTextGuard[] } | { error: string } {
  if (!Array.isArray(value) || !value.length || value.length > MAX_BATCH_FILES)
    return { error: `edits must contain 1-${MAX_BATCH_FILES} text files.` }
  if (!Array.isArray(guardValue) || guardValue.length > MAX_BATCH_FILES)
    return { error: `guards must contain at most ${MAX_BATCH_FILES} read preconditions.` }
  const edits: AgentTextEdit[] = []
  const guards: AgentTextGuard[] = []
  const paths = new Set<string>()
  let size = 0
  for (const [index, input] of value.entries()) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      return { error: `edits[${index}] must be an exact text edit.` }
    const record = input as Record<string, unknown>
    const path = typeof record.path === 'string' ? projectPath(record.path) : null
    if (!path || paths.has(path))
      return { error: `edits[${index}].path must be a unique project-relative file.` }
    if (isBinaryFile(path)) return { error: `${path} is binary; ApplyEdits accepts text only.` }
    if (
      typeof record.source !== 'string' ||
      (record.expectedSource !== null && typeof record.expectedSource !== 'string') ||
      record.source.includes('\0') ||
      (typeof record.expectedSource === 'string' && record.expectedSource.includes('\0')) ||
      Object.keys(record).some(key => !['path', 'expectedSource', 'source'].includes(key))
    )
      return {
        error: `edits[${index}] needs contents and expected_source (null only for a new file), without extra fields or binary text.`
      }
    if (
      record.source.length > MAX_BATCH_BYTES ||
      (record.expectedSource?.length ?? 0) > MAX_BATCH_BYTES
    )
      return { error: `The combined edit sources exceed ${MAX_BATCH_BYTES} UTF-8 bytes.` }
    size +=
      new TextEncoder().encode(record.source).length +
      new TextEncoder().encode(record.expectedSource ?? '').length
    if (size > MAX_BATCH_BYTES)
      return { error: `The combined edit sources exceed ${MAX_BATCH_BYTES} UTF-8 bytes.` }
    paths.add(path)
    edits.push({
      path,
      expectedSource: record.expectedSource as string | null,
      source: record.source
    })
  }
  for (const [index, input] of guardValue.entries()) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      return { error: `guards[${index}] must be an exact text read precondition.` }
    const record = input as Record<string, unknown>
    const path = typeof record.path === 'string' ? projectPath(record.path) : null
    if (!path || paths.has(path))
      return { error: `guards[${index}].path must be unique across guards and edits.` }
    if (isBinaryFile(path)) return { error: `${path} is binary; read guards accept text only.` }
    if (
      (record.expectedSource !== null && typeof record.expectedSource !== 'string') ||
      (typeof record.expectedSource === 'string' && record.expectedSource.includes('\0')) ||
      Object.keys(record).some(key => !['path', 'expectedSource'].includes(key))
    )
      return {
        error: `guards[${index}] needs only path and expectedSource (null means absent), without binary text.`
      }
    if ((record.expectedSource?.length ?? 0) > MAX_BATCH_BYTES)
      return { error: `The combined edit and guard sources exceed ${MAX_BATCH_BYTES} UTF-8 bytes.` }
    size += new TextEncoder().encode(record.expectedSource ?? '').length
    if (size > MAX_BATCH_BYTES)
      return { error: `The combined edit and guard sources exceed ${MAX_BATCH_BYTES} UTF-8 bytes.` }
    paths.add(path)
    guards.push({ path, expectedSource: record.expectedSource as string | null })
  }
  return { edits, guards }
}

/**
 * Turn `old_string` edits into whole-file ones against the files as they are now. Several may
 * change one file; each applies to the result of the last. A file with an edit that does not fit
 * is left out and named in `refused`: writing the others spares sending them again.
 */
async function resolveReplacements(
  workspace: AgentWorkspace,
  edits: readonly unknown[]
): Promise<{ edits: unknown[]; refused: string[] }> {
  const refused = new Map<string, string>()
  const files = new Map<string, { path: string; expected_source: string; contents: string }>()
  const resolved: unknown[] = []
  for (const [index, value] of edits.entries()) {
    const edit = value as Record<string, unknown> | null
    const path = typeof edit?.path === 'string' ? projectPath(edit.path) : null
    if (!edit || !path || !('old_string' in edit)) {
      // Contents that name no precondition replace the file as it is now.
      const bare = path && edit && !('expected_source' in edit) && !('expected_revision' in edit)
      resolved.push(bare ? { ...edit, expected_source: await workspace.readText(path) } : value)
      continue
    }
    const { old_string, new_string, replace_all, contents } = edit
    const refuse = (message: string) => {
      if (!refused.has(path)) refused.set(path, `edits[${index}] in ${path}: ${message}`)
    }
    if (typeof old_string !== 'string' || typeof new_string !== 'string' || contents) {
      refuse('It needs either old_string and new_string, or contents.')
      continue
    }
    let file = files.get(path)
    if (!file) {
      const source = await workspace.readText(path)
      if (source === null) {
        refuse('The file does not exist. Send its complete contents instead.')
        continue
      }
      if (source.includes('\0')) {
        refuse('The file is binary.')
        continue
      }
      file = { path, expected_source: source, contents: source }
      files.set(path, file)
      resolved.push(file)
    }
    const edited = applyExactEdit(file.contents, old_string, new_string, replace_all === true)
    if (edited.ok) file.contents = edited.text
    else refuse(edited.message)
  }
  return {
    edits: resolved.filter(value => !refused.has((value as { path: string } | null)?.path ?? '')),
    refused: [...refused.values()]
  }
}

export async function applyAgentEdits(
  workspace: AgentWorkspace,
  request: Record<string, unknown>
): Promise<ToolResult> {
  if (Array.isArray(request.edits) && request.edits.length > MAX_BATCH_FILES * 4)
    return failure(
      `Provide at most ${MAX_BATCH_FILES * 4} edits. Nothing was read or written.`,
      'INVALID_ARGUMENT'
    )
  // Resolving bare edits can itself read the files. Check paths before that happens.
  if (Array.isArray(request.edits)) {
    for (const edit of request.edits) {
      const path = typeof edit?.path === 'string' ? projectPath(edit.path) : null
      if (path && isBinaryFile(path))
        return failure(`${path} is binary. Nothing was read or written.`, 'INVALID_ARGUMENT')
    }
  }
  const replaced = Array.isArray(request.edits)
    ? await resolveReplacements(workspace, request.edits)
    : null
  const refused = replaced?.refused ?? []
  if (refused.length && !replaced!.edits.length)
    return failure(`${refused.join('\n')}\nNothing was written.`, 'INVALID_ARGUMENT')
  const input: Record<string, unknown> = replaced ? { ...request, edits: replaced.edits } : request
  if (
    !Array.isArray(input.edits) ||
    Object.keys(input).some(key => !['edits', 'guards'].includes(key))
  )
    return failure(
      'ApplyEdits needs edits and optional guards arrays. Nothing was read or written.',
      'INVALID_ARGUMENT'
    )
  if (
    !input.edits.length ||
    input.edits.length > MAX_BATCH_FILES ||
    (Array.isArray(input.guards) && input.guards.length > MAX_BATCH_FILES)
  )
    return failure(
      `Provide 1-${MAX_BATCH_FILES} edits and at most ${MAX_BATCH_FILES} guards. Nothing was read or written.`,
      'INVALID_ARGUMENT'
    )
  if (
    input.edits.some(
      value =>
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        (Object.keys(value).some(
          key =>
            !['path', 'expected_source', 'expected_revision', 'contents', 'source'].includes(key)
        ) ||
          ('contents' in value && 'source' in value))
    )
  )
    return failure(
      'Each edit accepts only path, expected_source and contents, or expected_revision instead of expected_source. Nothing was read or written.',
      'INVALID_ARGUMENT'
    )
  if (
    input.guards !== undefined &&
    (!Array.isArray(input.guards) ||
      input.guards.some(
        value =>
          value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          Object.keys(value).some(
            key => !['path', 'expected_source', 'expected_revision'].includes(key)
          )
      ))
  )
    return failure(
      'Each guard accepts only path and expected_source or expected_revision. Nothing was read or written.',
      'INVALID_ARGUMENT'
    )
  const entries = [...input.edits, ...((input.guards ?? []) as unknown[])]
  for (const value of entries) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    if (Object.hasOwn(value, 'expected_source') === Object.hasOwn(value, 'expected_revision'))
      return failure(
        'Provide exactly one of expected_source or expected_revision for every edit and guard. Nothing was read or written.',
        'INVALID_ARGUMENT'
      )
    if ('expected_revision' in value && typeof value.expected_revision !== 'string')
      return failure(
        'expected_revision must be a revision from Read or InspectModel. Nothing was read or written.',
        'INVALID_ARGUMENT'
      )
  }
  let expired = false
  const expectedSource = (value: Record<string, unknown>) => {
    if (!Object.hasOwn(value, 'expected_revision')) return value.expected_source
    const path = typeof value.path === 'string' ? projectPath(value.path) : null
    const source = path ? resolveTextRevision(workspace, path, value.expected_revision) : undefined
    if (source === undefined) expired = true
    return source ?? ''
  }
  const guards =
    input.guards === undefined
      ? []
      : (input.guards as unknown[]).map(value => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return value
          const { expected_source, expected_revision, ...rest } = value as Record<string, unknown>
          return { ...rest, expectedSource: expectedSource(value as Record<string, unknown>) }
        })
  const parsed = validateAgentTextEdits(
    input.edits.map(value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value
      // `source` is the name earlier sessions and internal callers use for the new contents.
      const { expected_source, expected_revision, contents, ...rest } = value as Record<
        string,
        unknown
      >
      return {
        ...rest,
        ...(contents === undefined ? {} : { source: contents }),
        expectedSource: expectedSource(value as Record<string, unknown>)
      }
    }),
    guards
  )
  if ('error' in parsed)
    return failure(`${parsed.error} Nothing was read or written.`, 'INVALID_ARGUMENT')
  if (expired)
    return failure(
      'Revision expired or belongs to another file or turn. Read or inspect again. Nothing was written.',
      'REVISION_EXPIRED'
    )
  if (!workspace.batch)
    return failure(
      'Bounded text batches are unavailable in this workspace. Nothing was written.',
      'UNAVAILABLE'
    )
  const paths = parsed.edits.map(edit => edit.path)
  try {
    await workspace.batch.apply(parsed.edits, undefined, parsed.guards)
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    return failure(message, cause instanceof FileChangedError ? 'CONFLICT' : 'BATCH_FAILED')
  }
  const verified = await verifyAgentChanges(workspace, paths, false)
  verified.data.changedPaths = paths
  verified.data.revisions = parsed.edits.flatMap(edit => {
    const revision = captureTextRevision(workspace, edit.path, edit.source)
    return revision ? [{ path: edit.path, after: revision }] : []
  })
  const left = refused.length ? `\nNot written, send only these again:\n${refused.join('\n')}` : ''
  return {
    ...verified,
    output: `Applied ${paths.length} exact text edit(s): ${paths.join(', ')}${left}\n${verified.output}`
  }
}
