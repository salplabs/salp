import { taskProgress, type ProgressTask } from '~/shared/taskProgress'
import { importProjectMcaddon, portableFolderName } from '@salplabs/ide-runtime/browser'
import { createMemo, getOwner, onCleanup, refresh, runWithOwner, until } from '@solidjs/signals'
import {
  chooseProjectFolder,
  createHostRuntimePorts,
  createLibraryProject,
  createOpfsProject,
  hubCapabilities,
  importArchiveProject,
  loadScaffoldCatalog,
  openCatalogProject,
  openDirectFolder,
  setUpFolder,
  type CheckedWebProject,
  type ConfirmFolderSetup,
  type OpenedProject,
  type SalpBuildMode,
  type SessionConfiguration,
  type ScaffoldCatalog,
  type ScaffoldOptions
} from '@salplabs/ide-runtime/browser/hub'
import { Cell } from '~/utils/cell'
import { messageOf, useProjectCatalog } from './useProjectCatalog'
import { isFolderSelectionCancelled } from '../utils/folderSelection'
import type { CreateProjectResult } from '../utils/libraryTypes'
import {
  joinNativePath,
  loadDesktopRuntime,
  missingFolderMessage,
  nativeFolderExists,
  nativeFolderName
} from '../utils/nativeProjects'
import type { OpenProject } from '../utils/openProject'
import { trackProjectWrites } from '../utils/projectWrites'
import { STARTUP_MARKS, markStartup } from '~/utils/startupMarks'

export type ProjectWorkspaceOptions = {
  initialProjectId?: string | null
  openProject: OpenProject
  /** Asks before an opened folder of packs gets a `config.json`. Without it, none does. */
  confirmFolderSetup?: ConfirmFolderSetup
}

export function useProjectWorkspace(options: ProjectWorkspaceOptions) {
  const { openProject } = options
  const { project, projectNow } = openProject
  // Boot sets the kind of the runtime once. It doesn't change.
  const { kind: runtimeKind, projectSession } = createHostRuntimePorts()

  const isNative = runtimeKind === 'tauri'
  const catalog = useProjectCatalog({
    openProject,
    isNative,
    initialProjectId: options.initialProjectId
  })
  const { libraries, findProject, load, setError, reportUnlessCancelled, catalogAction } = catalog
  const buildMode = new Cell<SalpBuildMode>('debug')
  const buildProfile = new Cell('dev')
  const scaffoldCatalog = new Cell<ScaffoldCatalog | null>(null)
  const hub = hubCapabilities()
  const owner = getOwner()

  onCleanup(
    openProject.subscribeProjectChange((_previous, next) => {
      if (!next) return
      buildMode.set(next.buildMode)
      markStartup(STARTUP_MARKS.projectActivated)
    })
  )
  let active = true
  onCleanup(() => {
    active = false
    // Folders and sessions that are still being prepared aren't opened any more.
    void openProject
      .close()
      .catch(cause => console.error('[salp] Could not close project on disposal.', cause))
  })

  let creationCatalog: Promise<ScaffoldCatalog> | undefined
  let creationFailed = false
  const creationRead = createMemo<ScaffoldCatalog | null>(() => loadScaffoldCatalog(), {
    lazy: true,
    loadingValue: null
  })
  function ensureScaffoldCatalog(): Promise<ScaffoldCatalog> {
    if (scaffoldCatalog.now) return Promise.resolve(scaffoldCatalog.now)
    if (creationCatalog) return creationCatalog
    const pending = (async () => {
      if (creationFailed) {
        // Without this, failing again with the same message shows no new toast.
        setError(null)
        void refresh(creationRead).catch(() => {})
      }
      const loaded = await runWithOwner(owner, () => until(() => creationRead() ?? undefined))
      if (!active) throw new DOMException('Project workspace closed', 'AbortError')
      scaffoldCatalog.set(loaded)
      creationFailed = false
      return loaded
    })()
      .catch(err => {
        creationFailed = true
        if (active) setError(messageOf(err))
        throw err
      })
      .finally(() => {
        if (creationCatalog === pending) creationCatalog = undefined
      })
    creationCatalog = pending
    return pending
  }

  /**
   * Call this before the project is prepared, and the result with the project. A newer request makes
   * this one obsolete, so first let the user choose a folder, which they can cancel.
   */
  function beginOpening() {
    const activate = openProject.begin()
    return (opened: OpenedProject) => {
      trackProjectWrites(opened)
      return activate(opened)
    }
  }

  const openNativeSession = (path: string) =>
    projectSession.open({ kind: 'native', path }, { mode: buildMode.now })

  async function nativeProject(
    path: string,
    entry: { id: string; name: string; libraryId?: string },
    session: OpenedProject['session']
  ): Promise<OpenedProject> {
    const desktop = await loadDesktopRuntime()
    return {
      id: entry.id,
      name: entry.name,
      origin: 'native',
      locationKey: path,
      libraryId: entry.libraryId,
      fs: desktop.createNativeFileSystem(path),
      git: desktop.createNativeGit(path),
      session,
      buildMode: buildMode.now
    }
  }

  /** Opens the folder of a project and adds it to the catalog. */
  async function openNativeFolder(
    path: string,
    added: { name?: string; libraryId?: string } = {}
  ): Promise<OpenedProject> {
    const opening = openNativeSession(path)
    try {
      const [session, { id, name }] = await Promise.all([
        opening,
        catalog.saveNativeProject(path, added.name)
      ])
      return await nativeProject(path, { id, name, libraryId: added.libraryId }, session)
    } catch (error) {
      await opening.then(session => session.dispose()).catch(() => {})
      throw error
    }
  }

  async function chooseNativeFolder(): Promise<string> {
    const desktop = await loadDesktopRuntime()
    const path = await desktop.pickNativeProjectDirectory()
    if (!(await desktop.createNativeFileSystem(path).exists('config.json'))) {
      await setUpFolder({
        name: nativeFolderName(path) ?? path,
        service: desktop.createDesktopServiceClient(),
        rootPath: path,
        confirm: options.confirmFolderSetup
      })
    }
    return path
  }

  async function chooseFolder(dropped?: FileSystemDirectoryHandle) {
    if (isNative) {
      const path = await chooseNativeFolder()
      return () => openNativeFolder(path)
    }
    const folder = await chooseProjectFolder(dropped, options.confirmFolderSetup)
    return () => openDirectFolder(folder, { mode: buildMode.now })
  }

  /** `dropped` is a directory handle from a drag-and-drop; desktop builds always use the native picker. */
  function openFolder(dropped?: FileSystemDirectoryHandle): Promise<void> {
    return load(async () => {
      try {
        const openChosen = await chooseFolder(dropped)
        const activate = beginOpening()
        await activate(await openChosen())
      } catch (cause) {
        reportUnlessCancelled(cause)
      }
    })
  }

  /**
   * Opens what `scaffold` creates. It calls `start` once the user has chosen a folder. The New
   * project window reports a failure itself and keeps its draft.
   */
  function create(
    name: string,
    scaffold: (start: (detail: string) => ProgressTask) => Promise<OpenedProject>
  ): Promise<CreateProjectResult> {
    return load(async () => {
      let task: ProgressTask | undefined
      let activate: ReturnType<typeof beginOpening> | undefined
      try {
        const created = await scaffold(detail => {
          activate = beginOpening()
          return (task = taskProgress.start({
            label: `Create ${name}`,
            icon: 'folder-plus',
            detail
          }))
        })
        return { kind: (await activate?.(created)) ? 'created' : 'cancelled' }
      } catch (cause) {
        if (!task && isFolderSelectionCancelled(cause)) return { kind: 'cancelled' }
        task?.fail(cause)
        return { kind: 'failed', message: messageOf(cause) }
      } finally {
        task?.finish()
      }
    })
  }
  const OPENING_CREATED = { detail: 'Opening and indexing project' }

  const createBrowserProject = (scaffold: ScaffoldOptions) =>
    create(scaffold.name, async start => {
      const task = start('Scaffolding project files')
      const created = await createOpfsProject(scaffold.name, scaffold, { mode: buildMode.now })
      task.update(OPENING_CREATED)
      return created
    })

  const createNativeProject = (scaffold: ScaffoldOptions) =>
    create(scaffold.name, async start => {
      const desktop = await loadDesktopRuntime()
      const path = await desktop.pickNativeProjectDirectory()
      const task = start('Scaffolding project files')
      await desktop.scaffoldNativeProject(path, scaffold)
      task.update(OPENING_CREATED)
      return openNativeFolder(path, { name: scaffold.name })
    })

  const createInLibrary = (libraryId: string, scaffold: ScaffoldOptions) =>
    create(scaffold.name, async start => {
      const task = start('Scaffolding project files in linked folder')
      if (!isNative) {
        const created = await createLibraryProject(libraryId, scaffold.name, scaffold, {
          mode: buildMode.now
        })
        task.update(OPENING_CREATED)
        return created
      }
      const library = libraries.now.find(entry => entry.id === libraryId)
      if (!library) throw new Error('Linked project folder not found. Link the folder again.')
      const desktop = await loadDesktopRuntime()
      const { path } = await desktop.scaffoldNativeLibraryProject(library.locationKey, scaffold)
      task.update(OPENING_CREATED)
      return openNativeFolder(path, { name: scaffold.name, libraryId })
    })

  /** Extracts the archive into a new folder in `parent`. */
  async function extractNativeArchive(parent: string, name: string, bytes: Uint8Array) {
    const fs = (await loadDesktopRuntime()).createNativeFileSystem(parent)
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
    return { path, name: directory }
  }

  /** Imports finish in a new storage location before replacing the active project. */
  function importArchive(name: string, bytes: Uint8Array): Promise<OpenedProject | null> {
    return load(async () => {
      let task: ProgressTask | undefined
      let activate: ReturnType<typeof beginOpening> | undefined
      const start = () => {
        activate = beginOpening()
        return (task = taskProgress.start({
          label: `Import ${name}`,
          icon: 'file-archive',
          detail: 'Extracting archive into a new project'
        }))
      }
      const opening = { detail: 'Opening and indexing imported project' }
      try {
        let imported: OpenedProject
        if (isNative) {
          const parent = await (await loadDesktopRuntime()).pickNativeImportDirectory()
          const importing = start()
          const folder = await extractNativeArchive(parent, name, bytes)
          importing.update(opening)
          imported = await openNativeFolder(folder.path, folder)
        } else {
          const importing = start()
          imported = await importArchiveProject(name, bytes, { mode: buildMode.now })
          importing.update(opening)
        }
        return (await activate?.(imported)) ? imported : null
      } catch (cause) {
        if (isFolderSelectionCancelled(cause)) return null
        task?.fail(cause)
        setError(messageOf(cause))
        throw cause
      } finally {
        task?.finish()
      }
    })
  }

  async function openNativeEntry(id: string): Promise<OpenedProject> {
    const entry = findProject(id)
    if (!entry) throw new Error('Project not found')
    const { name, locationKey: path, createdAt } = entry
    // The catalog can be stale: the folder may have been moved or deleted since the last scan.
    if (!catalog.takeVerifiedFolder(path) && (await nativeFolderExists(path)) === false) {
      catalog.markProjectMissing(id)
      throw new Error(missingFolderMessage(entry))
    }
    const [session, desktop] = await Promise.all([openNativeSession(path), loadDesktopRuntime()])
    // Update recents metadata in the background so project activation is not stalled by disk I/O.
    void desktop
      .saveNativeRecentProject({ id, name, path, lastOpenedAt: Date.now(), createdAt })
      .catch(cause => {
        console.warn('[salp] Failed to update recent native project timestamp.', cause)
      })
    return nativeProject(path, entry, session)
  }

  function openFromCatalog(id: string, checked?: CheckedWebProject): Promise<void> {
    const activate = beginOpening()
    return load(async () => {
      try {
        await activate(
          isNative
            ? await openNativeEntry(id)
            : await openCatalogProject(id, { mode: buildMode.now }, checked)
        )
      } catch (cause) {
        setError(messageOf(cause))
      }
    })
  }

  const openListed = catalogAction(openFromCatalog)
  async function open(id: string) {
    // Keep the launch scan alive while the restored project opens.
    if (isNative) return openFromCatalog(id)
    const checked = catalog.takeRestorable(id)
    try {
      await (checked ? openFromCatalog(id, checked) : openListed(id))
    } finally {
      catalog.forgetRestorable()
    }
  }

  // Folders deleted in Finder or Explorer leave a broken workbench behind. Leaving the
  // window is how that happens, so check the open native project when focus returns.
  let checkingOpenFolder = false
  // A project the user chose to keep open after its folder vanished is not asked about again.
  let keptMissing: OpenedProject | null = null
  let closeMissing: ((close: () => Promise<void>) => Promise<boolean>) | undefined
  async function closeIfFolderMissing() {
    const current = projectNow()
    if (checkingOpenFolder || !current || current.origin !== 'native') return
    if (current === keptMissing || !catalog.isSettledNow()) return
    checkingOpenFolder = true
    try {
      if ((await nativeFolderExists(current.locationKey)) !== false) return
      // An open started meanwhile owns the selection; closing now would cancel it.
      if (!active || projectNow() !== current || !catalog.isSettledNow()) return
      const entry = findProject(current.id)
      catalog.markProjectMissing(current.id)
      setError(missingFolderMessage(entry ?? current))
      const { close } = openProject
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

  /**
   * Changes the session of the open project in place. It keeps its sources, overlays and caches, so
   * editors and language services stay as they are. Returns false if another project opened meanwhile,
   * which has its own settings.
   */
  async function changeSession(
    change: (session: OpenedProject['session']) => Promise<unknown>,
    next: Partial<Pick<OpenedProject, 'buildMode' | 'buildProfile'>>
  ): Promise<boolean> {
    const current = projectNow()
    if (!current) return true
    try {
      await change(current.session)
    } catch (cause) {
      // The session keeps its previous settings; say why the selector did not change.
      setError(messageOf(cause))
      throw cause
    }
    if (projectNow() !== current) return false
    Object.assign(current, next)
    return true
  }

  async function setBuildMode(mode: SalpBuildMode) {
    if (await changeSession(session => session.setMode(mode), { buildMode: mode }))
      buildMode.set(mode)
  }

  /**
   * Switch the open session to `profile`, whose compile mode is `mode`, applying
   * `configuration` (the profile's own targets by default).
   */
  async function setBuildProfile(
    profile: string,
    mode: SalpBuildMode,
    configuration: SessionConfiguration = { profile }
  ) {
    const next = { buildMode: mode, buildProfile: profile }
    if (!(await changeSession(session => session.configure(configuration), next))) return
    buildProfile.set(profile)
    buildMode.set(mode)
  }

  /** Change the open session's profile, targets or one-off overwrite rules in place. */
  async function configureSession(configuration: SessionConfiguration) {
    await projectNow()?.session.configure(configuration)
  }

  return {
    project,
    projectNow,
    hasProject: createMemo(() => project() !== null),
    subscribeProjectChange: openProject.subscribeProjectChange,
    onReplace: openProject.onReplace,
    clear: openProject.close,
    /**
     * Sets what closes the open project after its folder disappeared. It calls `close`, or resolves
     * to `false` to keep the project open. Without it, the project just closes.
     */
    onFolderMissing(handler: NonNullable<typeof closeMissing>) {
      closeMissing = handler
    },
    runtimeKind: () => runtimeKind,
    hub: () => hub,
    ...catalog.library,
    scaffoldCatalog: () => scaffoldCatalog.value,
    ensureScaffoldCatalog,
    buildMode: () => buildMode.value,
    buildProfile: () => buildProfile.value,
    setBuildMode,
    setBuildProfile,
    configureSession,
    openProject: open,
    openFolder: catalogAction(openFolder),
    createBrowserProject: catalogAction(createBrowserProject),
    createNativeProject: catalogAction(createNativeProject),
    createInLibrary: catalogAction(createInLibrary),
    importArchive: catalogAction(importArchive)
  }
}
