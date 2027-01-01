import type { DraftFileChange, LintDiagnostic } from '@salplabs/protocol'
import type { ProjectDraft } from '@salplabs/ide-runtime/browser/drafts'
import {
  createAgentDraft,
  draftIdOf,
  type AgentDraftHost,
  type DraftWorkspaceOptions
} from '~/workbench/agent/changes/drafts'
import type {
  AgentDiagnostic,
  AgentProject,
  AgentWorkspace
} from '~/workbench/agent/changes/workspace'

type Contents = string | Uint8Array
type Change = { before: Contents | null; after: Contents | null }
type StoredDraft = {
  title: string
  over?: string
  changes: Map<string, Change>
  checkpoints: Map<string, Map<string, Change>>
}
export type DraftStore = Map<string, StoredDraft>

export type MemoryDraftOptions = {
  live: AgentWorkspace
  /** Reused by a second host to reopen the drafts of the first. */
  store?: DraftStore
  /** Drafts belong to a project. */
  project?: () => string
  /** The problems of a project with these files. */
  lint?: (
    files: ReadonlyMap<string, Contents>
  ) => readonly AgentDiagnostic[] | Promise<readonly AgentDiagnostic[]>
  extend?: DraftWorkspaceOptions['extend']
}

const encoder = new TextEncoder()
const bytesOf = (value: Contents) => (typeof value === 'string' ? encoder.encode(value) : value)
const textOf = (value: Contents | null) =>
  value instanceof Uint8Array ? new TextDecoder().decode(value) : value
const equal = (a: Contents | null, b: Contents | null) =>
  a === null || b === null ? a === b : String(bytesOf(a)) === String(bytesOf(b))

const problem = (hit: AgentDiagnostic): LintDiagnostic => ({
  rule: hit.source ?? 'test',
  category: 'project',
  severity: hit.severity === 'error' ? 'error' : hit.severity === 'warning' ? 'warning' : 'info',
  path: hit.path,
  message: hit.message,
  fixes: [],
  ...(hit.line
    ? {
        range: {
          start: { line: hit.line - 1, character: 0, offset: 0 },
          end: { line: hit.line - 1, character: 0, offset: 0 }
        }
      }
    : {})
})

/** The service's drafts, in memory: changes lie over a live workspace until they are kept. */
export function memoryProjectDraft(
  options: MemoryDraftOptions,
  id: string,
  title = '',
  over?: ProjectDraft
) {
  const { live, store = new Map(), lint = () => [] } = options
  const key = `${options.project?.() ?? ''}/${id}`
  const stored = () => {
    let draft = store.get(key)
    if (!draft)
      store.set(
        key,
        (draft = { title, over: over?.id, changes: new Map(), checkpoints: new Map() })
      )
    return draft
  }
  const changesOf = () => store.get(key)?.changes ?? new Map<string, Change>()
  /** What lies below the draft: the project, or the draft it is stacked on. */
  const project = async (path: string): Promise<Contents | null> => {
    if (over) return (await over.readText(path)) ?? null
    return stands(path)
  }
  const stands = async (path: string): Promise<Contents | null> =>
    (await live.readText(path)) ?? (await live.readBytes?.(path)) ?? null
  const read = async (path: string) => {
    const change = changesOf().get(path)
    return change ? change.after : project(path)
  }
  const below = async () => (over ? over.files() : live.listFiles())
  const files = async (changes: ReadonlyMap<string, Change>) => {
    const paths = new Set([...(await below()), ...changes.keys()])
    const found = new Map<string, Contents>()
    for (const path of paths) {
      const change = changes.get(path)
      const contents = change ? change.after : await project(path)
      if (contents !== null) found.set(path, contents)
    }
    return found
  }
  const check = async () => {
    const known = new Set((await lint(await files(new Map()))).map(hit => hit.path + hit.message))
    return {
      introduced: (await lint(await files(changesOf())))
        .filter(hit => !known.has(hit.path + hit.message))
        .map(problem),
      filesChecked: 1,
      elapsedMs: 0
    }
  }
  const set = async (path: string, after: Contents | null) => {
    const { changes } = stored()
    const before = changes.get(path)?.before ?? (await project(path))
    if (equal(before, after)) changes.delete(path)
    else changes.set(path, { before, after })
  }
  const draft: ProjectDraft = {
    id,
    forget() {},
    root: async () => `/project/salp/.local/drafts/${id}`,
    readText: async path => textOf(await read(path)),
    readBytes: async path => {
      const found = await read(path)
      return found === null ? null : bytesOf(found)
    },
    list: async path => [...(await live.listDirectory(path))] as never,
    files: async () => [...(await files(changesOf())).keys()],
    search: async query =>
      [...(await files(changesOf()))].flatMap(([path, contents]) =>
        (textOf(contents) ?? '')
          .split('\n')
          .flatMap((line, index) =>
            new RegExp(query.pattern, query.caseSensitive ? '' : 'i').test(line)
              ? [{ path, line: index + 1, column: 1, preview: line } as never]
              : []
          )
      ),
    async apply(edits, checking) {
      const next: [string, Contents | null][] = []
      for (const edit of edits) {
        if (edit.kind === 'write') {
          const found = textOf(await read(edit.path))
          const { expected } = edit
          if (expected && found !== (expected.kind === 'missing' ? null : expected.text))
            throw new Error(`${edit.path} changed`)
          next.push([edit.path, edit.text])
        } else if (edit.kind === 'writeBytes') next.push([edit.path, edit.contents])
        else if (edit.kind === 'delete') next.push([edit.path, null])
        else throw new Error('Replacements are resolved before they reach the draft.')
      }
      for (const [path, contents] of next) await set(path, contents)
      return {
        paths: next.map(([path]) => path),
        ...(checking ? { check: await check() } : {})
      }
    },
    async changes({ since, contents, known } = {}) {
      const start = since ? (store.get(key)?.checkpoints.get(since) ?? new Map()) : new Map()
      return [...changesOf()].flatMap(([path, change]): DraftFileChange[] => {
        const before = start.has(path) ? start.get(path).after : change.before
        if (equal(before, change.after)) return []
        const binary = [before, change.after].some(side => side instanceof Uint8Array)
        const lines = (side: Contents | null) =>
          binary || side === null ? 0 : (textOf(side)?.split('\n').length ?? 0)
        const revision = `${before === null ? '' : bytesOf(before)}-${change.after === null ? '' : bytesOf(change.after)}`
        const action = before === null ? 'created' : change.after === null ? 'deleted' : 'edited'
        if (known?.some(entry => entry.path === path && entry.revision === revision))
          return [{ path, revision, unchanged: true, action, binary: false, added: 0, removed: 0 }]
        return [
          {
            path,
            revision,
            action,
            binary,
            added: lines(change.after),
            removed: lines(before),
            ...(contents && before !== null ? { before: bytesOf(before) } : {}),
            ...(contents && change.after !== null ? { after: bytesOf(change.after) } : {})
          }
        ]
      })
    },
    check,
    lint: async () =>
      ({ diagnostics: (await lint(await files(changesOf()))).map(problem) }) as never,
    async keep(paths, prefer) {
      const { changes } = stored()
      const kept = { written: [], deleted: [], conflicts: [] } as Awaited<
        ReturnType<ProjectDraft['keep']>
      >
      for (const path of paths ?? [...changes.keys()]) {
        const change = changes.get(path)
        if (!change) continue
        if (!equal(await project(path), change.before) && !prefer) {
          kept.conflicts.push({ path, reason: 'The project changed the same lines.' })
          continue
        }
        if (prefer !== 'project') {
          if (over)
            await over.apply([
              change.after === null
                ? { kind: 'delete', path }
                : typeof change.after === 'string'
                  ? { kind: 'write', path, text: change.after }
                  : { kind: 'writeBytes', path, contents: change.after }
            ])
          else if (change.after === null) await live.remove(path)
          else if (typeof change.after === 'string') await live.writeText(path, change.after)
          else await live.writeBytes(path, change.after)
          ;(change.after === null ? kept.deleted : kept.written).push(path)
        }
        changes.delete(path)
      }
      return kept
    },
    async discard(paths) {
      if (!paths) store.delete(key)
      else for (const path of paths) stored().changes.delete(path)
    },
    async checkpoint(name) {
      stored().checkpoints.set(name, new Map(changesOf()))
    },
    async restore(name) {
      const checkpoint = store.get(key)?.checkpoints.get(name)
      if (!checkpoint) return false
      stored().changes = new Map(checkpoint)
      return true
    },
    folder: async () => ({ path: `/project/salp/.local/drafts/${id}/files`, taken: [] }),
    hasFolder: async () => false,
    build: async () =>
      ({ filesWritten: 0, filesRebuilt: 0, filesCached: 0, warnings: [] }) as never,
    language: async () => {
      throw new Error('No language analysis in tests.')
    }
  }
  return draft
}

function memoryDrafts(options: MemoryDraftOptions): AgentDraftHost {
  const store = options.store ?? new Map()
  const shared = { ...options, store }
  return {
    open: (threadId, title, over) =>
      createAgentDraft({
        draft: memoryProjectDraft(shared, draftIdOf(threadId), title, over?.stored),
        live: options.live,
        extend: options.extend
      }),
    list: async () => {
      const prefix = `${options.project?.() ?? ''}/`
      return [...store].flatMap(([key, draft]) =>
        key.startsWith(prefix)
          ? [
              {
                id: key.slice(prefix.length),
                title: draft.title,
                files: draft.changes.size,
                ...(draft.over ? { over: draft.over } : {})
              }
            ]
          : []
      )
    }
  }
}

/** A project whose agent changes go to in-memory drafts. */
export const withDrafts = (options: MemoryDraftOptions): AgentProject =>
  Object.assign(options.live, { drafts: memoryDrafts(options) })
