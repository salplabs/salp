import type { BuildChange, ProjectFileSystem, ProjectSession } from '@salplabs/ide-runtime/protocol'
import { StaleProjectOperation } from '~/project/projectOperation'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

type LiveText = { snapshot(): { readonly source: string } }
type OpenText = { snapshot(): { readonly source: string; readonly dirty: boolean } }
export type WorkspaceMutation = { path: string } & (
  | { kind: 'rename'; to: string; content?: string | null; document?: OpenText }
  | { kind: 'save'; content?: string | null; document?: LiveText }
  | { kind: 'add'; content?: string | null }
  | { kind: 'unlink' | 'mkdir' | 'rescan' }
)

type WorkspaceMutationSinks = {
  session: Pick<ProjectSession, 'applyChanges'>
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

/** The files of a world outside `worlds/`. Packs may have `db` folders of their own. */
const WORLD_FILE =
  /(?:^|\/)(?:level\.dat(?:_old)?|levelname\.txt|db\/(?:CURRENT|LOCK|LOG(?:\.old)?|MANIFEST-\d+|\d+\.(?:ldb|log|sst|dbtmp)))$/i

/** A world's own files, which are no pack sources. */
function isWorldProjectAsset(path: string): boolean {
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

/** Apply mutations to the build session, LSP index, and optional watch build. */
export async function dispatchWorkspaceMutations(
  sinks: WorkspaceMutationSinks,
  mutations: WorkspaceMutation[]
): Promise<void> {
  const assertCurrent = () => {
    if (sinks.isCurrent?.() === false) throw new StaleProjectOperation()
  }
  assertCurrent()
  if (!mutations.length) return
  let unavailable = false
  const isWorld = await configuredWorldFilter(
    sinks.fs,
    mutations.flatMap(m => (m.kind === 'rename' ? [m.path, m.to] : [m.path])),
    () => {
      unavailable = true
    }
  )
  assertCurrent()
  type Notification = { path: string; source: string | null; revision?: number }
  const text: Notification[] = []
  const assets: Notification[] = []
  const changes: BuildChange[] = []

  // Classify each side of a rename independently. A pack file can enter or leave a world.
  function record(
    kind: Exclude<WorkspaceMutation['kind'], 'rename'>,
    path: string,
    content?: string | null,
    unsaved = false
  ) {
    if (isWorld(path)) {
      if (kind === 'unlink' && unavailable && !isWorldProjectAsset(path))
        assets.push({ path, source: null })
      return
    }
    if (isBinaryProjectAsset(path)) {
      // The index reads structure bytes itself. Other assets only have names in it.
      if (kind === 'unlink') assets.push({ path, source: null })
      else if (kind === 'add' || (kind === 'save' && /\.mcstructure$/i.test(path)))
        assets.push({ path, source: '' })
      return
    }
    if (kind === 'mkdir' || kind === 'rescan') {
      changes.push({ path, kind: kind === 'mkdir' ? 'directory' : 'rescan' })
      return
    }
    if (kind === 'unlink') {
      changes.push({ path, kind: 'remove' })
      text.push({ path, source: null })
      return
    }
    // An overlay outlives its file, so text that is on disk must not become one.
    changes.push(
      unsaved ? { path, kind: 'overlay', source: content ?? undefined } : { path, kind: 'upsert' }
    )
    if (content !== undefined) text.push({ path, source: content })
  }
  // A save or move can wait behind edits. Read open documents only when sending this batch.
  for (const mutation of mutations) {
    const { kind, path } = mutation
    const content = 'content' in mutation ? mutation.content : undefined
    if (kind === 'rename') {
      record('unlink', path)
      const live = mutation.document?.snapshot()
      record('add', mutation.to, live?.source ?? content ?? null, live?.dirty)
    } else if (kind === 'save' && mutation.document) {
      const { source } = mutation.document.snapshot()
      record('save', path, source, source !== content)
    } else record(kind, path, content)
  }

  const revision = changes.length
    ? (await sinks.session.applyChanges(changes))?.revision
    : undefined
  assertCurrent()
  const notifications = text.concat(assets)
  if (notifications.length && sinks.notifyLspBatch) {
    for (const entry of notifications) entry.revision = revision
    await sinks.notifyLspBatch(notifications)
    assertCurrent()
  } else
    for (const { path, source } of notifications) {
      await sinks.notifyLsp(path, source, revision)
      assertCurrent()
    }
  sinks.scheduleWatch?.()
}
