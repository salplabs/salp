import type { AgentWorkspace } from '../changes/workspace'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import { projectPath } from '../projectPaths'

const MAX_BYTES = 4_000_000
const MAX_ENTRIES = 32
const MAX_AGE = 15 * 60_000
const PAGE_SIZE = 12_000
type Snapshot = { path?: string; text: string; bytes: number; created: number }
const stores = new WeakMap<AgentWorkspace, Map<string, Snapshot>>()

function store(workspace: AgentWorkspace): Map<string, Snapshot> | undefined {
  if (workspace.isCurrent?.() === false) {
    stores.delete(workspace)
    return undefined
  }
  let entries = stores.get(workspace)
  if (!entries) {
    entries = new Map()
    stores.set(workspace, entries)
  }
  for (const [token, entry] of entries)
    if (Date.now() - entry.created > MAX_AGE) entries.delete(token)
  return entries
}

function save(workspace: AgentWorkspace, text: string, path?: string): string | undefined {
  const entries = store(workspace)
  const bytes = new TextEncoder().encode(text).length
  if (!entries || bytes > 1_000_000) return undefined
  for (const [token, entry] of entries) if (entry.path === path && entry.text === text) return token
  let total = [...entries.values()].reduce((sum, entry) => sum + entry.bytes, 0)
  while (entries.size >= MAX_ENTRIES || total + bytes > MAX_BYTES) {
    const token = entries.keys().next().value!
    total -= entries.get(token)!.bytes
    entries.delete(token)
  }
  const id = crypto.randomUUID()
  // Agents repeat a revision with every edit, so it is short; it also has to match the path.
  const token = path ? `rev_${id.slice(0, 8)}` : `result_${id}`
  entries.set(token, { text, bytes, created: Date.now(), ...(path ? { path } : {}) })
  return token
}

export function captureTextRevision(
  workspace: AgentWorkspace,
  path: string,
  source: string
): string | undefined {
  return projectPath(path) === path ? save(workspace, source, path) : undefined
}

export function resolveTextRevision(
  workspace: AgentWorkspace,
  path: string,
  revision: unknown
): string | undefined {
  const entry = typeof revision === 'string' ? store(workspace)?.get(revision) : undefined
  return entry?.path === path ? entry.text : undefined
}

export function compactToolOutput(workspace: AgentWorkspace, result: ToolResult): ToolResult {
  if (result.output.length <= PAGE_SIZE || result.data?.result) return result
  const handle = save(workspace, result.output)
  return {
    ...result,
    output: `${result.output.slice(0, PAGE_SIZE)}\n${handle ? `Continue with ReadToolResult handle=${handle} offset=${PAGE_SIZE}.` : 'Output exceeds the snapshot budget; narrow the request.'}`,
    data: {
      ...result.data,
      version: 1,
      completeness: {
        ...result.data?.completeness,
        complete: false,
        reason:
          result.data?.completeness?.reason ??
          'Readable output is paged; original checks and diagnostics are retained.'
      },
      ...(handle
        ? { result: { handle, characters: result.output.length, offset: 0, nextOffset: PAGE_SIZE } }
        : {})
    }
  }
}

export function readToolResult(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): ToolResult {
  const offset = input.offset ?? 0,
    limit = input.limit ?? PAGE_SIZE
  if (
    typeof input.handle !== 'string' ||
    !Number.isSafeInteger(offset) ||
    (offset as number) < 0 ||
    !Number.isSafeInteger(limit) ||
    (limit as number) < 1 ||
    (limit as number) > PAGE_SIZE ||
    Object.keys(input).some(key => !['handle', 'offset', 'limit'].includes(key))
  )
    return {
      ok: false,
      output: 'Provide handle, nonnegative offset and limit from 1 to 12000.',
      data: { version: 1, error: { code: 'INVALID_ARGUMENT' } }
    }
  const entry = store(workspace)?.get(input.handle)
  if (!entry || entry.path)
    return {
      ok: false,
      output:
        'Result expired or belongs to another turn. Repeat only read-only requests; inspect the project instead of replaying a write.',
      data: { version: 1, error: { code: 'RESULT_EXPIRED', retryable: true } }
    }
  const end = Math.min(entry.text.length, (offset as number) + (limit as number))
  return {
    ok: true,
    output: entry.text.slice(offset as number, end),
    data: {
      version: 1,
      result: {
        handle: input.handle,
        characters: entry.text.length,
        offset: offset as number,
        ...(end < entry.text.length ? { nextOffset: end } : {})
      },
      completeness: {
        complete: end >= entry.text.length,
        returned: Math.max(0, end - (offset as number)),
        total: entry.text.length,
        offset: offset as number,
        ...(end < entry.text.length ? { nextOffset: end } : {})
      }
    }
  }
}
