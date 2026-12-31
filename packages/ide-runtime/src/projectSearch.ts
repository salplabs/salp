import type { SearchQuery } from '@salplabs/protocol'
import type { ProjectSearch, ProjectSearchQuery, SearchDocument } from './contracts'
import { retainSearchSession } from './retainedSearch'
import { detectRuntimeKind } from './runtimeKind'
import { HostFailure } from './protocol'
import { searchMatchesFromColumns } from './searchMatchColumns'

function withExpectedRevision(
  query: ProjectSearchQuery,
  revision: (() => number) | undefined
): SearchQuery {
  return {
    pattern: query.pattern,
    caseSensitive: query.caseSensitive ?? false,
    wholeWord: query.wholeWord ?? false,
    regex: query.regex ?? false,
    includeGlobs: [...(query.includeGlobs ?? [])],
    excludeGlobs: [...(query.excludeGlobs ?? [])],
    expectedRevision: revision?.() ?? query.expectedRevision
  }
}

/** Overlay-only deltas; disk text stays on the host/session side. */
async function overlayDocuments(options: {
  overlayPaths?: () => string[]
  readSource?: (path: string) => Promise<string | undefined>
}): Promise<SearchDocument[]> {
  // Dirty overlays are typically a small set; Promise.all is enough without a concurrency cap.
  const paths = [...new Set(options.overlayPaths?.() ?? [])]
  const documents = await Promise.all(
    paths.map(async path => {
      const source = await options.readSource?.(path)
      return source === undefined ? undefined : { path, source }
    })
  )
  return documents.filter((document): document is SearchDocument => document !== undefined)
}

/** Preserve interactive invocation order across asynchronous overlay preparation. */
function searchInvocationGuard() {
  let generation = 0
  return (supersede = false) => {
    const expected = supersede ? ++generation : null
    return {
      generation: expected ?? undefined,
      assertCurrent() {
        if (expected !== null && expected !== generation) {
          throw new HostFailure({
            code: 'cancelled',
            message: 'search was superseded by a newer query',
            paths: [],
            causes: []
          })
        }
      }
    }
  }
}

/**
 * Both hosts use Rust's source search engine over session/disk + overlay deltas.
 * Replacement still receives explicit document snapshots for the paths being edited.
 */
export async function createProjectSearch(options: {
  rootPath?: string
  directoryHandle?: FileSystemDirectoryHandle
  readSource?: (path: string) => Promise<string | undefined>
  overlayPaths?: () => string[]
  /** Workspace controller revision observed by the IDE when issuing search. */
  revision?: () => number
}): Promise<ProjectSearch> {
  const beginFind = searchInvocationGuard()
  let request: import('./serviceClient').ServiceClient['request']
  let isClosed = () => false
  let rootPath = options.rootPath ?? ''
  if (detectRuntimeKind() === 'tauri') {
    if (!options.rootPath) throw new Error('Native project search requires a root path')
    request = (await import('./tauriServiceTransport')).tauriServiceRequest
  } else {
    if (!options.directoryHandle)
      throw new Error('Browser project search requires a directory handle')
    const { languageService } = await import('./languageOps')
    const client = languageService(options.directoryHandle)
    request = client.request
    isClosed = client.isClosed
    rootPath = ''
  }
  const session = retainSearchSession(
    () =>
      request({ domain: 'search', request: { type: 'openSession', rootPath } }).then(
        result => result.sessionId
      ),
    async sessionId => {
      if (!isClosed())
        await request({ domain: 'search', request: { type: 'closeSession', sessionId } })
    }
  )
  return {
    dispose: () => session.dispose(),
    async find(query, findOptions) {
      const { assertCurrent, generation } = beginFind(findOptions?.supersede)
      const wire = withExpectedRevision(query, options.revision)
      const [sessionId, overlays] = await Promise.all([session.get(), overlayDocuments(options)])
      assertCurrent()
      const result = await request({
        domain: 'search',
        request: {
          type: 'searchSession',
          sessionId,
          overlays,
          query: wire,
          liveRevision: wire.expectedRevision ?? 0,
          supersede: findOptions?.supersede ?? false,
          supersedeGeneration: generation
        }
      })
      assertCurrent()
      return searchMatchesFromColumns(result.matches)
    },
    async planReplace(query, replacement, documents) {
      const wire = withExpectedRevision(query, options.revision)
      return (
        await request({
          domain: 'search',
          request: {
            type: 'planReplace',
            documents,
            query: wire,
            replacement,
            liveRevision: wire.expectedRevision ?? 0
          }
        })
      ).replacements
    }
  }
}
