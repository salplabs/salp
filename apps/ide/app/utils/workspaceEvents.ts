import type { BuildChange, ProjectFileSystem, ProjectSession } from '@salplabs/ide-runtime/protocol'
import { StaleProjectOperation } from './projectOperation'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

/**
 * Shared workspace mutation events — one source of truth for session overlays,
 * LSP snapshot updates, and optional watch-build scheduling.
 */
type WorkspaceMutationKind = 'save' | 'change' | 'add' | 'unlink' | 'rename' | 'mkdir' | 'rescan'

export type WorkspaceMutation = {
  kind: WorkspaceMutationKind
  path: string
  /** New path for rename. */
  to?: string
  /** File text for save/change/add; `null` means remove from LSP snapshot. */
  content?: string | null
}

type WorkspaceMutationSinks = {
  session: ProjectSession
  fs: ProjectFileSystem
  isCurrent?: () => boolean
  notifyLsp: (path: string, source: string | null, revision?: number) => Promise<void>
  notifyLspBatch?: (
    changes: readonly { path: string; source: string | null; revision?: number }[]
  ) => Promise<void>
  scheduleWatch?: () => void
}

export function isBinaryProjectAsset(path: string): boolean {
  return /\.(?:mcstructure|png|tga|jpe?g|webp|ogg|fsb|wav|bin|dat)$/i.test(path)
}

/** Binary assets the language index lists, so references to them resolve. */
export function isPathIndexedBinaryAsset(
  path: string,
  isWorld: (path: string) => boolean
): boolean {
  return isBinaryProjectAsset(path) && !isWorld(path)
}

/** Binary assets whose bytes the language index reads (`indexes_binary_contents`). */
export function isIndexedBinaryAsset(path: string, isWorld: (path: string) => boolean): boolean {
  return /\.mcstructure$/i.test(path) && !isWorld(path)
}

/** The files of a world outside `worlds/`. Packs may have `db` folders of their own. */
const WORLD_FILE =
  /(?:^|\/)(?:level\.dat(?:_old)?|levelname\.txt|db\/(?:CURRENT|LOCK|LOG(?:\.old)?|MANIFEST-\d+|\d+\.(?:ldb|log|sst|dbtmp)))$/i

/** A world's own files, which are no pack sources. */
export function isWorldProjectAsset(path: string): boolean {
  const normalized = normalizeDocumentPath(path)
  return /^worlds(?:\/|$)/i.test(normalized) || WORLD_FILE.test(normalized)
}

/** A pack may also have db or worlds folders, pack lists and world icons.
 * Only these ambiguous paths need a configuration read, once per batch. */
export async function configuredWorldFilter(
  fs: ProjectFileSystem,
  paths: readonly string[],
  onUnavailable?: () => void
) {
  const ambiguous = (path: string) =>
    /(?:^|[\\/])(?:(?:db|worlds)(?:[\\/]|$)|(?:world_(?:behavior|resource)_packs\.json|world_icon\.jpeg)$)/i.test(
      path
    )
  if (!paths.some(path => ambiguous(path) && !isWorldProjectAsset(path))) return isWorldProjectAsset
  // The mutation has already happened. An unreadable config can only withhold
  // ambiguous paths from the index, not turn that write into a reported failure.
  const roots = await import('@salplabs/ide-runtime/browser/shell')
    .then(({ configuredWorldDirectories }) => configuredWorldDirectories(fs, 'throw'))
    .catch(() => {
      onUnavailable?.()
      return null
    })
  return (path: string) =>
    isWorldProjectAsset(path) ||
    (ambiguous(path) && (!roots || roots.some(root => documentPathSuffix(path, root) !== null)))
}

/** Map UI mutations into session BuildChange ops. */
export function mutationsToBuildChanges(mutations: WorkspaceMutation[]): BuildChange[] {
  const changes: BuildChange[] = []
  for (const mutation of mutations) {
    switch (mutation.kind) {
      case 'unlink':
        changes.push({ path: mutation.path, kind: 'remove' })
        break
      case 'rename':
        changes.push({ path: mutation.path, kind: 'remove' })
        if (mutation.to) {
          changes.push({
            path: mutation.to,
            kind: mutation.content != null ? 'overlay' : 'upsert',
            source: mutation.content ?? undefined
          })
        }
        break
      case 'mkdir':
        changes.push({ path: mutation.path, kind: 'directory' })
        break
      case 'rescan':
        changes.push({ path: mutation.path, kind: 'rescan' })
        break
      case 'save':
        changes.push({ path: mutation.path, kind: 'upsert' })
        break
      case 'change':
        changes.push({
          path: mutation.path,
          kind: 'overlay',
          source: mutation.content ?? undefined
        })
        break
      case 'add':
        if (mutation.content != null) {
          changes.push({ path: mutation.path, kind: 'overlay', source: mutation.content })
        } else {
          changes.push({ path: mutation.path, kind: 'upsert' })
        }
        break
    }
  }
  return changes
}

/** Apply mutations to the build session, LSP index, and optional watch build. */
export async function dispatchWorkspaceMutations(
  sinks: WorkspaceMutationSinks,
  mutations: WorkspaceMutation[]
): Promise<void> {
  const assertCurrent = () => {
    if (sinks.isCurrent?.() === false) throw new StaleProjectOperation()
  }
  const notify = async (path: string, source: string | null, revision?: number) => {
    assertCurrent()
    await sinks.notifyLsp(path, source, revision)
    assertCurrent()
  }
  assertCurrent()
  if (mutations.length === 0) {
    return
  }
  let unavailable = false
  const isWorld = await configuredWorldFilter(
    sinks.fs,
    mutations.flatMap(m => (m.to ? [m.path, m.to] : [m.path])),
    () => {
      unavailable = true
    }
  )
  assertCurrent()
  // Binary assets and world database paths have no text source for the
  // incremental pack build session. Sending them through it can make the
  // browser WASM session fail with an opaque `unreachable` error. Their
  // previews read bytes/database records directly, so the build session can
  // discover these paths on its next full scan.
  const source = (path: string) => !isBinaryProjectAsset(path) && !isWorld(path)
  const sessionMutations = mutations.flatMap<WorkspaceMutation>(mutation => {
    const { kind, path, to, content } = mutation
    if (kind !== 'rename' || !to) return source(path) ? [mutation] : []
    // A rename across the world boundary still adds or removes a pack source.
    if (!source(path))
      return source(to) ? [{ kind: 'add', path: to, content: content ?? null }] : []
    return source(to) ? [mutation] : [{ kind: 'unlink', path }]
  })
  const changes = mutationsToBuildChanges(sessionMutations)
  let revision: number | undefined
  if (changes.length > 0) {
    const delta = await sinks.session.applyChanges(changes)
    assertCurrent()
    revision = delta?.revision
  }
  const notifications: Array<{ path: string; source: string | null; revision?: number }> = []
  const enqueue = (path: string, source: string | null) => {
    notifications.push({ path, source, revision })
  }
  for (const mutation of sessionMutations) {
    if (mutation.kind === 'mkdir') {
      continue
    }
    if (mutation.kind === 'rescan') {
      continue
    }
    if (mutation.kind === 'unlink') {
      enqueue(mutation.path, null)
      continue
    }
    if (mutation.kind === 'rename') {
      enqueue(mutation.path, null)
      if (mutation.to) {
        enqueue(mutation.to, mutation.content ?? null)
      }
      continue
    }
    if (mutation.content !== undefined) {
      enqueue(mutation.path, mutation.content)
    }
  }
  // The language index lists every binary asset by path, so it hears which
  // ones come and go. It also reads structure bytes (jigsaw connectors,
  // previews) and loads them itself: it only needs to hear that they changed.
  for (const mutation of mutations) {
    if (sessionMutations.includes(mutation)) continue
    const { kind, path, to } = mutation
    if (kind === 'rename' || kind === 'unlink') {
      // A vanished path can be removed even when configuration cannot tell
      // us whether it was a pack source. No world contents are published.
      if (
        isPathIndexedBinaryAsset(path, isWorld) ||
        (unavailable && isWorld(path) && !isWorldProjectAsset(path))
      )
        enqueue(path, null)
      if (to && isPathIndexedBinaryAsset(to, isWorld)) enqueue(to, '')
    } else if (
      (kind === 'add' && isPathIndexedBinaryAsset(path, isWorld)) ||
      ((kind === 'save' || kind === 'change') && isIndexedBinaryAsset(path, isWorld))
    )
      enqueue(path, '')
  }
  assertCurrent()
  if (notifications.length && sinks.notifyLspBatch) {
    await sinks.notifyLspBatch(notifications)
    assertCurrent()
  } else
    for (const change of notifications) await notify(change.path, change.source, change.revision)
  assertCurrent()
  sinks.scheduleWatch?.()
}
