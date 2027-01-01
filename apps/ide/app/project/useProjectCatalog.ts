import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createMemo, onCleanup, onSettled, untrack } from '@solidjs/signals'
import {
  catalogProjectFileSystem as webCatalogProjectFileSystem,
  checkWebCatalogProject,
  linkProjectsLibrary,
  listWebCatalog,
  removeCatalogProject,
  renameCatalogProject,
  scheduleIdleBuildWasmPrefetch,
  setCatalogProjectFavorite,
  takeWebStartup,
  unlinkProjectsLibrary,
  type CheckedWebProject,
  type LinkedLibraryEntry,
  type ProjectCatalogEntry,
  type ProjectFileSystem
} from '@salplabs/ide-runtime/browser/hub'
import { Cell } from '~/shared/cell'
import { STARTUP_MARKS, markStartup } from '~/shared/startupMarks'
import { isFolderSelectionCancelled } from './folderSelection'
import { canLocateProject } from './library/libraryCatalog'
import {
  checkNativeCatalog,
  loadDesktopRuntime,
  loadNativeCatalog,
  nativeFolderName,
  nativeLibraryFolder,
  normalizeNativePath,
  savedNativeCatalog,
  type CatalogListing
} from './nativeProjects'
import type { ActiveProject } from './activeProject'

export const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)

const SCAN_LABELS = {
  idle: null,
  loading: 'Loading saved projects…',
  refreshing: 'Checking project folders…'
}

/** A folder that was checked this recently isn't checked again when its project opens. */
const VERIFIED_FOLDER_MS = 5_000

/** Resolve when the main thread is idle (or after two seconds), or when `signal` aborts. */
function whenIdle(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const done = () => {
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
    if (typeof requestIdleCallback === 'function') requestIdleCallback(done, { timeout: 2_000 })
    else setTimeout(done, 0)
  })
}

/**
 * The list of projects and linked folders. It is scanned at the start and after every change, and
 * also keeps what the library shows while it works: that it is busy, and the last error.
 */
export function useProjectCatalog({
  openProject,
  reopen,
  isNative,
  initialProjectId
}: {
  openProject: Pick<
    ActiveProject,
    'projectNow' | 'subscribeProjectChange' | 'change' | 'rename' | 'remove'
  >
  reopen: (previous: OpenedProject) => Promise<OpenedProject>
  isNative: boolean
  initialProjectId?: string | null
}) {
  const { projectNow } = openProject
  const projects = new Cell<ProjectCatalogEntry[]>([])
  const libraries = new Cell<LinkedLibraryEntry[]>([])
  /** `loading` until the saved projects are listed, `refreshing` while their folders are checked. */
  const scanState = new Cell<keyof typeof SCAN_LABELS>('loading')
  const scanError = new Cell<string | null>(null)
  const actionError = new Cell<string | null>(null)
  const loads = new Cell(0)
  let active = true

  function setError(message: string | null) {
    actionError.set(message)
    if (message === null) scanError.set(null)
  }
  function reportUnlessCancelled(cause: unknown) {
    if (!isFolderSelectionCancelled(cause)) setError(messageOf(cause))
  }
  /** The library shows that it is busy until all running `work` is done. */
  async function load<T>(work: () => Promise<T>): Promise<T> {
    loads.set(loads.now + 1)
    setError(null)
    try {
      return await work()
    } finally {
      loads.set(loads.now - 1)
    }
  }

  const findProject = (id: string) => projects.now.find(entry => entry.id === id)
  function updateProject(id: string, change: Partial<ProjectCatalogEntry>) {
    projects.set(projects.now.map(entry => (entry.id === id ? { ...entry, ...change } : entry)))
  }
  const markProjectMissing = (id: string) =>
    updateProject(id, { permission: 'missing', valid: false, error: 'Project folder is missing.' })

  let firstScan = true
  let scan: AbortController | undefined
  let catalogChanges = 0
  // Only the running scan can have read recents before an open saved its timestamp.
  const openedDuringScan = new Map<string, number>()
  function withSessionOpens(listed: ProjectCatalogEntry[]): ProjectCatalogEntry[] {
    if (!openedDuringScan.size) return listed
    return listed
      .map(entry => {
        const at = openedDuringScan.get(entry.id)
        return at !== undefined && at > entry.lastOpenedAt ? { ...entry, lastOpenedAt: at } : entry
      })
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
  }

  let resolveInitialPlan!: (entry: ProjectCatalogEntry | null) => void
  let isInitialPlanOpen = !!initialProjectId
  const initialProjectPlan = new Promise<ProjectCatalogEntry | null>(resolve => {
    resolveInitialPlan = resolve
  })
  function finishInitialPlan(entry: ProjectCatalogEntry | null) {
    isInitialPlanOpen = false
    resolveInitialPlan(entry)
  }
  if (!isInitialPlanOpen) finishInitialPlan(null)

  function stopScan() {
    firstScan = false
    scan?.abort()
    scan = undefined
    openedDuringScan.clear()
  }
  onCleanup(() => {
    active = false
    stopScan()
    finishInitialPlan(null)
  })

  /**
   * Folders confirmed to exist moments ago (the initial restore check), so the
   * open that follows does not ask again. Each entry is used once.
   */
  const verifiedFolders = new Map<string, number>()
  function takeVerifiedFolder(path: string): boolean {
    const verifiedAt = verifiedFolders.get(path)
    verifiedFolders.delete(path)
    return verifiedAt !== undefined && Date.now() - verifiedAt < VERIFIED_FOLDER_MS
  }
  /** The browser project that the restore is about to open, as it was just read. */
  let restorable: CheckedWebProject | null = null

  /** Whether the saved project will be restored (`false` when there is none or it is gone). */
  async function prepareInitialRestore(
    listing: CatalogListing,
    signal: AbortSignal,
    startup: {
      selected?: { id: string; path: string } | null
      project?: Promise<CheckedWebProject | null>
    }
  ): Promise<boolean> {
    if (!isInitialPlanOpen) return false
    const saved = listing.projects.find(entry => entry.id === initialProjectId)
    if (!saved) {
      finishInitialPlan(null)
      return false
    }
    let checked: ProjectCatalogEntry
    if (isNative) {
      // The shell checked `config.json` while it read the catalog at launch.
      const { selected } = startup
      const valid =
        (selected?.id === saved.id && selected.path === saved.locationKey) ||
        (await (
          await loadDesktopRuntime()
        )
          .createNativeFileSystem(saved.locationKey)
          .exists('config.json')
          .catch(() => false))
      if (valid) verifiedFolders.set(saved.locationKey, Date.now())
      checked = {
        ...saved,
        valid,
        permission: valid ? 'granted' : 'missing',
        error: valid ? undefined : 'Project folder is missing.'
      }
    } else {
      const project = (await startup.project) ?? (await checkWebCatalogProject(saved))
      if (signal.aborted) return false
      checked = project.entry
      if (project.handle) {
        restorable = project
        verifiedFolders.set(checked.id, project.checkedAt)
      }
    }
    if (signal.aborted) return false
    projects.set(listing.projects.map(entry => (entry.id === checked.id ? checked : entry)))
    const restores = checked.valid === true && checked.permission === 'granted'
    finishInitialPlan(restores ? checked : null)
    return restores
  }

  function showListing(listing: CatalogListing) {
    projects.set(withSessionOpens(listing.projects))
    libraries.set(listing.libraries)
    if (scanState.now === 'loading') scanState.set('refreshing')
  }

  async function scanNativeCatalog(signal: AbortSignal, isFirst: boolean) {
    const desktop = await loadDesktopRuntime()
    markStartup(STARTUP_MARKS.desktopRuntimeLoaded)
    // Consume the launch copy even if a foreground action superseded the
    // initial scan before this adapter loaded. Later scans need fresh data.
    const launch = desktop.takeStartupCatalog()
    const prewarmed = isFirst ? await launch : null
    signal.throwIfAborted()
    const saved = prewarmed ?? (await loadNativeCatalog())
    signal.throwIfAborted()
    const listing = savedNativeCatalog(saved)
    showListing(listing)
    const restores = await prepareInitialRestore(listing, signal, { selected: prewarmed?.selected })
    signal.throwIfAborted()
    // Booting into a workspace hides the library: validate linked folders and
    // recents once the restored project has the main thread.
    if (restores) await whenIdle(signal)
    signal.throwIfAborted()
    const checked = await checkNativeCatalog(saved, listing.projects, signal)
    signal.throwIfAborted()
    showListing(checked)
  }

  async function scanWebCatalog(signal: AbortSignal, isFirst: boolean) {
    // Read at entry, before this code had loaded. Later scans need fresh data.
    const taken = takeWebStartup()
    const startup = isFirst && taken?.projectId === initialProjectId ? taken : undefined
    const listing = await listWebCatalog({
      signal,
      metadata: startup?.catalog,
      onMetadata: async metadata => {
        if (!signal.aborted) showListing(metadata)
        const restores = await prepareInitialRestore(metadata, signal, {
          project: startup?.project
        })
        // Other projects can wait until the restored one has the main thread.
        if (restores) await whenIdle(signal)
      }
    })
    signal.throwIfAborted()
    showListing(listing)
  }

  /** Lists the projects again. A newer scan or a change of the catalog stops it. */
  async function refreshCatalog(): Promise<void> {
    if (!active || catalogChanges) return
    const isFirst = firstScan
    stopScan()
    scan = new AbortController()
    const { signal } = scan
    if (scanState.now === 'idle') scanState.set('refreshing')
    try {
      await (isNative ? scanNativeCatalog(signal, isFirst) : scanWebCatalog(signal, isFirst))
      if (signal.aborted) return
      scanError.set(null)
    } catch (cause) {
      if (signal.aborted) return
      finishInitialPlan(null)
      scanError.set(messageOf(cause))
    }
    scan = undefined
    openedDuringScan.clear()
    scanState.set('idle')
    markStartup(STARTUP_MARKS.catalogReady)
  }

  // Invalidate a scan before a foreground action can mutate its snapshot.
  // Resume reconciliation once overlapping actions finish, without making
  // the action wait for every linked folder to finish scanning.
  function catalogAction<Args extends unknown[], Result>(
    action: (...args: Args) => Promise<Result>
  ) {
    return async (...args: Args): Promise<Result> => {
      catalogChanges++
      stopScan()
      try {
        return await action(...args)
      } finally {
        catalogChanges--
        void refreshCatalog()
      }
    }
  }

  /** Mark a catalog project as just opened; `false` when the catalog does not list it. */
  function touchProject(id: string): boolean {
    if (!findProject(id)) return false
    openedDuringScan.set(id, Date.now())
    projects.set(withSessionOpens(projects.now))
    if (!scan) openedDuringScan.clear()
    return true
  }
  onCleanup(
    openProject.subscribeProjectChange((_previous, next) => {
      if (!next) return
      // A listed native project only changes its recency, and so does the one
      // that a browser restores. Other web opens can change permissions and
      // validity, so they still need reconciliation.
      const isListed = next.origin === 'native' || next.id === restorable?.entry.id
      if (!catalogChanges && !(isListed && touchProject(next.id))) void refreshCatalog()
    })
  )

  /** Lists a native project as just opened. It keeps its ID and, without a new one, its name. */
  async function saveNativeProject(path: string, newName?: string) {
    const desktop = await loadDesktopRuntime()
    const target = normalizeNativePath(path)
    const existing = projects.now.length
      ? projects.now.find(entry => normalizeNativePath(entry.locationKey) === target)
      : (await desktop.loadNativeRecentProjects()).find(
          entry => normalizeNativePath(entry.path) === target
        )
    const now = Date.now()
    const entry = {
      id: existing?.id ?? crypto.randomUUID(),
      name: newName ?? existing?.name ?? nativeFolderName(path) ?? 'Project',
      path,
      lastOpenedAt: now,
      createdAt: existing?.createdAt ?? now
    }
    await desktop.saveNativeRecentProject(entry)
    return entry
  }

  const linkLibrary = (dropped?: FileSystemDirectoryHandle) =>
    load(async () => {
      try {
        if (!isNative) {
          await linkProjectsLibrary(dropped)
          return
        }
        const desktop = await loadDesktopRuntime()
        const path = await desktop.pickNativeProjectLibraryDirectory()
        await desktop.createNativeFileSystem(path).createDirectory('projects')
        const target = normalizeNativePath(path)
        const existing = libraries.now.find(
          library => normalizeNativePath(library.locationKey) === target
        )
        const now = Date.now()
        await desktop.saveNativeProjectLibrary({
          id: existing?.id ?? crypto.randomUUID(),
          name: nativeFolderName(path) ?? 'Linked project folder',
          path,
          lastUsedAt: now,
          createdAt: existing?.createdAt ?? now
        })
      } catch (cause) {
        reportUnlessCancelled(cause)
      }
    })

  async function removeNativeLibrary(id: string) {
    const desktop = await loadDesktopRuntime()
    const library = libraries.now.find(entry => entry.id === id)
    if (library) {
      const folder = nativeLibraryFolder(library.locationKey)
      const recent = await desktop.loadNativeRecentProjects()
      await Promise.all(
        recent
          .filter(entry => normalizeNativePath(entry.path).startsWith(folder))
          .map(entry => desktop.removeNativeRecentProject(entry.id))
      )
    }
    await desktop.removeNativeProjectLibrary(id)
  }
  const unlinkLibrary = (id: string) =>
    load(async () => {
      try {
        if (projectNow()?.libraryId === id && !(await openProject.change({ close: 'catalog' })))
          return
        await (isNative ? removeNativeLibrary(id) : unlinkProjectsLibrary(id))
      } catch (cause) {
        setError(messageOf(cause))
      }
    })

  async function toggleFavorite(id: string) {
    const entry = findProject(id)
    if (!entry) return
    const favorite = !entry.favorite
    try {
      if (isNative)
        await (await loadDesktopRuntime()).saveNativeProjectFavorite(entry.locationKey, favorite)
      else await setCatalogProjectFavorite(id, favorite)
      updateProject(id, { favorite })
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  async function removeFromCatalog(id: string, deleteFiles = false) {
    const entry = findProject(id)
    if (entry?.origin === 'fsa-library' || entry?.libraryId) return
    setError(null)
    try {
      await openProject.remove(
        id,
        async () => {
          if (isNative) await (await loadDesktopRuntime()).removeNativeRecentProject(id)
          else await removeCatalogProject(id, deleteFiles)
        },
        reopen
      )
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  async function renameInCatalog(id: string, name: string) {
    if (isNative) {
      const entry = findProject(id)
      if (entry) {
        const { locationKey: path, lastOpenedAt, createdAt } = entry
        const desktop = await loadDesktopRuntime()
        await desktop.saveNativeRecentProject({ id, name, path, lastOpenedAt, createdAt })
      }
    } else {
      await renameCatalogProject(id, name)
    }
    if (projectNow()?.id === id) openProject.rename(name)
  }

  /** Points a standalone native project whose folder went missing at its new location. */
  async function locateProject(id: string) {
    const entry = findProject(id)
    if (!entry || !canLocateProject(entry)) return
    setError(null)
    try {
      const desktop = await loadDesktopRuntime()
      const path = await desktop.pickNativeProjectDirectory()
      const target = normalizeNativePath(path)
      const other = projects.now.find(
        project => project.id !== id && normalizeNativePath(project.locationKey) === target
      )
      if (other) {
        throw new Error(`"${other.name}" already uses that folder. Remove one of them first.`)
      }
      const isProject = await desktop
        .createNativeFileSystem(path)
        .exists('config.json')
        .catch(() => false)
      if (!isProject) {
        throw new Error('That folder is not a Salp project: it has no config.json.')
      }
      // Favorites are keyed by path, so they follow the folder. Mark the new path first so a
      // failed write never leaves the moved project unstarred.
      const moved = target !== normalizeNativePath(entry.locationKey)
      if (entry.favorite && moved) await desktop.saveNativeProjectFavorite(path, true)
      const { name, lastOpenedAt, createdAt } = entry
      await desktop.saveNativeRecentProject({ id, name, path, lastOpenedAt, createdAt })
      if (entry.favorite && moved) await desktop.saveNativeProjectFavorite(entry.locationKey, false)
    } catch (cause) {
      reportUnlessCancelled(cause)
    }
  }

  /** Read access to a catalog project without opening it; `null` when that would need a prompt. */
  async function catalogProjectFileSystem(
    entry: ProjectCatalogEntry
  ): Promise<ProjectFileSystem | null> {
    if (isNative) return (await loadDesktopRuntime()).createNativeFileSystem(entry.locationKey)
    return webCatalogProjectFileSystem(entry)
  }

  onSettled(() =>
    untrack(() => {
      void refreshCatalog().then(() => {
        if (active && !isNative && !projectNow()) scheduleIdleBuildWasmPrefetch()
      })
    })
  )

  return {
    projects,
    libraries,
    findProject,
    markProjectMissing,
    saveNativeProject,
    takeVerifiedFolder,
    /** What the restore just read of this browser project. Call `forgetRestorable` after opening. */
    takeRestorable(id: string): CheckedWebProject | null {
      if (restorable?.entry.id !== id || !takeVerifiedFolder(id)) restorable = null
      return restorable
    },
    forgetRestorable() {
      restorable = null
    },
    load,
    setError,
    reportUnlessCancelled,
    catalogAction,
    /** Whether no action of the library is running. */
    isSettledNow: () => !catalogChanges && !loads.now,
    /** What the workspace passes on. */
    library: {
      initialProjectPlan,
      catalogProjects: () => projects.value,
      libraries: () => libraries.value,
      catalog: () => scanState.value,
      catalogBusy: createMemo(() => scanState.value !== 'idle'),
      catalogLabel: () => SCAN_LABELS[scanState.value],
      loading: createMemo(() => loads.value > 0),
      error: createMemo(() => actionError.value ?? scanError.value),
      refreshCatalog,
      linkLibrary: catalogAction(linkLibrary),
      unlinkLibrary: catalogAction(unlinkLibrary),
      toggleFavorite: catalogAction(toggleFavorite),
      removeFromCatalog: catalogAction(removeFromCatalog),
      locateProject: catalogAction(locateProject),
      renameInCatalog: catalogAction(renameInCatalog),
      catalogProjectFileSystem
    }
  }
}
