import type {
  BuildOptions,
  BuildStats,
  DraftCheck,
  DraftEdit,
  DraftFileChange,
  DraftKept,
  DraftKnownChange,
  DraftPreference,
  DraftSummary,
  LintReport,
  SearchQuery
} from '@salplabs/protocol'
import { STORAGE_AREAS } from '@salplabs/protocol'
import type { FsEntry, OpenedProject, ProjectSearchMatch } from './contracts'
import type { LanguageServerConnection } from './languageServer'
import type { ServiceClient } from './serviceClient'
import { hostErrorFromUnknown } from './protocol'

/** Changes held beside a project; its files stay as they are until `keep`. */
export type ProjectDraft = {
  readonly id: string
  /** Look again whether the draft is stored, when another program may have finished it. */
  forget(): void
  /**
   * Where requests reach the draft's files. Before its first edit those are the files below it;
   * `stored` creates it first.
   */
  root(stored?: boolean): Promise<string>
  /** Null where the file does not exist. */
  readText(path: string): Promise<string | null>
  readBytes(path: string): Promise<Uint8Array | null>
  list(path: string): Promise<FsEntry[]>
  files(): Promise<string[]>
  search(query: Partial<SearchQuery> & { pattern: string }): Promise<ProjectSearchMatch[]>
  /** All edits apply, or none. The first ones create the draft. */
  apply(edits: DraftEdit[], check?: boolean): Promise<{ paths: string[]; check?: DraftCheck }>
  /** Changes in `known` that are still the same come back `unchanged`, without contents. */
  changes(options?: {
    since?: string
    contents?: boolean
    known?: DraftKnownChange[]
  }): Promise<DraftFileChange[]>
  /** The problems the draft adds to the project. */
  check(): Promise<DraftCheck>
  /** Every problem of the project as the draft has it. */
  lint(): Promise<LintReport>
  /** Merge the changes into the project; conflicts stay in the draft. */
  keep(paths?: readonly string[], prefer?: DraftPreference): Promise<DraftKept>
  /** Drop changes to `paths`, or the whole draft. */
  discard(paths?: readonly string[]): Promise<void>
  checkpoint(name: string): Promise<void>
  /** False where no checkpoint has that name. */
  restore(name: string): Promise<boolean>
  /** A folder other programs can work in; changes they made there are taken over. */
  folder(): Promise<{ path: string; taken: string[] }>
  /** Whether an earlier session made the folder. */
  hasFolder(): Promise<boolean>
  build(options: BuildOptions): Promise<BuildStats>
  /** Language analysis of the draft's files; the caller disposes it. */
  language(): Promise<LanguageServerConnection>
}

/** Services a draft goes through: requests name their root in one of two fields. */
type DraftServices = {
  root: string
  request: ServiceClient['request']
  /** For the domains whose root field is `path`. */
  requestAtPath: ServiceClient['request']
}

async function draftServices(
  project: Pick<OpenedProject, 'id' | 'origin' | 'locationKey'>
): Promise<DraftServices> {
  if (project.origin === 'native') {
    const { tauriServiceRequest } = await import('./tauriServiceTransport')
    return {
      root: project.locationKey,
      request: tauriServiceRequest,
      requestAtPath: tauriServiceRequest
    }
  }
  const [{ resolveWebProjectDirectoryHandle }, { languageService }, { browserRootPath }] =
    await Promise.all([
      import('./webProjectLocation'),
      import('./languageOps'),
      import('./serviceFrames')
    ])
  const handle = await resolveWebProjectDirectoryHandle(project)
  if (!handle) throw new Error('Project folder permission is unavailable.')
  return {
    root: browserRootPath(handle),
    request: languageService(handle).request,
    requestAtPath: languageService(handle, 'path').request
  }
}

/** The project's drafts, those of `salp draft` and other agents included. */
export async function listProjectDrafts(
  project: Pick<OpenedProject, 'id' | 'origin' | 'locationKey'>
): Promise<DraftSummary[]> {
  const { request, root } = await draftServices(project)
  return (await request({ domain: 'draft', request: { type: 'list', rootPath: root } })).drafts
}

/** The address of draft `id`, as Rust's `draft_root` writes it. */
const draftRoot = (root: string, id: string) =>
  `${root.replace(/[\\/]+$/, '')}/${STORAGE_AREAS.projectDrafts.path}/${id}`

const orNull = async <T>(read: Promise<T>): Promise<T | null> => {
  try {
    return await read
  } catch (error) {
    if (hostErrorFromUnknown(error).code === 'not-found') return null
    throw error
  }
}

/**
 * Nothing is stored before the first edit, so a draft that only reads leaves no trace. One `over`
 * another starts from that draft's files and is kept into it.
 */
export function openProjectDraft(
  project: Pick<OpenedProject, 'id' | 'origin' | 'locationKey'>,
  { id, title, over }: { id: string; title: string; over?: ProjectDraft }
): ProjectDraft {
  let connected: Promise<DraftServices> | undefined
  const services = () =>
    (connected ??= draftServices(project).catch(error => {
      connected = undefined
      throw error
    }))
  let created: Promise<unknown> | undefined
  const create = () =>
    (created ??= Promise.all([services(), over?.root(true)])
      .then(([{ request, root }, below]) =>
        request({ domain: 'draft', request: { type: 'open', rootPath: below ?? root, id, title } })
      )
      .catch(error => {
        created = undefined
        throw error
      }))
  /** The draft as it was stored before this handle. */
  let known: Promise<DraftSummary | undefined> | undefined
  const stored = () =>
    (known ??= listProjectDrafts(project)
      .then(drafts => drafts.find(draft => draft.id === id))
      .catch(error => {
        known = undefined
        throw error
      }))
  const exists = async () => !!created || !!(await stored()) || !!created
  const forget = () => {
    created = undefined
    known = undefined
    over?.forget()
  }
  const at = async () => {
    const found = await services()
    return { ...found, rootPath: draftRoot((await over?.root(true)) ?? found.root, id) }
  }
  /** Where the draft's files are read: those below it until the draft has changes. */
  const readAt = async () => {
    if (await exists()) return at()
    const found = await services()
    return { ...found, rootPath: (await over?.root()) ?? found.root }
  }
  /**
   * Another program can finish the draft at any time, as `salp draft keep` does. The step then
   * runs once more, on what is there now.
   */
  const lasting = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step()
    } catch (error) {
      const gone = hostErrorFromUnknown(error).code === 'not-found' && (created || (await known))
      if (!gone) throw error
      forget()
      if (await stored()) throw error
      return step()
    }
  }
  return {
    id,
    forget,
    async root(stored = false) {
      if (stored) await create()
      return (await (stored ? at() : readAt())).rootPath
    },
    async readText(path) {
      const read = lasting(async () => {
        const { request, rootPath } = await readAt()
        return request({ domain: 'fs', request: { type: 'readText', rootPath, path } })
      })
      return (await orNull(read))?.contents ?? null
    },
    async readBytes(path) {
      const read = lasting(async () => {
        const { request, rootPath } = await readAt()
        return request({ domain: 'fs', request: { type: 'readBytes', rootPath, path } })
      })
      return (await orNull(read))?.contents ?? null
    },
    list: path =>
      lasting(async () => {
        const { request, rootPath } = await readAt()
        return (await request({ domain: 'fs', request: { type: 'listEntries', rootPath, path } }))
          .entries
      }),
    files: () =>
      lasting(async () => {
        const { request, rootPath } = await readAt()
        return (await request({ domain: 'fs', request: { type: 'discoverFiles', rootPath } })).paths
      }),
    search: query =>
      lasting(async () => {
        const { request, rootPath } = await readAt()
        const found = await request({
          domain: 'search',
          request: {
            type: 'search',
            rootPath,
            overlays: [],
            query: {
              caseSensitive: false,
              wholeWord: false,
              regex: false,
              includeGlobs: [],
              excludeGlobs: [],
              ...query
            }
          }
        })
        const { searchMatchesFromColumns } = await import('./searchMatchColumns')
        return searchMatchesFromColumns(found.matches)
      }),
    apply: (edits, check = false) =>
      lasting(async () => {
        await create()
        const { request, rootPath } = await at()
        const { paths, check: found } = await request({
          domain: 'draft',
          request: { type: 'apply', rootPath, edits, check }
        })
        return { paths, ...(found ? { check: found } : {}) }
      }),
    async changes({ since, contents = false, known: has } = {}) {
      if (!(await exists())) return []
      const { request, rootPath } = await at()
      const changes = request({
        domain: 'draft',
        request: {
          type: 'changes',
          rootPath,
          contents,
          ...(since ? { since } : {}),
          ...(has?.length ? { known: has } : {})
        }
      })
      const found = await orNull(changes)
      // Another program removed the draft, or only `since` is missing.
      if (!found) forget()
      return found?.changes ?? []
    },
    check: () =>
      lasting(async () => {
        if (!(await exists())) return { introduced: [], filesChecked: 0, elapsedMs: 0 }
        const { request, rootPath } = await at()
        const { type: _type, ...check } = await request({
          domain: 'draft',
          request: { type: 'check', rootPath }
        })
        return check
      }),
    lint: () =>
      lasting(async () => {
        const { request, rootPath } = await readAt()
        const { type: _type, ...report } = await request({
          domain: 'lint',
          request: { type: 'run', rootPath, fix: 'none', noCache: false }
        })
        return report
      }),
    keep: (paths, prefer) =>
      lasting(async () => {
        if (!(await exists())) return { written: [], deleted: [], conflicts: [] }
        const { request, rootPath } = await at()
        const { type: _type, ...kept } = await request({
          domain: 'draft',
          request: {
            type: 'keep',
            rootPath,
            ...(paths ? { paths: [...paths] } : {}),
            ...(prefer ? { prefer } : {})
          }
        })
        return kept
      }),
    discard: paths =>
      lasting(async () => {
        if (!(await exists())) return
        const { request, rootPath } = await at()
        await request({
          domain: 'draft',
          request: { type: 'discard', rootPath, ...(paths ? { paths: [...paths] } : {}) }
        })
        if (!paths) forget()
      }),
    checkpoint: name =>
      lasting(async () => {
        await create()
        const { request, rootPath } = await at()
        await request({
          domain: 'draft',
          request: { type: 'checkpoint', rootPath, checkpoint: name }
        })
      }),
    async restore(name) {
      if (!(await exists())) return false
      const { request, rootPath } = await at()
      const restored = request({
        domain: 'draft',
        request: { type: 'restore', rootPath, checkpoint: name }
      })
      return (await orNull(restored)) !== null
    },
    folder: () =>
      lasting(async () => {
        await create()
        const { request, rootPath } = await at()
        const { path, taken } = await request({
          domain: 'draft',
          request: { type: 'materialize', rootPath }
        })
        return { path, taken }
      }),
    async hasFolder() {
      return !!(await stored())?.folder
    },
    build: options =>
      lasting(async () => {
        await create()
        const { requestAtPath: request, rootPath } = await at()
        const { sessionId } = await request({
          domain: 'build',
          request: { type: 'openSession', path: rootPath, options }
        })
        try {
          const { type: _type, ...stats } = await request({
            domain: 'build',
            request: { type: 'buildSession', sessionId }
          })
          return stats
        } finally {
          await request({ domain: 'build', request: { type: 'disposeSession', sessionId } })
        }
      }),
    language: () =>
      lasting(async () => {
        const { requestAtPath, rootPath } = await readAt()
        const [{ openLanguageSession }, { createServiceClient }] = await Promise.all([
          import('./languageSession'),
          import('./serviceClient')
        ])
        const client: ServiceClient = {
          ...createServiceClient({
            invoke: () => Promise.reject(new Error('The draft addresses requests itself.'))
          }),
          request: requestAtPath
        }
        return (await openLanguageSession(client, { path: rootPath, skipProtocolCheck: true }))
          .connection
      })
  }
}
