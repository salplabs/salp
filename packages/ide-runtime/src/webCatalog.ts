import type { DirectoryEntriesHandle } from './directoryListings'
import {
  getDirectoryHandle,
  loadCatalogMeta,
  queryHandlePermission,
  updateCatalogMeta,
  type CatalogMeta,
  type StoredHandleRecord
} from './catalogStore'
import type { ProjectCatalogEntry, LinkedLibraryEntry } from './contracts'
import { directoryHasConfig, getOpfsProjectsDir } from './directoryHandles'

import { permissionFromState } from './permissions'
import {
  makeId,
  PROJECTS_LOCK,
  setupLock,
  OPFS_PROJECT_LOCATION_PREFIX,
  catalogLocationKey,
  resolveOpfsProjectHandle,
  verifyProjectDirectory,
  resolveWebProjectDirectoryHandle
} from './webProjectLocation'

let catalogScan = 0

const PROJECT_DISCOVERY_BATCH_SIZE = 8

async function* configuredProjectDirectories(
  entries: AsyncIterable<[string, FileSystemHandle]>,
  signal?: AbortSignal
): AsyncGenerator<[string, FileSystemDirectoryHandle | null]> {
  let pending: Promise<[string, FileSystemDirectoryHandle | null] | undefined>[] = []
  const finishBatch = async () => {
    const results = await Promise.all(pending)
    signal?.throwIfAborted()
    pending = []
    return results.filter(result => result !== undefined)
  }

  for await (const [name, handle] of entries) {
    signal?.throwIfAborted()
    if (handle.kind !== 'directory') continue
    const projectHandle = handle as FileSystemDirectoryHandle
    pending.push(
      directoryHasConfig(projectHandle).then(
        valid => (valid ? [name, projectHandle] : undefined),
        // A failed probe cannot establish that an existing project is gone.
        () => [name, null]
      )
    )
    if (pending.length === PROJECT_DISCOVERY_BATCH_SIZE) {
      yield* await finishBatch()
    }
  }
  if (pending.length) {
    yield* await finishBatch()
  }
}

async function discoverProjects(baseline: CatalogMeta, signal?: AbortSignal) {
  // Map replacement preserves the order of saved entries. New projects follow in scan order.
  const projects = new Map<string, ProjectCatalogEntry>()
  for (const project of baseline.projects) {
    const key = catalogLocationKey(project)
    if (!projects.has(key)) projects.set(key, project)
  }
  const stagedHandles = new Map<string, StoredHandleRecord>()
  const scanned = new Set<string>()
  const seen = new Set<string>()

  async function scan(root: FileSystemDirectoryHandle, library?: LinkedLibraryEntry) {
    const entries = (root as DirectoryEntriesHandle).entries
    if (typeof entries !== 'function') return
    if (library) scanned.add(library.id)
    const origin = library ? 'fsa-library' : 'opfs'
    const prefix = library ? `library:${library.id}/projects/` : OPFS_PROJECT_LOCATION_PREFIX
    for await (const [name, handle] of configuredProjectDirectories(entries.call(root), signal)) {
      const locationKey = prefix + name
      const key = catalogLocationKey({ origin, locationKey })
      // An inconclusive probe leaves the saved entry for normal validation.
      if (library) seen.add(key)
      if (!handle) continue
      const existing = projects.get(key)
      const createdAt = existing?.createdAt ?? library?.createdAt ?? Date.now()
      const project: ProjectCatalogEntry = existing
        ? { ...existing, permission: 'granted', valid: true, error: undefined }
        : {
            id: makeId(library ? 'libproj' : 'opfs'),
            name,
            origin,
            locationKey,
            ...(library && { libraryId: library.id }),
            lastOpenedAt: library?.lastUsedAt ?? createdAt,
            createdAt,
            permission: 'granted',
            valid: true
          }
      projects.set(key, project)
      stagedHandles.set(project.id, { id: project.id, kind: 'project', handle })
    }
  }

  const local = await getOpfsProjectsDir(false).catch(() => null)
  if (local) await scan(local)
  signal?.throwIfAborted()
  for (const library of baseline.libraries) {
    signal?.throwIfAborted()
    const root = await getDirectoryHandle(library.id)
    if (!root || permissionFromState(await queryHandlePermission(root)) !== 'granted') continue
    let directory: FileSystemDirectoryHandle
    try {
      directory = await root.getDirectoryHandle('projects')
    } catch {
      continue
    }
    await scan(directory, library)
  }
  signal?.throwIfAborted()
  for (const [key, project] of projects) {
    if (
      project.origin === 'fsa-library' &&
      project.libraryId &&
      scanned.has(project.libraryId) &&
      !seen.has(key)
    )
      projects.delete(key)
  }
  return { projects: [...projects.values()], stagedHandles }
}

function sameCatalogEntry(a: ProjectCatalogEntry, b: ProjectCatalogEntry): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.origin === b.origin &&
    a.locationKey === b.locationKey &&
    a.libraryId === b.libraryId &&
    a.favorite === b.favorite &&
    a.lastOpenedAt === b.lastOpenedAt &&
    a.createdAt === b.createdAt &&
    a.permission === b.permission &&
    a.valid === b.valid &&
    a.error === b.error
  )
}

/** Merge validation into current metadata without undoing foreground edits.
 * Entries removed while scanning stay removed; newly linked folders and opened
 * projects survive, and user-owned names/favorites/recency always win.
 */
function reconcileCatalog(current: CatalogMeta, baseline: CatalogMeta, scanned: CatalogMeta): void {
  const before = new Map(baseline.projects.map(project => [project.id, project]))
  const observed = new Map(scanned.projects.map(project => [project.id, project]))
  const libraries = new Map(current.libraries.map(library => [library.id, library]))
  const originalLibraries = new Map(baseline.libraries.map(library => [library.id, library]))
  const projects = current.projects.flatMap(project => {
    const original = before.get(project.id)
    if (!original || catalogLocationKey(original) !== catalogLocationKey(project)) return [project]
    const checked = observed.get(project.id)
    if (!checked) {
      // Only a completed linked-library scan removes entries. Preserve an
      // entry changed concurrently and let the next refresh validate it.
      return sameCatalogEntry(project, original) ? [] : [project]
    }
    // A foreground open may have validated access after this scan started.
    if (
      project.lastOpenedAt !== original.lastOpenedAt ||
      project.permission !== original.permission ||
      project.valid !== original.valid ||
      project.error !== original.error
    )
      return [project]
    return [
      { ...project, permission: checked.permission, valid: checked.valid, error: checked.error }
    ]
  })
  const locations = new Set(projects.map(catalogLocationKey))
  const originalLocations = new Set(baseline.projects.map(catalogLocationKey))
  for (const project of scanned.projects) {
    const key = catalogLocationKey(project)
    if (originalLocations.has(key) || locations.has(key)) continue
    if (project.origin === 'opfs' && current.pendingOpfs?.includes(project.locationKey)) continue
    if (project.libraryId) {
      const original = originalLibraries.get(project.libraryId)
      if (!original || libraries.get(original.id)?.locationKey !== original.locationKey) continue
    }
    projects.push(project)
    locations.add(key)
  }
  current.projects = projects
  const checkedLibraries = new Map(scanned.libraries.map(library => [library.id, library]))
  current.libraries = current.libraries.map(library => {
    const checked = checkedLibraries.get(library.id)
    return checked && originalLibraries.get(library.id)?.locationKey === library.locationKey
      ? { ...library, permission: checked.permission }
      : library
  })
}

/** A saved project whose folder, permission and config were read, and its folder. */
export type CheckedWebProject = {
  entry: ProjectCatalogEntry
  /** Null unless the project can be opened as it is. */
  handle: FileSystemDirectoryHandle | null
  /** When the check began. */
  checkedAt: number
}

/** Check one saved project without requesting a permission grant or scanning other folders. */
export async function checkWebCatalogProject(
  project: ProjectCatalogEntry
): Promise<CheckedWebProject> {
  const checkedAt = Date.now()
  return { ...(await inspectProject(project, 'startup')), checkedAt }
}

function inaccessibleProject(project: ProjectCatalogEntry, error: unknown): ProjectCatalogEntry {
  return {
    ...project,
    permission: 'unknown',
    error: error instanceof Error ? error.message : String(error)
  }
}

async function inspectProject(
  project: ProjectCatalogEntry,
  check: 'startup' | 'scan'
): Promise<Omit<CheckedWebProject, 'checkedAt'>> {
  try {
    const handle = await resolveWebProjectDirectoryHandle(project)
    if (!handle)
      return {
        entry: { ...project, permission: 'missing', valid: false, error: 'Handle missing' },
        handle: null
      }
    // Overlap the two reads only for the project blocking startup.
    const config = check === 'startup' ? directoryHasConfig(handle) : undefined
    void config?.catch(() => undefined)
    const permission = permissionFromState(await queryHandlePermission(handle))
    if (permission !== 'granted') return { entry: { ...project, permission }, handle: null }
    const valid = await (config ?? directoryHasConfig(handle))
    return {
      entry: { ...project, permission, valid, error: valid ? undefined : 'Missing config.json' },
      handle: valid ? handle : null
    }
  } catch (error) {
    return {
      entry: inaccessibleProject(project, error),
      handle: null
    }
  }
}

/** What the page reads about the remembered project before the workbench has loaded. */
type WebStartup = {
  projectId: string
  catalog: Promise<CatalogMeta>
  /** Null when the catalog does not list the project any more. */
  project: Promise<CheckedWebProject | null>
}

let startup: WebStartup | null = null

/** Read the catalog and check the remembered project once, for everyone who needs them. */
export function beginWebStartup(projectId: string): WebStartup {
  const catalog = loadCatalogMeta()
  const project = catalog.then(({ projects }) => {
    const entry = projects.find(entry => entry.id === projectId)
    return entry ? checkWebCatalogProject(entry) : null
  })
  // Whoever takes the record reports a catalog that cannot be read.
  void project.catch(() => undefined)
  return (startup = { projectId, catalog, project })
}

/** The first catalog scan takes the record. Everything later reads anew. */
export function takeWebStartup(): WebStartup | null {
  const taken = startup
  startup = null
  return taken
}

/** Publish saved metadata before filesystem discovery and permission checks. */
export async function listWebCatalog(
  options: {
    onMetadata?: (catalog: CatalogMeta) => void | Promise<void>
    signal?: AbortSignal
    /** The catalog, if it has just been read. */
    metadata?: Promise<CatalogMeta>
  } = {}
): Promise<CatalogMeta> {
  const scan = ++catalogScan
  const baseline = await (options.metadata ?? loadCatalogMeta())
  options.signal?.throwIfAborted()
  // A remembered project is verified first; unrelated discovery starts afterward.
  await options.onMetadata?.({
    projects: baseline.projects.map(project => ({ ...project })),
    libraries: baseline.libraries.map(library => ({ ...library }))
  })
  options.signal?.throwIfAborted()
  const { projects, stagedHandles } = await discoverProjects(baseline, options.signal)
  const savedIds = new Set(baseline.projects.map(project => project.id))
  const checkedProjects = await Promise.all(
    projects.map(async project => {
      const discovered = stagedHandles.get(project.id)?.handle
      if (!discovered) return (await inspectProject(project, 'scan')).entry
      try {
        // Preserve the saved identity used to confirm a future deletion.
        const stored = savedIds.has(project.id) ? await getDirectoryHandle(project.id) : null
        if (stored) {
          stagedHandles.delete(project.id)
          await verifyProjectDirectory(stored, discovered)
        }
        // Discovery already checked config. Only linked projects need a permission check.
        if (project.origin === 'opfs') return project
        return {
          ...project,
          permission: permissionFromState(await queryHandlePermission(discovered))
        }
      } catch (error) {
        if (savedIds.has(project.id)) stagedHandles.delete(project.id)
        return inaccessibleProject(project, error)
      }
    })
  )
  const libraries = await Promise.all(
    baseline.libraries.map(async library => {
      try {
        const handle = await getDirectoryHandle(library.id)
        const permission = handle
          ? permissionFromState(await queryHandlePermission(handle))
          : ('missing' as const)
        return { ...library, permission }
      } catch {
        return { ...library, permission: 'unknown' as const }
      }
    })
  )
  options.signal?.throwIfAborted()
  const meta: CatalogMeta = { projects: checkedProjects, libraries }
  const publish = () => {
    const writes = [...stagedHandles.values()]
    return updateCatalogMeta(current => {
      if (options.signal?.aborted || scan !== catalogScan) {
        writes.length = 0
        return
      }
      reconcileCatalog(current, baseline, meta)
    }, writes)
  }
  const newFolders = meta.projects.filter(
    project => project.origin === 'opfs' && !savedIds.has(project.id)
  )
  if (!newFolders.length || !navigator.locks?.request) return publish()
  // Scaffolding or import may have failed while this scan waited for
  // linked folders. Only publish new paths that still exist at commit.
  return navigator.locks.request(PROJECTS_LOCK, async () => {
    for (const project of newFolders) {
      options.signal?.throwIfAborted()
      const discovered = stagedHandles.get(project.id)?.handle
      if (!discovered) continue
      const ready = await navigator.locks.request(
        setupLock(discovered.name),
        { ifAvailable: true },
        async lock => {
          if (!lock) return false
          const current = await resolveOpfsProjectHandle(discovered.name).catch(() => null)
          return current && current.isSameEntry(discovered).catch(() => false)
        }
      )
      if (!ready) stagedHandles.delete(project.id)
    }
    meta.projects = meta.projects.filter(
      project =>
        project.origin !== 'opfs' || savedIds.has(project.id) || stagedHandles.has(project.id)
    )
    return publish()
  })
}
