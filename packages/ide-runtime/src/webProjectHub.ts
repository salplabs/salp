import { uniqueKey } from '@salplabs/json-source'
import { portableFolderName } from './paths'
import {
  ensureHandlePermission,
  getDirectoryHandle,
  loadCatalogMeta,
  queryHandlePermission,
  updateCatalogMeta,
  type CatalogMeta,
  type StoredHandleRecord
} from './catalogStore'
import type {
  BuildOptions,
  LinkedLibraryEntry,
  OpenedProject,
  ProjectCatalogEntry,
  ProjectFileSystem,
  ProjectHubCapabilities,
  ProjectOriginKind,
  SalpBuildMode,
  ScaffoldOptions
} from './contracts'
import {
  createHandleFileSystem,
  directoryHasConfig,
  getOpfsProjectsDir,
  getOrCreateChildDirectory,
  type DirectoryEntriesHandle
} from './handleFs'
import { setUpFolder, type ConfirmFolderSetup } from './folderSetup'
import { permissionFromState } from './permissions'
import { pickProjectDirectory } from './directoryPicker'
import { isFileSystemAccessSupported } from './runtimeKind'

async function openWebProjectSession(
  ...args: Parameters<typeof import('./webAdapter').openWebProjectSession>
): ReturnType<typeof import('./webAdapter').openWebProjectSession> {
  const { openWebProjectSession: open } = await import('./webAdapter')
  return open(...args)
}

async function scaffoldWebProject(
  ...args: Parameters<typeof import('./webAdapter').scaffoldWebProject>
): ReturnType<typeof import('./webAdapter').scaffoldWebProject> {
  const { scaffoldWebProject: scaffold } = await import('./webAdapter')
  return scaffold(...args)
}

function now(): number {
  return Date.now()
}

async function defaultScaffoldOptions(name: string): Promise<ScaffoldOptions> {
  const { loadScaffoldCatalog } = await import('./webAdapter')
  const catalog = await loadScaffoldCatalog()
  return {
    name,
    packTypes: ['behaviorPack', 'resourcePack'],
    behaviorPackDependsOnResourcePack: false,
    resourcePackDependsOnBehaviorPack: false,
    description: '',
    author: '',
    targetVersion: catalog.currentStable,
    experimentalGameplay: {},
    individualFiles: [],
    addManifestMetadata: false,
    bdsProject: false
  }
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`
}

let catalogScan = 0

const PROJECTS_LOCK = 'salp.opfs.projects'
const setupLock = (name: string) => `salp.opfs.setup.${name}`
const OPFS_PROJECT_LOCATION_PREFIX = 'opfs:projects/'

// Catalog reads and edits also run in browsers without Web Locks. OPFS
// creation still requires a cross-tab reservation, so paths cannot be reused
// by the app there.
function withCatalogLock<T>(name: string, work: () => Promise<T>, mode: LockMode = 'exclusive') {
  return navigator.locks?.request ? navigator.locks.request(name, { mode }, work) : work()
}

async function isCurrentProject(
  project: Pick<ProjectCatalogEntry, 'id' | 'origin' | 'locationKey'>
) {
  const { projects } = await loadCatalogMeta()
  return projects.some(
    entry => entry.id === project.id && catalogLocationKey(entry) === catalogLocationKey(project)
  )
}

function catalogLocationKey(project: Pick<ProjectCatalogEntry, 'origin' | 'locationKey'>): string {
  return `${project.origin}:${project.locationKey}`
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

function opfsProjectName(
  project: Pick<ProjectCatalogEntry, 'origin' | 'locationKey'>
): string | null {
  if (project.origin !== 'opfs' || !project.locationKey.startsWith(OPFS_PROJECT_LOCATION_PREFIX)) {
    return null
  }
  const name = project.locationKey.slice(OPFS_PROJECT_LOCATION_PREFIX.length)
  return name && !name.includes('/') ? name : null
}

/** Only a missing directory proves the project is gone. Storage access can fail temporarily. */
async function resolveOpfsProjectHandle(name: string): Promise<FileSystemDirectoryHandle | null> {
  try {
    const projects = await getOpfsProjectsDir(false)
    return await projects.getDirectoryHandle(name)
  } catch (error) {
    if (error instanceof Error && error.name === 'NotFoundError') return null
    throw error
  }
}

async function verifyProjectDirectory(
  stored: FileSystemDirectoryHandle,
  current: FileSystemDirectoryHandle
) {
  if (!(await stored.isSameEntry(current))) throw new Error('The project folder has been replaced.')
}

export async function resolveWebProjectDirectoryHandle(
  project: Pick<ProjectCatalogEntry, 'id' | 'origin' | 'locationKey'>
): Promise<FileSystemDirectoryHandle | null> {
  const name = opfsProjectName(project)
  if (!name) return project.origin === 'opfs' ? null : getDirectoryHandle(project.id)
  // A stored handle can outlive a temporary outage, but also a deleted directory.
  const opfsHandle = await resolveOpfsProjectHandle(name).catch(async error => {
    const stored = await getDirectoryHandle(project.id)
    if (!stored) throw error
    return stored
  })
  if (!opfsHandle) return null
  // The folder may have been deleted and its path reused while storage
  // was opening. A same-path handle alone does not establish project identity.
  return withCatalogLock(
    PROJECTS_LOCK,
    async () => {
      const stored = await getDirectoryHandle(project.id)
      if (stored) await verifyProjectDirectory(stored, opfsHandle)
      return (await isCurrentProject(project)) ? opfsHandle : null
    },
    'shared'
  )
}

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

async function discoverOpfsProjects(
  meta: CatalogMeta,
  handles: StoredHandleRecord[],
  signal?: AbortSignal
): Promise<void> {
  let projects: FileSystemDirectoryHandle
  try {
    projects = await getOpfsProjectsDir(false)
  } catch {
    // OPFS is optional for web projects, and the projects directory may not
    // exist yet. Existing FSA/direct catalog entries remain usable.
    return
  }

  const entries = (projects as DirectoryEntriesHandle).entries
  if (typeof entries !== 'function') {
    return
  }

  const byLocation = new Map<string, ProjectCatalogEntry>()
  for (const project of meta.projects) {
    const key = catalogLocationKey(project)
    if (project.origin === 'opfs' && !byLocation.has(key)) {
      byLocation.set(key, project)
    }
  }
  const discovered: ProjectCatalogEntry[] = []

  for await (const [name, projectHandle] of configuredProjectDirectories(
    entries.call(projects),
    signal
  )) {
    if (!projectHandle) continue
    const locationKey = `${OPFS_PROJECT_LOCATION_PREFIX}${name}`
    const existing = byLocation.get(catalogLocationKey({ origin: 'opfs', locationKey }))
    const createdAt = existing?.createdAt ?? now()
    const project: ProjectCatalogEntry = existing
      ? {
          ...existing,
          permission: 'granted',
          valid: true,
          error: undefined
        }
      : {
          id: makeId('opfs'),
          name,
          origin: 'opfs',
          locationKey,
          lastOpenedAt: createdAt,
          createdAt,
          permission: 'granted',
          valid: true
        }

    handles.push({ id: project.id, kind: 'project', handle: projectHandle })
    discovered.push(project)
  }

  const discoveredByLocation = new Map(
    discovered.map(project => [catalogLocationKey(project), project] as const)
  )
  const mergedByLocation = new Map<string, ProjectCatalogEntry>()
  for (const project of meta.projects) {
    const merged = discoveredByLocation.get(catalogLocationKey(project)) ?? project
    const key = catalogLocationKey(merged)
    if (!mergedByLocation.has(key)) {
      mergedByLocation.set(key, merged)
    }
  }
  for (const project of discovered) {
    const key = catalogLocationKey(project)
    if (!mergedByLocation.has(key)) {
      mergedByLocation.set(key, project)
    }
  }
  const merged = [...mergedByLocation.values()]

  const changed =
    merged.length !== meta.projects.length ||
    merged.some((project, index) => {
      const previous = meta.projects[index]
      return previous === undefined || !sameCatalogEntry(project, previous)
    })
  if (changed) {
    meta.projects = merged
  }
}

async function discoverLinkedLibraryProjects(
  meta: CatalogMeta,
  handles: StoredHandleRecord[],
  signal?: AbortSignal
): Promise<void> {
  const byLocation = new Map<string, ProjectCatalogEntry>()
  for (const project of meta.projects) {
    if (project.origin === 'fsa-library' && !byLocation.has(catalogLocationKey(project))) {
      byLocation.set(catalogLocationKey(project), project)
    }
  }

  const discovered: ProjectCatalogEntry[] = []
  const scannedLibraryIds = new Set<string>()
  for (const library of meta.libraries) {
    signal?.throwIfAborted()
    const libraryHandle = await getDirectoryHandle(library.id)
    if (!libraryHandle) {
      continue
    }
    const permission = permissionFromState(await queryHandlePermission(libraryHandle))
    if (permission !== 'granted') {
      continue
    }

    let projects: FileSystemDirectoryHandle
    try {
      projects = await libraryHandle.getDirectoryHandle('projects')
    } catch {
      continue
    }

    const entries = (projects as DirectoryEntriesHandle).entries
    if (typeof entries !== 'function') {
      continue
    }
    scannedLibraryIds.add(library.id)

    for await (const [name, projectHandle] of configuredProjectDirectories(
      entries.call(projects),
      signal
    )) {
      const locationKey = `library:${library.id}/projects/${name}`
      const existing = byLocation.get(
        catalogLocationKey({
          origin: 'fsa-library',
          locationKey
        })
      )
      if (!projectHandle) {
        // Keep the entry for normal validation, which reports the access error.
        if (existing) discovered.push(existing)
        continue
      }
      const createdAt = existing?.createdAt ?? library.createdAt
      const project: ProjectCatalogEntry = existing
        ? {
            ...existing,
            permission: 'granted',
            valid: true,
            error: undefined
          }
        : {
            id: makeId('libproj'),
            name,
            origin: 'fsa-library',
            locationKey,
            libraryId: library.id,
            lastOpenedAt: library.lastUsedAt,
            createdAt,
            permission: 'granted',
            valid: true
          }

      handles.push({ id: project.id, kind: 'project', handle: projectHandle })
      discovered.push(project)
    }
  }

  const discoveredByLocation = new Map(
    discovered.map(project => [catalogLocationKey(project), project] as const)
  )
  const mergedByLocation = new Map<string, ProjectCatalogEntry>()
  for (const project of meta.projects) {
    if (
      project.origin === 'fsa-library' &&
      project.libraryId &&
      scannedLibraryIds.has(project.libraryId) &&
      !discoveredByLocation.has(catalogLocationKey(project))
    ) {
      continue
    }
    const merged = discoveredByLocation.get(catalogLocationKey(project)) ?? project
    const key = catalogLocationKey(merged)
    if (!mergedByLocation.has(key)) {
      mergedByLocation.set(key, merged)
    }
  }
  for (const project of discovered) {
    const key = catalogLocationKey(project)
    if (!mergedByLocation.has(key)) {
      mergedByLocation.set(key, project)
    }
  }
  const merged = [...mergedByLocation.values()]
  const changed =
    merged.length !== meta.projects.length ||
    merged.some((project, index) => {
      const previous = meta.projects[index]
      return previous === undefined || !sameCatalogEntry(project, previous)
    })
  if (changed) {
    meta.projects = merged
  }
}

/**
 * File system for a catalog project when it is readable without user activation.
 * Returns `null` instead of prompting, so it is safe for background previews.
 */
export async function catalogProjectFileSystem(
  project: Pick<ProjectCatalogEntry, 'id' | 'origin' | 'locationKey'>
): Promise<ProjectFileSystem | null> {
  const handle = await resolveWebProjectDirectoryHandle(project)
  if (!handle) {
    return null
  }
  if (project.origin !== 'opfs' && (await queryHandlePermission(handle, 'read')) !== 'granted') {
    return null
  }
  return createHandleFileSystem(handle)
}

export function webHubCapabilities(): ProjectHubCapabilities {
  const fsa = isFileSystemAccessSupported()
  return {
    canOpenFolder: fsa,
    canCreateOpfs: typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory,
    canLinkLibrary: fsa,
    canUseNative: false,
    fileSystemAccess: fsa,
    runtime: 'web'
  }
}

/** Merge validation into current metadata without undoing foreground edits.
 * Entries removed while scanning stay removed; newly linked folders and opened
 * projects survive, and user-owned names/favorites/recency always win.
 */
function reconcileCatalog(current: CatalogMeta, baseline: CatalogMeta, scanned: CatalogMeta): void {
  const before = new Map(baseline.projects.map(project => [project.id, project]))
  const observed = new Map(scanned.projects.map(project => [project.id, project]))
  const libraries = new Map(current.libraries.map(library => [library.id, library]))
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
      const original = baseline.libraries.find(library => library.id === project.libraryId)
      if (!original || libraries.get(original.id)?.locationKey !== original.locationKey) continue
    }
    projects.push(project)
    locations.add(key)
  }
  current.projects = projects
  const originalLibraries = new Map(baseline.libraries.map(library => [library.id, library]))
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
  return { ...(await inspectProject(project)), checkedAt }
}

async function inspectProject(
  project: ProjectCatalogEntry
): Promise<Omit<CheckedWebProject, 'checkedAt'>> {
  try {
    const handle = await resolveWebProjectDirectoryHandle(project)
    if (!handle)
      return {
        entry: { ...project, permission: 'missing', valid: false, error: 'Handle missing' },
        handle: null
      }
    // The folder cannot be read without the permission, which then is the answer.
    const config = directoryHasConfig(handle)
    void config.catch(() => undefined)
    const permission = permissionFromState(await queryHandlePermission(handle))
    if (permission !== 'granted') return { entry: { ...project, permission }, handle: null }
    const valid = await config
    return {
      entry: { ...project, permission, valid, error: valid ? undefined : 'Missing config.json' },
      handle: valid ? handle : null
    }
  } catch (error) {
    return {
      entry: {
        ...project,
        permission: 'unknown',
        error: error instanceof Error ? error.message : String(error)
      },
      handle: null
    }
  }
}

/** What the page reads about the remembered project before the workbench has loaded. */
export type WebStartup = {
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
  const meta: CatalogMeta = {
    projects: baseline.projects.map(project => ({ ...project })),
    libraries: baseline.libraries.map(library => ({ ...library }))
  }
  const handles: StoredHandleRecord[] = []
  await discoverOpfsProjects(meta, handles, options.signal)
  options.signal?.throwIfAborted()
  await discoverLinkedLibraryProjects(meta, handles, options.signal)
  options.signal?.throwIfAborted()
  const stagedHandles = new Map(handles.map(record => [record.id, record]))
  const savedIds = new Set(baseline.projects.map(project => project.id))
  meta.projects = await Promise.all(
    meta.projects.map(async project => {
      try {
        // Discovery only stages directories with a config. OPFS belongs to
        // this origin, but linked projects still need a write permission check.
        const discovered = stagedHandles.get(project.id)?.handle
        if (discovered) {
          // A scan must not replace the identity used to confirm a future deletion.
          const stored = savedIds.has(project.id) ? await getDirectoryHandle(project.id) : null
          if (stored) {
            stagedHandles.delete(project.id)
            await verifyProjectDirectory(stored, discovered)
          }
          if (project.origin === 'opfs') return project
        }
        const handle = discovered ?? (await resolveWebProjectDirectoryHandle(project))
        if (!handle)
          return {
            ...project,
            permission: 'missing' as const,
            valid: false,
            error: 'Handle missing'
          }
        const permission = permissionFromState(await queryHandlePermission(handle))
        if (discovered || permission !== 'granted') return { ...project, permission }
        const valid = await directoryHasConfig(handle)
        return { ...project, permission, valid, error: valid ? undefined : 'Missing config.json' }
      } catch (error) {
        if (savedIds.has(project.id)) stagedHandles.delete(project.id)
        return {
          ...project,
          permission: 'unknown' as const,
          error: error instanceof Error ? error.message : String(error)
        }
      }
    })
  )
  meta.libraries = await Promise.all(
    meta.libraries.map(async library => {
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

/** Refresh an entry still in the catalog; false when it isn't. */
function refreshProject(meta: CatalogMeta, entry: ProjectCatalogEntry): boolean {
  const idx = meta.projects.findIndex(project => project.id === entry.id)
  if (idx < 0) return false
  // Opening refreshes access/recency, but a rename or favorite made while
  // the session opened must survive its asynchronous completion.
  const current = meta.projects[idx]!
  meta.projects[idx] = { ...entry, name: current.name, favorite: current.favorite }
  return true
}

function finishOpfsSetup(meta: CatalogMeta, locationKey: string) {
  if (!meta.pendingOpfs) return
  meta.pendingOpfs = meta.pendingOpfs.filter(key => key !== locationKey)
  if (!meta.pendingOpfs.length) delete meta.pendingOpfs
}

async function upsertProject(
  entry: ProjectCatalogEntry,
  handle: FileSystemDirectoryHandle
): Promise<void> {
  await updateCatalogMeta(
    meta => {
      if (entry.libraryId && !meta.libraries.some(library => library.id === entry.libraryId))
        throw new Error('The project folder was unlinked during setup.')
      if (entry.origin === 'opfs') finishOpfsSetup(meta, entry.locationKey)
      if (!refreshProject(meta, entry)) {
        meta.projects = meta.projects.filter(
          project => catalogLocationKey(project) !== catalogLocationKey(entry)
        )
        meta.projects.unshift(entry)
      }
    },
    [{ id: entry.id, kind: 'project', handle }]
  )
}

async function matchesStoredDirectory(
  id: string,
  handle: FileSystemDirectoryHandle,
  onInconclusive?: (error: unknown) => void
): Promise<boolean> {
  const stored = await getDirectoryHandle(id)
  if (!stored) return false
  try {
    return await stored.isSameEntry(handle)
  } catch (error) {
    if (!(error instanceof Error && error.name === 'NotFoundError')) onInconclusive?.(error)
    return false
  }
}

async function findMatchingCatalogId(
  handle: FileSystemDirectoryHandle,
  origin: ProjectOriginKind,
  libraryId?: string
): Promise<{ id: string; createdAt: number; locationKey: string; favorite?: boolean } | null> {
  const meta = await loadCatalogMeta()
  for (const project of meta.projects) {
    if (project.origin !== origin || (libraryId && project.libraryId !== libraryId)) continue
    // OPFS projects are direct children of projects/. The catalog's display
    // name may change, but a different directory name cannot be this entry.
    if (origin === 'opfs' && opfsProjectName(project) !== handle.name) continue
    if (await matchesStoredDirectory(project.id, handle)) {
      return {
        id: project.id,
        createdAt: project.createdAt,
        locationKey: project.locationKey,
        favorite: project.favorite
      }
    }
  }
  return null
}

function requireGranted(permission: PermissionState): void {
  if (permission !== 'granted') throw new Error('Permission to access this folder was not granted.')
}

async function requireHandlePermission(handle: FileSystemDirectoryHandle): Promise<void> {
  requireGranted(await ensureHandlePermission(handle))
}

/** What another tab or the user can take back after the early check. Asks for nothing. */
async function confirmPickedProject(
  project: Pick<ProjectCatalogEntry, 'id' | 'origin' | 'locationKey'>,
  handle: FileSystemDirectoryHandle
): Promise<void> {
  const [isListed, permission] = await Promise.all([
    isCurrentProject(project),
    queryHandlePermission(handle)
  ])
  if (!isListed) throw new Error('Project not found in catalog.')
  requireGranted(permission)
}

async function openFromHandle(
  handle: FileSystemDirectoryHandle,
  meta: {
    id: string
    name: string
    origin: ProjectOriginKind
    locationKey: string
    libraryId?: string
    createdAt?: number
    favorite?: boolean
  },
  options?: BuildOptions,
  /**
   * How the project relates to the catalog when the caller already knows:
   * `new` has no entry yet, `existing` reopens one. Otherwise it is matched by handle.
   */
  catalog?: 'new' | 'existing',
  /** Permission and config were read at startup. */
  checked = false
): Promise<OpenedProject> {
  if (!checked) {
    await requireHandlePermission(handle)
    if (!(await directoryHasConfig(handle))) {
      throw new Error('Selected folder is not a Salp project (missing config.json).')
    }
  }

  const matched = catalog
    ? {
        id: meta.id,
        createdAt: meta.createdAt ?? now(),
        locationKey: meta.locationKey,
        favorite: meta.favorite
      }
    : await findMatchingCatalogId(handle, meta.origin, meta.libraryId)
  const id = matched?.id ?? meta.id
  // Prefer a stable unique location key when available; basename alone is not unique.
  const locationKey =
    matched?.locationKey ?? (meta.origin === 'fsa-direct' ? `fsa:${id}` : meta.locationKey)

  // Beside the session, so the restore doesn't wait for it. Browser storage is confirmed below.
  const confirmed =
    checked && meta.origin !== 'opfs' ? confirmPickedProject(meta, handle) : undefined
  void confirmed?.catch(() => undefined)
  const session = await openWebProjectSession(handle, { ...options, lazy: true })
  const entry: ProjectCatalogEntry = {
    id,
    name: meta.name,
    origin: meta.origin,
    locationKey,
    libraryId: meta.libraryId,
    favorite: matched?.favorite ?? meta.favorite,
    lastOpenedAt: now(),
    createdAt: matched?.createdAt ?? meta.createdAt ?? now(),
    permission: 'granted',
    valid: true
  }
  if (catalog === 'existing') {
    // Config validation and lazy session startup can outlive a deletion
    // and recreation. Never hand a stale session to the editor.
    try {
      await confirmed
      if (
        entry.origin === 'opfs' &&
        !(await withCatalogLock(PROJECTS_LOCK, () => isCurrentProject(entry), 'shared'))
      )
        throw new Error('Project not found in catalog.')
    } catch (error) {
      await session.dispose().catch(() => {})
      throw error
    }
    // Reopening an existing catalog entry: handle & metadata already live in IDB,
    // so update `lastOpenedAt` in the background instead of stalling activation.
    // One transaction, so a project removed while it opened stays removed.
    void updateCatalogMeta(
      current => {
        refreshProject(current, entry)
      },
      [{ id, kind: 'project', handle }]
    ).catch(cause => {
      console.warn('[salp] Failed to update recent project timestamp.', cause)
    })
  } else {
    // Persist handle and metadata under the same resolved id.
    try {
      await upsertProject(entry, handle)
    } catch (error) {
      await session.dispose().catch(() => {})
      throw error
    }
  }

  return {
    id,
    name: meta.name,
    origin: meta.origin,
    locationKey,
    libraryId: meta.libraryId,
    fs: createHandleFileSystem(handle),
    directoryHandle: handle,
    session,
    buildMode: (options?.mode as SalpBuildMode | undefined) ?? 'debug'
  }
}

/**
 * Asks for a folder unless one was dropped, and for its permission, which needs a recent click. A
 * folder of packs that is no project yet becomes one if `confirmSetup` agrees.
 */
export async function chooseProjectFolder(
  dropped?: FileSystemDirectoryHandle,
  confirmSetup?: ConfirmFolderSetup
): Promise<FileSystemDirectoryHandle> {
  const handle = dropped ?? (await pickProjectDirectory())
  await requireHandlePermission(handle)
  if (!(await directoryHasConfig(handle))) {
    const { languageService } = await import('./languageOps')
    await setUpFolder({
      name: handle.name,
      service: languageService(handle),
      rootPath: '',
      confirm: confirmSetup
    })
  }
  return handle
}

export function openDirectFolder(
  handle: FileSystemDirectoryHandle,
  options?: BuildOptions
): Promise<OpenedProject> {
  return openFromHandle(
    handle,
    {
      id: makeId('fsa'),
      name: handle.name,
      origin: 'fsa-direct',
      locationKey: `fsa:${handle.name}`
    },
    options
  )
}

/** Directory lookup plus create is not atomic. Reserve the name across tabs
 * before handing the new folder to an importer or scaffolder. */
async function reserveOpfsProject(name: string, allowSuffix: boolean) {
  if (!navigator.locks?.request)
    throw new Error('Creating browser projects requires Web Locks to reserve a folder safely.')
  const projects = await getOpfsProjectsDir(true)
  return navigator.locks.request(PROJECTS_LOCK, async () => {
    // A failed catalog commit can leave an old ID able to delete this path,
    // even after the underlying directory has gone.
    const reserved = new Set<string>()
    for (const project of (await loadCatalogMeta()).projects) {
      if (project.origin !== 'opfs') continue
      const folder = opfsProjectName(project)
      if (folder) reserved.add(folder)
    }
    let directoryName = name
    for (let suffix = 2; ; suffix++) {
      if (!reserved.has(directoryName))
        try {
          await projects.getDirectoryHandle(directoryName)
        } catch (error) {
          if ((error as { name?: string })?.name !== 'NotFoundError') throw error
          const handle = await getOrCreateChildDirectory(projects, directoryName)
          return { projects, directoryName, handle }
        }
      if (!allowSuffix) throw new Error(`OPFS project "${name}" already exists.`)
      directoryName = `${name} (${suffix})`
    }
  })
}

// A config can appear before setup succeeds. Keep the folder out of other
// tabs' scans until the session opens or its failed setup has been removed.
async function initializeOpfsProject(
  name: string,
  allowSuffix: boolean,
  initialize: (handle: FileSystemDirectoryHandle) => Promise<unknown>,
  options?: BuildOptions
): Promise<OpenedProject> {
  const { projects, directoryName, handle } = await reserveOpfsProject(name, allowSuffix)
  return navigator.locks.request(setupLock(directoryName), async () => {
    const id = makeId('opfs')
    const locationKey = `${OPFS_PROJECT_LOCATION_PREFIX}${directoryName}`
    try {
      // The setup lock expires on failure, even when recursive cleanup fails.
      // Keep the reservation until publication or confirmed removal.
      await updateCatalogMeta(meta => {
        const pending = (meta.pendingOpfs ??= [])
        if (!pending.includes(locationKey)) pending.push(locationKey)
      })
      await initialize(handle)
      return await openFromHandle(
        handle,
        {
          id,
          name,
          origin: 'opfs',
          locationKey
        },
        options,
        allowSuffix ? 'new' : undefined
      )
    } catch (error) {
      try {
        const current = await projects.getDirectoryHandle(directoryName)
        if (await current.isSameEntry(handle)) {
          await projects.removeEntry(directoryName, { recursive: true })
          await updateCatalogMeta(meta => finishOpfsSetup(meta, locationKey))
        }
      } catch {
        // Preserve the original failure if cleanup is unavailable.
      }
      throw error
    }
  })
}

export async function createOpfsProject(
  name: string,
  scaffold?: ScaffoldOptions,
  options?: BuildOptions
): Promise<OpenedProject> {
  const settings = scaffold ?? (await defaultScaffoldOptions(name))
  return initializeOpfsProject(
    name,
    false,
    handle => scaffoldWebProject(handle, { ...settings, name }),
    options
  )
}

/** Import an archive into a new browser project, then publish and open it. */
export async function importArchiveProject(
  name: string,
  bytes: Uint8Array,
  options?: BuildOptions
): Promise<OpenedProject> {
  const projectName = portableFolderName(
    name.trim().replace(/\.(?:brproject|mcpack|mcaddon|mctemplate|mcworld|zip)$/i, ''),
    'Imported project'
  )
  return initializeOpfsProject(
    projectName,
    true,
    async handle => {
      const { languageImportMcaddon } = await import('./languageOps')
      await languageImportMcaddon(handle, bytes, '')
    },
    options
  )
}

export async function linkProjectsLibrary(
  dropped?: FileSystemDirectoryHandle
): Promise<LinkedLibraryEntry> {
  const root = dropped ?? (await pickProjectDirectory())
  await requireHandlePermission(root)
  await getOrCreateChildDirectory(root, 'projects')
  // isSameEntry cannot run inside a live IndexedDB transaction. If a link
  // changed while comparing handles, repeat against the new set of IDs.
  for (;;) {
    const { libraries } = await loadCatalogMeta()
    let existing: LinkedLibraryEntry | undefined
    let inconclusive: unknown
    const rememberError = (error: unknown) => {
      inconclusive ??= error
    }
    for (const library of libraries) {
      if (await matchesStoredDirectory(library.id, root, rememberError)) {
        existing = library
        break
      }
    }
    // A positive match is conclusive, but a failed comparison cannot authorize a new link.
    if (!existing && inconclusive) throw inconclusive
    const id = existing?.id ?? makeId('lib')
    const entry: LinkedLibraryEntry = {
      id,
      name:
        existing?.name ??
        uniqueKey(
          root.name,
          candidate => libraries.some(library => library.name === candidate),
          attempt => ` (${attempt + 1})`
        ),
      locationKey: existing?.locationKey ?? `library:${id}`,
      createdAt: existing?.createdAt ?? now(),
      lastUsedAt: now(),
      permission: 'granted'
    }
    const handles: StoredHandleRecord[] = []
    await updateCatalogMeta(meta => {
      if (
        meta.libraries.length !== libraries.length ||
        meta.libraries.some((library, index) => library.id !== libraries[index]?.id)
      )
        return
      meta.libraries = [entry, ...meta.libraries.filter(library => library.id !== id)]
      handles.push({ id, kind: 'library', handle: root })
    }, handles)
    if (handles.length) return entry
  }
}

export async function unlinkProjectsLibrary(libraryId: string): Promise<void> {
  const removedIds = [libraryId]
  await updateCatalogMeta(
    meta => {
      meta.projects = meta.projects.filter(project => {
        if (project.origin !== 'fsa-library' || project.libraryId !== libraryId) return true
        removedIds.push(project.id)
        return false
      })
      meta.libraries = meta.libraries.filter(library => library.id !== libraryId)
    },
    [],
    removedIds
  )
}

export async function createLibraryProject(
  libraryId: string,
  name: string,
  scaffold?: ScaffoldOptions,
  options?: BuildOptions
): Promise<OpenedProject> {
  scaffold ??= await defaultScaffoldOptions(name)
  const libraryHandle = await getDirectoryHandle(libraryId)
  if (!libraryHandle) {
    throw new Error('Linked project folder access is missing. Link the folder again.')
  }
  await ensureHandlePermission(libraryHandle)
  const projects = await getOrCreateChildDirectory(libraryHandle, 'projects')
  const handle = await getOrCreateChildDirectory(projects, name)
  if (await directoryHasConfig(handle)) {
    throw new Error(`Project "${name}" already exists in the linked project folder.`)
  }
  await scaffoldWebProject(handle, { ...scaffold, name })
  return openFromHandle(
    handle,
    {
      id: makeId('libproj'),
      name,
      origin: 'fsa-library',
      locationKey: `library:${libraryId}/projects/${name}`,
      libraryId
    },
    options
  )
}

/** `checked` is the project if it was read at startup, for the restore. */
export async function openCatalogProject(
  projectId: string,
  options?: BuildOptions,
  checked?: CheckedWebProject
): Promise<OpenedProject> {
  const entry =
    checked?.entry ?? (await loadCatalogMeta()).projects.find(entry => entry.id === projectId)
  if (!entry) {
    throw new Error('Project not found in catalog.')
  }
  const handle = checked?.handle ?? (await resolveWebProjectDirectoryHandle(entry))
  if (!handle) {
    throw new Error('Stored folder handle is missing. Re-open the project folder.')
  }
  return openFromHandle(
    handle,
    {
      id: entry.id,
      name: entry.name,
      origin: entry.origin,
      locationKey: entry.locationKey,
      libraryId: entry.libraryId,
      createdAt: entry.createdAt,
      favorite: entry.favorite
    },
    options,
    'existing',
    !!checked?.handle
  )
}

export async function removeCatalogProject(projectId: string, deleteFiles: boolean): Promise<void> {
  // Read the ID under the same lock as reservation. A second tab may have
  // deleted the original project and reused its name while this call waited.
  await withCatalogLock(PROJECTS_LOCK, async () => {
    const meta = await loadCatalogMeta()
    const entry = meta.projects.find(p => p.id === projectId)
    if (!entry) {
      return
    }

    // Discovery would republish an existing browser folder with a new identity.
    if (!deleteFiles && entry.origin === 'opfs') {
      const name = opfsProjectName(entry)
      if (!name || (await resolveOpfsProjectHandle(name)))
        throw new Error('Cannot remove a browser project unless its folder is missing.')
    }

    if (deleteFiles && (entry.origin === 'opfs' || entry.origin === 'fsa-library')) {
      const stored = await getDirectoryHandle(entry.id)
      const projects =
        entry.origin === 'opfs'
          ? await getOpfsProjectsDir(false)
          : entry.libraryId &&
            (await (await getDirectoryHandle(entry.libraryId))?.getDirectoryHandle('projects'))
      // OPFS may not support storing handles. Its location uses the actual folder name.
      const name = entry.origin === 'opfs' ? opfsProjectName(entry) : stored?.name
      if (!projects || !name || (!stored && entry.origin !== 'opfs'))
        throw new Error('Cannot verify the project folder for deletion.')
      const current = await projects.getDirectoryHandle(name)
      if (stored) await verifyProjectDirectory(stored, current)
      await projects.removeEntry(name, { recursive: true })
    }

    await updateCatalogMeta(
      current => {
        current.projects = current.projects.filter(project => project.id !== projectId)
      },
      [],
      [projectId]
    )
  })
}

export async function renameCatalogProject(projectId: string, name: string): Promise<void> {
  await updateCatalogMeta(meta => {
    const entry = meta.projects.find(project => project.id === projectId)
    if (entry) entry.name = name
  })
}

export async function setCatalogProjectFavorite(
  projectId: string,
  favorite: boolean
): Promise<void> {
  await updateCatalogMeta(meta => {
    const entry = meta.projects.find(project => project.id === projectId)
    if (entry) entry.favorite = favorite
  })
}
