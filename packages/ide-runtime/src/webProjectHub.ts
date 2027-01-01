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
  ProjectHubCapabilities,
  ProjectOriginKind,
  SalpBuildMode,
  ScaffoldOptions
} from './contracts'
import {
  directoryHasConfig,
  getOpfsProjectsDir,
  getOrCreateChildDirectory
} from './directoryHandles'
import { createHandleFileSystem } from './handleFs'
import { setUpFolder, type ConfirmFolderSetup } from './folderSetup'
import { pickProjectDirectory } from './directoryPicker'
import { isFileSystemAccessSupported } from './runtimeKind'
import {
  makeId,
  PROJECTS_LOCK,
  setupLock,
  OPFS_PROJECT_LOCATION_PREFIX,
  withCatalogLock,
  isCurrentProject,
  catalogLocationKey,
  opfsProjectName,
  resolveOpfsProjectHandle,
  verifyProjectDirectory,
  resolveWebProjectDirectoryHandle
} from './webProjectLocation'
import type { CheckedWebProject } from './webCatalog'

async function scaffoldWebProject(
  ...args: Parameters<typeof import('./webAdapter').scaffoldWebProject>
): ReturnType<typeof import('./webAdapter').scaffoldWebProject> {
  const { scaffoldWebProject: scaffold } = await import('./webAdapter')
  return scaffold(...args)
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
        createdAt: meta.createdAt ?? Date.now(),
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
  const { openWebProjectSession } = await import('./webAdapter')
  const session = await openWebProjectSession(handle, { ...options, lazy: true })
  const entry: ProjectCatalogEntry = {
    id,
    name: meta.name,
    origin: meta.origin,
    locationKey,
    libraryId: meta.libraryId,
    favorite: matched?.favorite ?? meta.favorite,
    lastOpenedAt: Date.now(),
    createdAt: matched?.createdAt ?? meta.createdAt ?? Date.now(),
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
      createdAt: existing?.createdAt ?? Date.now(),
      lastUsedAt: Date.now(),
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
