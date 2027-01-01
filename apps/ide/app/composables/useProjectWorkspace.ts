import { taskProgress, type ProgressTask } from '~/shared/taskProgress'
import type { NativeProjectLibrary } from '@salplabs/ide-runtime/desktop'
import { importProjectMcaddon, portableFolderName } from '@salplabs/ide-runtime/browser'
import { createProjectSelection } from '@salplabs/ide-runtime/selection'
import {
  createMemo,
  createSignal,
  getOwner,
  isPending,
  onCleanup,
  onSettled,
  refresh,
  runWithOwner,
  until,
  untrack
} from '@solidjs/signals'
import {
  catalogProjectFileSystem as webCatalogProjectFileSystem,
  createHostRuntimePorts,
  createLibraryProject,
  createOpfsProject,
  hubCapabilities,
  importArchiveProject,
  checkWebCatalogProject,
  linkProjectsLibrary,
  listWebCatalog,
  loadScaffoldCatalog,
  openCatalogProject,
  openDirectFolder,
  removeCatalogProject,
  renameCatalogProject,
  scheduleIdleBuildWasmPrefetch,
  setCatalogProjectFavorite,
  setUpFolder,
  takeWebStartup,
  unlinkProjectsLibrary,
  type CheckedWebProject,
  type ConfirmFolderSetup,
  type LinkedLibraryEntry,
  type OpenedProject,
  type ProjectCatalogEntry,
  type ProjectFileSystem,
  type ProjectPermissionState,
  type SalpBuildMode,
  type SessionConfiguration,
  type ScaffoldCatalog,
  type ScaffoldOptions
} from '@salplabs/ide-runtime/browser/hub'
import { isFolderSelectionCancelled } from '../utils/folderSelection'
import { canLocateProject } from '../utils/libraryCatalog'
import type { CreateProjectResult } from '../utils/libraryTypes'
import { trackProjectWrites } from '../utils/projectWrites'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { STARTUP_MARKS, markStartup } from '~/utils/startupMarks'
import { assertPhase, phaseAllows } from '@salplabs/task-queue'

/** Private workspace + catalog machines. Callers see loading / catalogBusy / catalogLabel projections only. */

type ProjectWorkspacePhase = 'idle' | 'loading' | 'ready'
/** Catalog load/refresh owned separately so refresh can nest under an open workspace. */
type CatalogState = 'idle' | 'loading' | 'refreshing'

type ProjectWorkspaceMachine = {
  phase: ProjectWorkspacePhase
  catalog: CatalogState
}

function initialProjectWorkspace(): ProjectWorkspaceMachine {
  return { phase: 'idle', catalog: 'loading' }
}

function beginProjectLoad(state: ProjectWorkspaceMachine): ProjectWorkspaceMachine {
  assertPhase(state.phase, ['idle', 'ready', 'loading'] as const, 'load-project')
  return { ...state, phase: 'loading' }
}

function finishProjectReady(state: ProjectWorkspaceMachine): ProjectWorkspaceMachine {
  assertPhase(state.phase, ['loading', 'ready'] as const, 'project-ready')
  return { ...state, phase: 'ready' }
}

/** A load that opened nothing (failed, cancelled) leaves no project to be ready. */
function finishProjectIdle(state: ProjectWorkspaceMachine): ProjectWorkspaceMachine {
  return { ...state, phase: 'idle' }
}

function setCatalogState(
  state: ProjectWorkspaceMachine,
  catalog: CatalogState
): ProjectWorkspaceMachine {
  return { ...state, catalog }
}

function workspaceIsLoading(state: ProjectWorkspaceMachine): boolean {
  return phaseAllows(state.phase, ['loading'] as const)
}

function catalogLabelFor(catalog: CatalogState): string | null {
  if (catalog === 'loading') return 'Loading saved projects…'
  if (catalog === 'refreshing') return 'Checking project folders…'
  return null
}

let desktopRuntimeModule: typeof import('@salplabs/ide-runtime/desktop') | undefined

async function loadDesktopRuntime() {
  desktopRuntimeModule ??= await import('@salplabs/ide-runtime/desktop')
  return desktopRuntimeModule
}

export type ProjectWorkspaceOptions = {
  initialProjectId?: string | null
  beforeReleaseCurrent?(current: OpenedProject | null, next: OpenedProject | null): Promise<void>
  /** Asks before an opened folder of packs gets a `config.json`. Without it, none does. */
  confirmFolderSetup?: ConfirmFolderSetup
}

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

export function useProjectWorkspace(options: ProjectWorkspaceOptions = {}) {
  const owner = getOwner()
  // Boot installs the runtime kind once; later detectRuntimeKind() call sites
  // read the injected value instead of re-sniffing `__TAURI_INTERNALS__`.
  const hostPorts = createHostRuntimePorts()
  let workspacePhase: ProjectWorkspaceMachine = initialProjectWorkspace()
  const commandState = {
    runtimeKind: hostPorts.kind,
    scaffoldCatalog: null as ScaffoldCatalog | null,
    hub: hubCapabilities(),
    foregroundError: null as string | null,
    catalogError: null as string | null,
    project: null as OpenedProject | null,
    catalogProjects: [] as ProjectCatalogEntry[],
    libraries: [] as LinkedLibraryEntry[],
    buildMode: 'debug' as SalpBuildMode,
    buildProfile: 'dev'
  }
  const projectProjection = () => ({
    loading: workspaceIsLoading(workspacePhase),
    catalog: workspacePhase.catalog,
    catalogBusy: workspacePhase.catalog !== 'idle',
    catalogLabel: catalogLabelFor(workspacePhase.catalog)
  })
  const snapshot = () => ({
    ...commandState,
    ...projectProjection(),
    error: commandState.foregroundError ?? commandState.catalogError,
    hasProject: commandState.project !== null
  })
  const [read, publish] = createSignal(snapshot())
  function updateWorkspace<T>(change: (state: typeof commandState) => T): T {
    const answer = change(commandState)
    runWithOwner(null, () => publish(snapshot()))
    return answer
  }
  function setWorkspacePhase(next: ProjectWorkspaceMachine) {
    workspacePhase = next
    runWithOwner(null, () => publish(snapshot()))
  }
  // Loads can overlap (a create while an open runs); only the last one ends loading.
  let loadsInFlight = 0
  function beginLoad() {
    loadsInFlight++
    setWorkspacePhase(beginProjectLoad(workspacePhase))
  }
  function finishLoad() {
    if (--loadsInFlight > 0) return
    setWorkspacePhase(
      commandState.project ? finishProjectReady(workspacePhase) : finishProjectIdle(workspacePhase)
    )
  }
  function setError(value: string | null) {
    updateWorkspace(state => {
      state.foregroundError = value
      if (value === null) state.catalogError = null
    })
  }
  const runtimeKind = createMemo(() => read().runtimeKind)
  const scaffoldCatalog = createMemo(() => read().scaffoldCatalog)
  const hub = createMemo(() => read().hub)
  const loading = createMemo(() => read().loading)
  const catalog = createMemo(() => read().catalog)
  const catalogLabel = createMemo(() => read().catalogLabel)
  const error = createMemo(() => read().error)
  const project = createMemo(() => read().project)
  const catalogProjects = createMemo(() => read().catalogProjects)
  const libraries = createMemo(() => read().libraries)
  const buildMode = createMemo(() => read().buildMode)
  const buildProfile = createMemo(() => read().buildProfile)
  const hasProject = createMemo(() => read().hasProject)

  const sessionPort = hostPorts.projectSession

  // Saved metadata is enough to show cards; permission checks and linked-folder
  // discovery continue independently without blocking Open or Create.

  let active = true
  /**
   * Projects opened while a scan was running: that scan read the recents before
   * the open saved its timestamp, so it lists them by this one. Scans started
   * later (a higher request id) read the saved timestamp themselves.
   */
  const openedDuringScan = new Map<string, { at: number; request: number }>()
  function withSessionOpens(
    projects: ProjectCatalogEntry[],
    scanRequest: number
  ): ProjectCatalogEntry[] {
    if (!openedDuringScan.size) return projects
    let changed = false
    const listed = projects.map(project => {
      const opened = openedDuringScan.get(project.id)
      if (!opened || opened.request < scanRequest || opened.at <= project.lastOpenedAt)
        return project
      changed = true
      return { ...project, lastOpenedAt: opened.at }
    })
    return changed ? listed.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt) : projects
  }
  let catalogRequest = 0
  let catalogMutations = 0
  let catalogAbort: AbortController | undefined
  let resolveInitialPlan!: (entry: ProjectCatalogEntry | null) => void
  let initialPlanSettled = !options.initialProjectId
  const initialProjectPlan = new Promise<ProjectCatalogEntry | null>(resolve => {
    resolveInitialPlan = resolve
    if (initialPlanSettled) resolve(null)
  })
  function finishInitialPlan(entry: ProjectCatalogEntry | null) {
    if (initialPlanSettled) return
    initialPlanSettled = true
    resolveInitialPlan(entry)
  }
  onCleanup(() => {
    active = false
    catalogRequest++
    catalogAbort?.abort()
    finishInitialPlan(null)
  })

  const projectListeners = new Set<
    (previous: OpenedProject | null, next: OpenedProject | null) => void
  >()
  function subscribeProjectChange(
    listener: (previous: OpenedProject | null, next: OpenedProject | null) => void
  ): () => void {
    projectListeners.add(listener)
    return () => {
      projectListeners.delete(listener)
    }
  }
  function publishProject(next: OpenedProject | null): void {
    const previous = commandState.project
    updateWorkspace(state => (state.project = next))
    if (previous === next) return
    const errors: unknown[] = []
    for (const listener of [...projectListeners]) {
      try {
        listener(previous, next)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Could not publish project selection')
  }

  let creationCatalog: Promise<ScaffoldCatalog> | undefined
  let creationFailed = false
  const creationRead = createMemo<ScaffoldCatalog | null>(() => loadScaffoldCatalog(), {
    lazy: true,
    loadingValue: null
  })
  function ensureScaffoldCatalog(): Promise<ScaffoldCatalog> {
    if (commandState.scaffoldCatalog) return Promise.resolve(commandState.scaffoldCatalog)
    if (creationCatalog) return creationCatalog
    const pending = (async () => {
      if (creationFailed) {
        // Without this, failing again with the same message shows no new toast.
        setError(null)
        void refresh(creationRead).catch(() => {})
      }
      const catalog = await runWithOwner(owner, () => until(() => creationRead() ?? undefined))
      if (!active) throw new DOMException('Project workspace closed', 'AbortError')
      updateWorkspace(state => (state.scaffoldCatalog = catalog))
      creationFailed = false
      return catalog
    })()
      .catch(err => {
        creationFailed = true
        if (active) setError(err instanceof Error ? err.message : String(err))
        throw err
      })
      .finally(() => {
        if (creationCatalog === pending) creationCatalog = undefined
      })
    creationCatalog = pending
    return pending
  }

  async function nativeLibraryPermission(path: string): Promise<ProjectPermissionState> {
    const fs = (await loadDesktopRuntime()).createNativeFileSystem(path)
    try {
      const [rootExists, projectsExists] = await Promise.all([fs.exists(''), fs.exists('projects')])
      return rootExists && projectsExists ? 'granted' : 'missing'
    } catch {
      return 'missing'
    }
  }

  /**
   * Folders confirmed to exist moments ago (the initial restore check), so the
   * open that follows does not ask again. Each entry is used once.
   */
  const verifiedFolders = new Map<string, number>()
  const VERIFIED_FOLDER_MS = 5_000
  function takeVerifiedFolder(path: string): boolean {
    const verifiedAt = verifiedFolders.get(path)
    verifiedFolders.delete(path)
    return verifiedAt !== undefined && Date.now() - verifiedAt < VERIFIED_FOLDER_MS
  }
  /** The browser project that the restore is about to open, as it was just read. */
  let restorable: CheckedWebProject | null = null

  /** `null` when the check itself failed, so callers only act on a folder that is really gone. */
  async function nativeFolderExists(path: string): Promise<boolean | null> {
    const fs = (await loadDesktopRuntime()).createNativeFileSystem(path)
    return fs.exists('').catch(() => null)
  }

  /** Flags a catalog entry whose folder vanished so the hub shows it as missing. */
  function markProjectMissing(projectId: string) {
    updateWorkspace(state => {
      state.catalogProjects = state.catalogProjects.map(entry =>
        entry.id === projectId
          ? { ...entry, permission: 'missing', valid: false, error: 'Project folder is missing.' }
          : entry
      )
    })
  }

  function missingFolderMessage(entry: Pick<ProjectCatalogEntry, 'name' | 'libraryId'>): string {
    const recovery = entry.libraryId
      ? 'Restore the folder to open it again.'
      : 'Restore it, use Locate folder… to point to its new place, or remove it from the library.'
    return `The folder for "${entry.name}" was moved or deleted. ${recovery}`
  }

  async function nativeLibraryEntry(library: NativeProjectLibrary): Promise<LinkedLibraryEntry> {
    return {
      id: library.id,
      name: library.name,
      locationKey: library.path,
      createdAt: library.createdAt,
      lastUsedAt: library.lastUsedAt,
      permission: await nativeLibraryPermission(library.path)
    }
  }

  function nativeLibraryProjectRoot(path: string): string {
    return `${normalizeNativePath(joinNativePath(path, 'projects'))}/`
  }

  function linkedNativeLibrary(
    path: string,
    nativeLibraries: NativeProjectLibrary[]
  ): NativeProjectLibrary | undefined {
    const normalizedPath = normalizeNativePath(path)
    return nativeLibraries.find(library =>
      normalizedPath.startsWith(nativeLibraryProjectRoot(library.path))
    )
  }

  function joinNativePath(root: string, ...parts: string[]): string {
    // The picker returns an absolute directory. Backslashes are valid Unix filename characters.
    const windows = !root.startsWith('/') && root.includes('\\')
    const parent = root.replace(windows ? /[\\/]+$/ : /\/+$/, '')
    return [parent, ...parts].join(windows ? '\\' : '/')
  }

  async function discoverNativeLibraryProjects(
    library: NativeProjectLibrary,
    recent: Array<{
      id: string
      name: string
      path: string
      lastOpenedAt: number
      createdAt: number
    }>,
    favoritePaths: Set<string>,
    permission: ProjectPermissionState
  ): Promise<ProjectCatalogEntry[]> {
    if (permission !== 'granted') {
      return []
    }
    const fs = (await loadDesktopRuntime()).createNativeFileSystem(library.path)
    let entries
    try {
      entries = await fs.list('projects')
    } catch {
      return []
    }

    const projects = await Promise.all(
      entries
        .filter(entry => entry.kind === 'directory')
        .map(async (entry): Promise<ProjectCatalogEntry | null> => {
          try {
            await fs.readText(`${entry.path}/config.json`)
          } catch {
            return null
          }

          const path = joinNativePath(library.path, 'projects', entry.name)
          const existing = recent.find(
            project => normalizeNativePath(project.path) === normalizeNativePath(path)
          )
          return {
            id: existing?.id ?? `native-library:${library.id}:${entry.name}`,
            name: existing?.name ?? entry.name,
            origin: 'native' as const,
            locationKey: path,
            libraryId: library.id,
            lastOpenedAt: existing?.lastOpenedAt ?? library.lastUsedAt,
            createdAt: existing?.createdAt ?? library.createdAt,
            favorite: favoritePaths.has(normalizeNativePath(path)),
            permission: 'granted' as const,
            valid: true
          }
        })
    )

    return projects.filter((project): project is ProjectCatalogEntry => project !== null)
  }

  /** Whether the saved project will be restored (`false` when there is none or it is gone). */
  async function prepareInitialRestore(
    catalog: { projects: ProjectCatalogEntry[]; libraries: LinkedLibraryEntry[] },
    isCurrent: () => boolean,
    selected?: { id: string; path: string } | null,
    prebooted?: Promise<CheckedWebProject | null>
  ): Promise<boolean> {
    if (initialPlanSettled) return false
    const saved = catalog.projects.find(entry => entry.id === options.initialProjectId)
    if (!saved) {
      finishInitialPlan(null)
      return false
    }
    let checked: ProjectCatalogEntry
    if (commandState.runtimeKind === 'tauri') {
      // The shell checked `config.json` while it read the catalog at launch.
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
      const project = (await prebooted) ?? (await checkWebCatalogProject(saved))
      if (!isCurrent()) return false
      checked = project.entry
      if (project.handle) {
        restorable = project
        verifiedFolders.set(checked.id, project.checkedAt)
      }
    }
    if (!isCurrent()) return false
    updateWorkspace(
      state =>
        (state.catalogProjects = catalog.projects.map(entry =>
          entry.id === checked.id ? checked : entry
        ))
    )
    const restoring = checked.valid === true && checked.permission === 'granted'
    finishInitialPlan(restoring ? checked : null)
    return restoring
  }

  type CatalogRequest = { id: number; abort: AbortController }
  const [requestedCatalog, requestCatalog] = createSignal<CatalogRequest | null>(null)
  const catalogRead = createMemo(
    () => {
      const request = requestedCatalog()
      if (!request) return null
      onCleanup(() => request.abort.abort())
      return scanCatalog(request).then(() => request)
    },
    { loadingValue: null }
  )

  const catalogBusy = createMemo(() => read().catalogBusy || isPending(catalogRead))

  function refreshCatalog(): Promise<void> {
    if (!active || catalogMutations) return Promise.resolve()
    catalogAbort?.abort()
    const request = { id: ++catalogRequest, abort: new AbortController() }
    catalogAbort = request.abort
    // Initial load stays `loading`; subsequent scans are `refreshing`.
    setWorkspacePhase(
      setCatalogState(
        workspacePhase,
        workspacePhase.catalog === 'loading' ? 'loading' : 'refreshing'
      )
    )
    runWithOwner(null, () => requestCatalog(request))
    return runWithOwner(owner, () =>
      until(() => (catalogRead() === request ? true : undefined), { signal: request.abort.signal })
    ).then(
      () => {},
      cause => {
        if (!request.abort.signal.aborted) throw cause
      }
    )
  }

  async function scanCatalog(input: CatalogRequest) {
    const request = input.id,
      abort = input.abort
    const isCurrent = () => active && request === catalogRequest && catalogMutations === 0
    // A native waiter may evaluate the departing publication while the next
    // request is queued. Obsolete inputs must not restart filesystem work.
    if (!isCurrent() || abort.signal.aborted) return
    const publish = (listing: {
      projects: ProjectCatalogEntry[]
      libraries: LinkedLibraryEntry[]
    }) => {
      if (!isCurrent()) return
      updateWorkspace(state => {
        state.catalogProjects = withSessionOpens(listing.projects, request)
        state.libraries = listing.libraries
      })
      // First metadata drop ends the initial load banner; discovery may continue.
      if (workspacePhase.catalog === 'loading') {
        setWorkspacePhase(setCatalogState(workspacePhase, 'refreshing'))
      }
    }
    try {
      if (commandState.runtimeKind === 'tauri') {
        const desktop = await loadDesktopRuntime()
        markStartup(STARTUP_MARKS.desktopRuntimeLoaded)
        // Consume the launch copy even if a foreground action superseded the
        // initial scan before this adapter loaded. Later scans need fresh data.
        const launch = desktop.takeStartupCatalog()
        const prewarmed = request === 1 ? await launch : null
        if (!isCurrent()) return
        const [recent, nativeLibraries, nativeFavorites] = prewarmed
          ? [prewarmed.recent, prewarmed.libraries, prewarmed.favorites]
          : await Promise.all([
              desktop.loadNativeRecentProjects(),
              desktop.loadNativeProjectLibraries(),
              desktop.loadNativeProjectFavorites()
            ])
        if (!isCurrent()) return
        const favoritePaths = new Set(nativeFavorites.map(normalizeNativePath))
        const savedProjects: ProjectCatalogEntry[] = recent.map(entry => ({
          id: entry.id,
          name: entry.name,
          origin: 'native',
          locationKey: entry.path,
          libraryId: linkedNativeLibrary(entry.path, nativeLibraries)?.id,
          lastOpenedAt: entry.lastOpenedAt,
          createdAt: entry.createdAt,
          favorite: favoritePaths.has(normalizeNativePath(entry.path)),
          permission: 'unknown'
        }))
        const metadata = {
          projects: savedProjects,
          libraries: nativeLibraries.map(library => ({
            id: library.id,
            name: library.name,
            locationKey: library.path,
            createdAt: library.createdAt,
            lastUsedAt: library.lastUsedAt,
            permission: 'unknown' as const
          }))
        }
        publish(metadata)
        const restoring = await prepareInitialRestore(metadata, isCurrent, prewarmed?.selected)
        if (!isCurrent()) return
        // Booting into a workspace hides the library: validate linked folders and
        // recents once the restored project has the main thread.
        if (restoring) await whenIdle(abort.signal)
        if (!isCurrent()) return
        const checkedLibraries = await Promise.all(nativeLibraries.map(nativeLibraryEntry))
        if (!isCurrent()) return
        const permissions = new Map(
          checkedLibraries.map(library => [library.id, library.permission])
        )
        const discovered = (
          await Promise.all(
            nativeLibraries.map(library =>
              discoverNativeLibraryProjects(
                library,
                recent,
                favoritePaths,
                permissions.get(library.id) ?? 'missing'
              )
            )
          )
        ).flat()
        if (!isCurrent()) return
        const discoveredPaths = new Set(
          discovered.map(project => normalizeNativePath(project.locationKey))
        )
        const byPath = new Map(
          savedProjects.map(project => [normalizeNativePath(project.locationKey), project])
        )
        for (const project of discovered) {
          const path = normalizeNativePath(project.locationKey)
          const existing = byPath.get(path)
          byPath.set(path, existing ? { ...existing, libraryId: project.libraryId } : project)
        }
        // Standalone recents point at folders the user can move or delete outside Salp.
        const missingStandalone = new Set(
          (
            await Promise.all(
              [...byPath.values()]
                .filter(project => !project.libraryId)
                .map(async project =>
                  (await nativeFolderExists(project.locationKey)) === false ? project.id : null
                )
            )
          ).filter(id => id !== null)
        )
        if (!isCurrent()) return
        publish({
          projects: [...byPath.values()]
            .map(project => {
              const permission = project.libraryId
                ? (permissions.get(project.libraryId) ?? 'missing')
                : missingStandalone.has(project.id)
                  ? 'missing'
                  : 'granted'
              const valid =
                permission === 'granted' &&
                (!project.libraryId ||
                  discoveredPaths.has(normalizeNativePath(project.locationKey)))
              return {
                ...project,
                permission: valid ? permission : ('missing' as const),
                valid,
                error: valid ? undefined : 'Project folder is missing.'
              }
            })
            .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt),
          libraries: checkedLibraries
        })
      } else {
        // Read at entry, before this code had loaded. Later scans need fresh data.
        const taken = takeWebStartup()
        const startup =
          request === 1 && taken?.projectId === options.initialProjectId ? taken : null
        publish(
          await listWebCatalog({
            signal: abort.signal,
            metadata: startup?.catalog,
            onMetadata: async metadata => {
              publish(metadata)
              const restores = await prepareInitialRestore(
                metadata,
                isCurrent,
                null,
                startup?.project
              )
              // Other projects can wait until the restored one has the main thread.
              if (restores && isCurrent()) await whenIdle(abort.signal)
              if (!isCurrent()) abort.abort()
            }
          })
        )
      }
      if (isCurrent()) updateWorkspace(state => (state.catalogError = null))
    } catch (err) {
      if (isCurrent()) {
        finishInitialPlan(null)
        updateWorkspace(
          state => (state.catalogError = err instanceof Error ? err.message : String(err))
        )
      }
    } finally {
      if (isCurrent()) {
        setWorkspacePhase(setCatalogState(workspacePhase, 'idle'))
        markStartup(STARTUP_MARKS.catalogReady)
      }
    }
  }

  // Invalidate a scan before a foreground action can mutate its snapshot.
  // Resume reconciliation once overlapping actions finish, without making
  // the action wait for every linked folder to finish scanning.
  function catalogAction<Args extends unknown[], Result>(
    action: (...args: Args) => Promise<Result>
  ) {
    return async (...args: Args): Promise<Result> => {
      catalogMutations++
      catalogRequest++
      catalogAbort?.abort()
      try {
        return await action(...args)
      } finally {
        catalogMutations--
        if (active && catalogMutations === 0) void refreshCatalog()
      }
    }
  }

  let confirmReplace: ((next: OpenedProject) => Promise<boolean>) | undefined
  const selection = createProjectSelection<OpenedProject>({
    current: () => commandState.project,
    publish(opened) {
      publishProject(opened)
      if (opened) {
        markStartup(STARTUP_MARKS.projectActivated)
        updateWorkspace(state => (state.buildMode = opened.buildMode))
        // A listed native project only changes its recency, and so does the one
        // that a browser restores. Other web opens can change permissions and
        // validity, so they still need reconciliation.
        const isListed = opened.origin === 'native' || opened.id === restorable?.entry.id
        if (catalogMutations === 0 && !(isListed && touchCatalogProject(opened.id)))
          void refreshCatalog()
      }
    },
    release: opened => opened.session.dispose(),
    beforeReleaseCurrent: options.beforeReleaseCurrent,
    confirmReplace: async next => (await confirmReplace?.(next)) ?? true
  })
  const disposeCurrent = () => selection.close()

  /** Mark a catalog project as just opened; `false` when the catalog does not list it. */
  function touchCatalogProject(projectId: string): boolean {
    if (!commandState.catalogProjects.some(project => project.id === projectId)) return false
    openedDuringScan.set(projectId, { at: Date.now(), request: catalogRequest })
    updateWorkspace(state => {
      state.catalogProjects = withSessionOpens(state.catalogProjects, catalogRequest)
    })
    return true
  }

  function beginProjectSelection() {
    const activate = selection.begin()
    return (opened: OpenedProject) => {
      trackProjectWrites(opened)
      return activate(opened)
    }
  }

  function normalizeNativePath(path: string): string {
    return (path.startsWith('/') ? path : normalizeDocumentPath(path)).replace(/\/+$/, '')
  }

  async function openNativeWithIdentity(path: string, preferredName?: string) {
    const opening = sessionPort.open({ kind: 'native', path }, { mode: commandState.buildMode })
    try {
      return await Promise.all([opening, resolveNativeIdentity(path, preferredName)])
    } catch (error) {
      await opening.then(session => session.dispose()).catch(() => {})
      throw error
    }
  }

  async function resolveNativeIdentity(path: string, preferredName?: string) {
    const recent =
      commandState.catalogProjects.length > 0
        ? commandState.catalogProjects.map(entry => ({
            id: entry.id,
            name: entry.name,
            path: entry.locationKey,
            lastOpenedAt: entry.lastOpenedAt,
            createdAt: entry.createdAt
          }))
        : await (await loadDesktopRuntime()).loadNativeRecentProjects()
    const existing = recent.find(
      entry => normalizeNativePath(entry.path) === normalizeNativePath(path)
    )
    const now = Date.now()
    const name =
      preferredName ?? existing?.name ?? path.split(/[/\\]/).filter(Boolean).pop() ?? 'Project'
    const id = existing?.id ?? crypto.randomUUID()
    const createdAt = existing?.createdAt ?? now
    await (
      await loadDesktopRuntime()
    ).saveNativeRecentProject({
      id,
      name,
      path,
      lastOpenedAt: now,
      createdAt
    })
    return { id, name, createdAt }
  }

  /** `dropped` is a directory handle from a drag-and-drop; desktop builds always use the native picker. */
  async function openFolder(dropped?: FileSystemDirectoryHandle) {
    const activate = beginProjectSelection()
    beginLoad()
    setError(null)
    try {
      if (commandState.runtimeKind === 'tauri') {
        const desktop = await loadDesktopRuntime()
        const path = await desktop.pickNativeProjectDirectory()
        if (!(await desktop.createNativeFileSystem(path).exists('config.json'))) {
          await setUpFolder({
            name: path.split(/[/\\]/).findLast(Boolean) ?? path,
            service: desktop.createDesktopServiceClient(),
            rootPath: path,
            confirm: options.confirmFolderSetup
          })
        }
        const [session, identity] = await openNativeWithIdentity(path)
        await activate({
          id: identity.id,
          name: identity.name,
          origin: 'native',
          locationKey: path,
          fs: (await loadDesktopRuntime()).createNativeFileSystem(path),
          git: (await loadDesktopRuntime()).createNativeGit(path),
          session,
          buildMode: commandState.buildMode
        })
        return
      }

      await activate(
        await openDirectFolder(
          { mode: commandState.buildMode },
          dropped,
          options.confirmFolderSetup
        )
      )
    } catch (err) {
      if (!isFolderSelectionCancelled(err)) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      finishLoad()
    }
  }

  /** The New project window reports a create failure itself, keeping its draft. */
  const createFailed = (err: unknown): CreateProjectResult => ({
    kind: 'failed',
    message: err instanceof Error ? err.message : String(err)
  })
  const opened = (activated: boolean): CreateProjectResult =>
    activated ? { kind: 'created' } : { kind: 'cancelled' }

  async function createBrowserProject(options: ScaffoldOptions): Promise<CreateProjectResult> {
    const activate = beginProjectSelection()
    beginLoad()
    setError(null)
    const task = taskProgress.start({
      label: `Create ${options.name}`,
      icon: 'folder-plus',
      detail: 'Scaffolding project files'
    })
    try {
      const created = await createOpfsProject(options.name, options, {
        mode: commandState.buildMode
      })
      task.update({ detail: 'Opening and indexing project' })
      return opened(await activate(created))
    } catch (err) {
      task.fail(err)
      return createFailed(err)
    } finally {
      task.finish()
      finishLoad()
    }
  }

  /** Imports finish in a new storage location before replacing the active project. */
  async function importArchive(name: string, bytes: Uint8Array): Promise<OpenedProject | null> {
    const activate = beginProjectSelection()
    beginLoad()
    setError(null)
    let task: ProgressTask | undefined
    try {
      if (commandState.runtimeKind !== 'tauri') {
        task = taskProgress.start({
          label: `Import ${name}`,
          icon: 'file-archive',
          detail: 'Extracting archive into a new project'
        })
        const imported = await importArchiveProject(name, bytes, { mode: commandState.buildMode })
        task.update({ detail: 'Opening and indexing imported project' })
        return (await activate(imported)) ? imported : null
      }
      const native = await loadDesktopRuntime()
      const parent = await native.pickNativeImportDirectory()
      task = taskProgress.start({
        label: `Import ${name}`,
        icon: 'file-archive',
        detail: 'Extracting archive into a new project'
      })
      const fs = native.createNativeFileSystem(parent)

      const stem = portableFolderName(name.replace(/\.[^.]+$/, ''), 'Imported project')
      let directory = stem
      for (let n = 2; await fs.exists(directory); n++) directory = `${stem} (${n})`
      await fs.createDirectory(directory)
      const path = joinNativePath(parent, directory)
      try {
        await importProjectMcaddon({ rootPath: path, bytes })
      } catch (cause) {
        await fs.remove(directory)
        throw cause
      }
      task.update({ detail: 'Opening and indexing imported project' })
      const [session, identity] = await openNativeWithIdentity(path, directory)
      const imported: OpenedProject = {
        id: identity.id,
        name: identity.name,
        origin: 'native',
        locationKey: path,
        fs: native.createNativeFileSystem(path),
        git: native.createNativeGit(path),
        session,
        buildMode: commandState.buildMode
      }
      return (await activate(imported)) ? imported : null
    } catch (cause) {
      if (!isFolderSelectionCancelled(cause)) {
        task?.fail(cause)
        setError(cause instanceof Error ? cause.message : String(cause))
        throw cause
      }
      return null
    } finally {
      task?.finish()
      finishLoad()
    }
  }

  async function createNativeProject(options: ScaffoldOptions): Promise<CreateProjectResult> {
    const activate = beginProjectSelection()
    beginLoad()
    setError(null)
    let task: ProgressTask | undefined
    try {
      const path = await (await loadDesktopRuntime()).pickNativeProjectDirectory()
      task = taskProgress.start({
        label: `Create ${options.name}`,
        icon: 'folder-plus',
        detail: 'Scaffolding project files'
      })
      await (await loadDesktopRuntime()).scaffoldNativeProject(path, options)
      task.update({ detail: 'Opening and indexing project' })
      const [session, identity] = await openNativeWithIdentity(path, options.name)
      return opened(
        await activate({
          id: identity.id,
          name: identity.name,
          origin: 'native',
          locationKey: path,
          fs: (await loadDesktopRuntime()).createNativeFileSystem(path),
          git: (await loadDesktopRuntime()).createNativeGit(path),
          session,
          buildMode: commandState.buildMode
        })
      )
    } catch (err) {
      if (isFolderSelectionCancelled(err)) return { kind: 'cancelled' }
      task?.fail(err)
      return createFailed(err)
    } finally {
      task?.finish()
      finishLoad()
    }
  }

  async function linkLibrary(dropped?: FileSystemDirectoryHandle) {
    beginLoad()
    setError(null)
    try {
      if (commandState.runtimeKind === 'tauri') {
        const path = await (await loadDesktopRuntime()).pickNativeProjectLibraryDirectory()
        await (await loadDesktopRuntime()).createNativeFileSystem(path).createDirectory('projects')
        const existing = commandState.libraries.find(
          library => normalizeNativePath(library.locationKey) === normalizeNativePath(path)
        )
        const now = Date.now()
        await (
          await loadDesktopRuntime()
        ).saveNativeProjectLibrary({
          id: existing?.id ?? crypto.randomUUID(),
          name: path.split(/[/\\]/).filter(Boolean).pop() ?? 'Linked project folder',
          path,
          lastUsedAt: now,
          createdAt: existing?.createdAt ?? now
        })
      } else {
        await linkProjectsLibrary(dropped)
      }
      await refreshCatalog()
    } catch (err) {
      if (!isFolderSelectionCancelled(err)) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      finishLoad()
    }
  }

  async function unlinkLibrary(libraryId: string) {
    beginLoad()
    setError(null)
    try {
      if (commandState.runtimeKind === 'tauri') {
        const library = commandState.libraries.find(entry => entry.id === libraryId)
        if (library) {
          const projectsRoot = `${normalizeNativePath(joinNativePath(library.locationKey, 'projects'))}/`
          const recent = await (await loadDesktopRuntime()).loadNativeRecentProjects()
          await Promise.all(
            recent
              .filter(entry => normalizeNativePath(entry.path).startsWith(projectsRoot))
              .map(async entry => (await loadDesktopRuntime()).removeNativeRecentProject(entry.id))
          )
        }
        await (await loadDesktopRuntime()).removeNativeProjectLibrary(libraryId)
      } else {
        await unlinkProjectsLibrary(libraryId)
      }
      if (commandState.project?.libraryId === libraryId) {
        await disposeCurrent()
      }
      await refreshCatalog()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      finishLoad()
    }
  }

  async function toggleFavorite(projectId: string) {
    const entry = commandState.catalogProjects.find(project => project.id === projectId)
    if (!entry) {
      return
    }
    const favorite = !entry.favorite
    try {
      if (commandState.runtimeKind === 'tauri') {
        await (await loadDesktopRuntime()).saveNativeProjectFavorite(entry.locationKey, favorite)
      } else {
        await setCatalogProjectFavorite(projectId, favorite)
      }
      updateWorkspace(
        state =>
          (state.catalogProjects = commandState.catalogProjects.map(project =>
            project.id === projectId ? { ...project, favorite } : project
          ))
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function createInLibrary(
    libraryId: string,
    options: ScaffoldOptions
  ): Promise<CreateProjectResult> {
    const activate = beginProjectSelection()
    beginLoad()
    setError(null)
    const task = taskProgress.start({
      label: `Create ${options.name}`,
      icon: 'folder-plus',
      detail: 'Scaffolding project files in linked folder'
    })
    try {
      if (commandState.runtimeKind === 'tauri') {
        const library = commandState.libraries.find(entry => entry.id === libraryId)
        if (!library) {
          throw new Error('Linked project folder not found. Link the folder again.')
        }
        const scaffold = await (
          await loadDesktopRuntime()
        ).scaffoldNativeLibraryProject(library.locationKey, options)
        task.update({ detail: 'Opening and indexing project' })
        const [session, identity] = await openNativeWithIdentity(scaffold.path, options.name)
        return opened(
          await activate({
            id: identity.id,
            name: identity.name,
            origin: 'native',
            locationKey: scaffold.path,
            libraryId,
            fs: (await loadDesktopRuntime()).createNativeFileSystem(scaffold.path),
            git: (await loadDesktopRuntime()).createNativeGit(scaffold.path),
            session,
            buildMode: commandState.buildMode
          })
        )
      }
      const created = await createLibraryProject(libraryId, options.name, options, {
        mode: commandState.buildMode
      })
      task.update({ detail: 'Opening and indexing project' })
      return opened(await activate(created))
    } catch (err) {
      task.fail(err)
      return createFailed(err)
    } finally {
      task.finish()
      finishLoad()
    }
  }

  async function openFromCatalog(projectId: string) {
    const activate = beginProjectSelection()
    beginLoad()
    setError(null)
    try {
      if (commandState.runtimeKind === 'tauri') {
        const entry = commandState.catalogProjects.find(p => p.id === projectId)
        if (!entry) {
          throw new Error('Project not found')
        }
        // The catalog can be stale: the folder may have been moved or deleted since the last scan.
        if (
          !takeVerifiedFolder(entry.locationKey) &&
          (await nativeFolderExists(entry.locationKey)) === false
        ) {
          markProjectMissing(entry.id)
          throw new Error(missingFolderMessage(entry))
        }
        const [session, desktop] = await Promise.all([
          sessionPort.open(
            { kind: 'native', path: entry.locationKey },
            { mode: commandState.buildMode }
          ),
          loadDesktopRuntime()
        ])
        // Update recents metadata in the background so project activation is not stalled by disk I/O.
        void desktop
          .saveNativeRecentProject({
            id: entry.id,
            name: entry.name,
            path: entry.locationKey,
            lastOpenedAt: Date.now(),
            createdAt: entry.createdAt
          })
          .catch(cause => {
            console.warn('[salp] Failed to update recent native project timestamp.', cause)
          })
        await activate({
          id: entry.id,
          name: entry.name,
          origin: 'native',
          locationKey: entry.locationKey,
          libraryId: entry.libraryId,
          fs: desktop.createNativeFileSystem(entry.locationKey),
          git: desktop.createNativeGit(entry.locationKey),
          session,
          buildMode: commandState.buildMode
        })
        return
      }

      const checked = restorable?.entry.id === projectId ? restorable : undefined
      await activate(
        checked
          ? await openCatalogProject(projectId, { mode: commandState.buildMode }, checked)
          : await openCatalogProject(projectId, { mode: commandState.buildMode })
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      finishLoad()
    }
  }

  const openWebProject = catalogAction(openFromCatalog)
  async function openProject(projectId: string) {
    // Keep the launch scan alive while the restored project opens.
    if (hostPorts.kind === 'tauri') return openFromCatalog(projectId)
    if (restorable?.entry.id !== projectId || !takeVerifiedFolder(projectId)) restorable = null
    try {
      await (restorable ? openFromCatalog : openWebProject)(projectId)
    } finally {
      restorable = null
    }
  }

  async function removeFromCatalog(projectId: string, deleteFiles = false) {
    const entry = commandState.catalogProjects.find(project => project.id === projectId)
    if (entry?.origin === 'fsa-library' || entry?.libraryId) {
      return
    }
    if (commandState.runtimeKind === 'tauri') {
      await (await loadDesktopRuntime()).removeNativeRecentProject(projectId)
    } else {
      setError(null)
      try {
        await removeCatalogProject(projectId, deleteFiles)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return
      }
    }
    if (commandState.project?.id === projectId) {
      await disposeCurrent()
    }
    await refreshCatalog()
  }

  async function renameInCatalog(projectId: string, name: string) {
    if (commandState.runtimeKind === 'web') {
      await renameCatalogProject(projectId, name)
    } else {
      const entry = commandState.catalogProjects.find(project => project.id === projectId)
      if (entry) {
        await (
          await loadDesktopRuntime()
        ).saveNativeRecentProject({
          id: entry.id,
          name,
          path: entry.locationKey,
          lastOpenedAt: entry.lastOpenedAt,
          createdAt: entry.createdAt
        })
      }
    }
    if (commandState.project?.id === projectId) {
      publishProject({ ...commandState.project, name })
    }
    await refreshCatalog()
  }

  async function closeProject() {
    await disposeCurrent()
  }

  /** Points a standalone native project whose folder went missing at its new location. */
  async function locateProject(projectId: string) {
    const entry = commandState.catalogProjects.find(project => project.id === projectId)
    if (!entry || !canLocateProject(entry)) return
    setError(null)
    try {
      const desktop = await loadDesktopRuntime()
      const path = await desktop.pickNativeProjectDirectory()
      const target = normalizeNativePath(path)
      const other = commandState.catalogProjects.find(
        project => project.id !== entry.id && normalizeNativePath(project.locationKey) === target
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
      await desktop.saveNativeRecentProject({
        id: entry.id,
        name: entry.name,
        path,
        lastOpenedAt: entry.lastOpenedAt,
        createdAt: entry.createdAt
      })
      if (entry.favorite && moved) await desktop.saveNativeProjectFavorite(entry.locationKey, false)
    } catch (err) {
      if (!isFolderSelectionCancelled(err)) {
        setError(err instanceof Error ? err.message : String(err))
      }
    }
  }

  // Folders deleted in Finder or Explorer leave a broken workbench behind. Leaving the
  // window is how that happens, so check the open native project when focus returns.
  let checkingOpenFolder = false
  // A project the user chose to keep open after its folder vanished is not asked about again.
  let keptMissing: OpenedProject | null = null
  const settledSelection = () => catalogMutations === 0 && !workspaceIsLoading(workspacePhase)
  let closeMissing: ((close: () => Promise<void>) => Promise<boolean>) | undefined
  async function closeIfFolderMissing() {
    const current = commandState.project
    if (checkingOpenFolder || !current || current.origin !== 'native') return
    if (current === keptMissing || !settledSelection()) return
    checkingOpenFolder = true
    try {
      if ((await nativeFolderExists(current.locationKey)) !== false) return
      // An open started meanwhile owns the selection; closing now would cancel it.
      if (!active || commandState.project !== current || !settledSelection()) return
      const entry = commandState.catalogProjects.find(project => project.id === current.id)
      markProjectMissing(current.id)
      setError(missingFolderMessage(entry ?? current))
      const close = () => disposeCurrent()
      const closed = await (closeMissing?.(close) ?? close().then(() => true))
      if (!closed) keptMissing = current
    } catch (cause) {
      console.warn('[salp] Could not close a project whose folder is missing.', cause)
    } finally {
      checkingOpenFolder = false
    }
  }
  if (typeof window !== 'undefined') {
    const onFocus = () => void closeIfFolderMissing()
    window.addEventListener('focus', onFocus)
    onCleanup(() => window.removeEventListener('focus', onFocus))
  }

  onCleanup(() => {
    // Route disposal revokes admitted operations before draining resources and
    // makes folder/session preparations that finish later obsolete candidates.
    void closeProject().catch(cause =>
      console.error('[salp] Could not close project on disposal.', cause)
    )
  })

  /**
   * Switch development/release in place. The session keeps its sources,
   * overlays and caches, so editors and language services stay as they are.
   */
  async function setBuildMode(mode: SalpBuildMode) {
    const current = commandState.project
    if (current) {
      try {
        await current.session.setMode(mode)
      } catch (err) {
        // The session keeps its previous mode; say why the selector did not change.
        setError(err instanceof Error ? err.message : String(err))
        throw err
      }
      // A project opened meanwhile chose its own mode.
      if (commandState.project !== current) return
      current.buildMode = mode
    }
    updateWorkspace(state => (state.buildMode = mode))
  }

  /** Change the open session's profile, targets or one-off overwrite rules in place. */
  async function configureSession(configuration: SessionConfiguration) {
    await commandState.project?.session.configure(configuration)
  }

  /**
   * Switch the open session to `profile`, whose compile mode is `mode`, applying
   * `configuration` (the profile's own targets by default). Like a mode switch,
   * the session keeps its sources, overlays and caches.
   */
  async function setBuildProfile(
    profile: string,
    mode: SalpBuildMode,
    configuration: SessionConfiguration = { profile }
  ) {
    const current = commandState.project
    if (current) {
      try {
        await current.session.configure(configuration)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        throw err
      }
      if (commandState.project !== current) return
      current.buildMode = mode
      current.buildProfile = profile
    }
    updateWorkspace(state => {
      state.buildProfile = profile
      state.buildMode = mode
    })
  }

  /** Read access to a catalog project without opening it; `null` when that would need a prompt. */
  async function catalogProjectFileSystem(
    entry: ProjectCatalogEntry
  ): Promise<ProjectFileSystem | null> {
    if (commandState.runtimeKind === 'tauri') {
      return (await loadDesktopRuntime()).createNativeFileSystem(entry.locationKey)
    }
    return webCatalogProjectFileSystem(entry)
  }

  onSettled(() =>
    untrack(() => {
      void refreshCatalog().then(() => {
        if (active && commandState.runtimeKind === 'web' && !commandState.project)
          scheduleIdleBuildWasmPrefetch()
      })
    })
  )

  return {
    snapshot,
    /**
     * Sets what decides whether `next` may replace the open project, which was usable while `next`
     * loaded. Without it, every project may.
     */
    onReplace(handler: NonNullable<typeof confirmReplace>) {
      confirmReplace = handler
    },
    /**
     * Sets what closes the open project after its folder disappeared. It calls `close`, or resolves
     * to `false` to keep the project open. Without it, the project just closes.
     */
    onFolderMissing(handler: NonNullable<typeof closeMissing>) {
      closeMissing = handler
    },
    projectNow: () => commandState.project,
    /** Transfer a prepared session into canonical selection ownership. */
    activateProject: (opened: OpenedProject) => beginProjectSelection()(opened),
    runtimeKind,
    scaffoldCatalog,
    hub,
    loading,
    catalog,
    catalogBusy,
    catalogLabel,
    initialProjectPlan,
    error,
    project,
    subscribeProjectChange,
    catalogProjects,
    libraries,
    buildMode,
    buildProfile,
    hasProject,
    ensureScaffoldCatalog,
    refreshCatalog,
    openProject,
    setBuildMode,
    setBuildProfile,
    configureSession,
    clear: closeProject,
    openFolder: catalogAction(openFolder),
    createBrowserProject: catalogAction(createBrowserProject),
    createNativeProject: catalogAction(createNativeProject),
    importArchive: catalogAction(importArchive),
    linkLibrary: catalogAction(linkLibrary),
    unlinkLibrary: catalogAction(unlinkLibrary),
    toggleFavorite: catalogAction(toggleFavorite),
    createInLibrary: catalogAction(createInLibrary),
    removeFromCatalog: catalogAction(removeFromCatalog),
    locateProject: catalogAction(locateProject),
    renameInCatalog: catalogAction(renameInCatalog),
    catalogProjectFileSystem
  }
}
