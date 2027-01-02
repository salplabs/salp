import { taskProgress, type ProgressTask } from '~/shell/taskProgress'
import { importProjectMcaddon, portableFolderName } from '@salplabs/ide-runtime/browser'
import { createMemo, onCleanup } from '@solidjs/signals'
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
  type ScaffoldCatalog,
  type ScaffoldOptions
} from '@salplabs/ide-runtime/browser/hub'
import { DEFAULT_PROFILE } from '~/builds/buildProfiles'
import { Cell } from '~/shared/cell'
import { messageOf, useProjectCatalog } from './useProjectCatalog'
import { isFolderSelectionCancelled } from './folderSelection'
import type { CreateProjectResult } from './library/libraryTypes'
import {
  joinNativePath,
  loadDesktopRuntime,
  missingFolderMessage,
  nativeFolderExists,
  nativeFolderName
} from './nativeProjects'
import type { ActiveProject, ProjectClosing } from './activeProject'
import { STARTUP_MARKS, markStartup } from '~/shared/startupMarks'

type ProjectWorkspaceOptions = {
  initialProjectId?: string | null
  openProject: ActiveProject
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
    reopen: ({ id, buildMode }, signal) =>
      isNative
        ? openNativeEntry(id, signal, buildMode)
        : openCatalogProject(id, { mode: buildMode }),
    isNative,
    initialProjectId: options.initialProjectId
  })
  const { libraries, findProject, load, setError, reportUnlessCancelled, catalogAction } = catalog
  const modeNow = () => projectNow()?.buildMode ?? 'debug'
  const scaffoldCatalog = new Cell<ScaffoldCatalog | null>(null)
  const hub = hubCapabilities()

  onCleanup(
    openProject.subscribeProjectChange((_previous, next) => {
      if (!next) return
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

  let loadingScaffold: Promise<ScaffoldCatalog> | undefined
  let retryScaffold = false
  function ensureScaffoldCatalog(): Promise<ScaffoldCatalog> {
    if (scaffoldCatalog.now) return Promise.resolve(scaffoldCatalog.now)
    if (loadingScaffold) return loadingScaffold
    // Clear the last failure so an identical error on retry gets another toast.
    if (retryScaffold) setError(null)
    loadingScaffold = loadScaffoldCatalog()
      .then(loaded => {
        checkWindow()
        scaffoldCatalog.set(loaded)
        return loaded
      })
      .catch(cause => {
        retryScaffold = true
        if (active) setError(messageOf(cause))
        throw cause
      })
      .finally(() => {
        loadingScaffold = undefined
      })
    return loadingScaffold
  }

  function checkWindow() {
    if (!active) throw new DOMException('Project workspace closed', 'AbortError')
  }

  async function openNativeSession(path: string, mode = modeNow()) {
    const session = await projectSession.open({ kind: 'native', path }, { mode })
    return { session, buildMode: mode }
  }

  async function nativeProject(
    path: string,
    entry: { id: string; name: string; libraryId?: string },
    opened: Pick<OpenedProject, 'session' | 'buildMode'>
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
      ...opened
    }
  }

  /** Opens the folder of a project and adds it to the catalog. */
  async function openNativeFolder(
    path: string,
    added: { name?: string; libraryId?: string } = {}
  ): Promise<OpenedProject> {
    const opening = openNativeSession(path)
    try {
      const [opened, { id, name }] = await Promise.all([
        opening,
        catalog.saveNativeProject(path, added.name)
      ])
      return await nativeProject(path, { id, name, libraryId: added.libraryId }, opened)
    } catch (error) {
      await opening.then(({ session }) => session.dispose()).catch(() => {})
      throw error
    }
  }

  async function chooseNativeFolder(signal: AbortSignal): Promise<string> {
    const desktop = await loadDesktopRuntime()
    signal.throwIfAborted()
    const path = await desktop.pickNativeProjectDirectory()
    signal.throwIfAborted()
    if (!(await desktop.createNativeFileSystem(path).exists('config.json'))) {
      signal.throwIfAborted()
      await setUpFolder({
        name: nativeFolderName(path) ?? path,
        service: desktop.createDesktopServiceClient(),
        rootPath: path,
        signal,
        confirm: options.confirmFolderSetup
      })
    }
    return path
  }

  async function chooseFolder(signal: AbortSignal, dropped?: FileSystemDirectoryHandle) {
    if (isNative) {
      const path = await chooseNativeFolder(signal)
      return () => openNativeFolder(path)
    }
    const folder = await chooseProjectFolder(dropped, options.confirmFolderSetup, signal)
    return () => openDirectFolder(folder, { mode: modeNow() })
  }

  async function openNativeEntry(
    id: string,
    signal: AbortSignal,
    mode = modeNow()
  ): Promise<OpenedProject> {
    const entry = findProject(id)
    if (!entry) throw new Error('Project not found')
    const path = entry.locationKey
    // The catalog can be stale: the folder may have been moved or deleted since the last scan.
    const exists = catalog.takeVerifiedFolder(path) || (await nativeFolderExists(path))
    signal.throwIfAborted()
    if (exists === false) {
      catalog.markProjectMissing(id)
      throw new Error(missingFolderMessage(entry))
    }
    return nativeProject(path, entry, await openNativeSession(path, mode))
  }

  async function saveOpenTime(id: string) {
    try {
      const desktop = await loadDesktopRuntime()
      // The project may have been removed from the catalog by now.
      const entry = findProject(id)
      if (!entry) return
      const { name, locationKey: path, createdAt } = entry
      await desktop.saveNativeRecentProject({ id, name, path, lastOpenedAt: Date.now(), createdAt })
    } catch (cause) {
      console.warn('[salp] Failed to update recent native project timestamp.', cause)
    }
  }

  async function setBuildProfile(profile: string, mode: SalpBuildMode, targets?: string[]) {
    try {
      await openProject.configureSession(targets ? { profile, targets } : { profile }, mode)
    } catch (cause) {
      setError(messageOf(cause))
      throw cause
    }
  }

  const workspace = {
    project,
    projectNow,
    hasProject: createMemo(() => project() !== null),
    subscribeProjectChange: openProject.subscribeProjectChange,
    clear: openProject.close,
    runtimeKind: () => runtimeKind,
    hub: () => hub,
    ...catalog.library,
    scaffoldCatalog: () => scaffoldCatalog.value,
    ensureScaffoldCatalog,
    buildMode: createMemo(() => openProject.buildSettings()?.buildMode ?? 'debug'),
    buildProfile: createMemo(() => openProject.buildSettings()?.buildProfile ?? DEFAULT_PROFILE),
    setBuildProfile,
    configureSession: openProject.configureSession,
    configurationNow: openProject.configurationNow
  }

  function activate(protection: ProjectClosing) {
    const commands = openProject.activate(protection)
    /** `dropped` is a directory handle from a drag-and-drop; desktop builds always use the native picker. */
    function openFolder(dropped?: FileSystemDirectoryHandle): Promise<void> {
      return load(async () => {
        try {
          await commands.change({ choose: signal => chooseFolder(signal, dropped) })
        } catch (cause) {
          reportUnlessCancelled(cause)
        }
      })
    }

    /** The New project window reports a failure itself and keeps its draft. */
    function create(
      scaffold: ScaffoldOptions,
      destination: 'browser' | 'native' | { libraryId: string }
    ): Promise<CreateProjectResult> {
      return load(async () => {
        let task: ProgressTask | undefined
        const { name } = scaffold
        const opening = { detail: 'Opening and indexing project' }
        async function prepare(path?: string): Promise<OpenedProject> {
          checkWindow()
          task = taskProgress.start({
            label: `Create ${name}`,
            icon: 'folder-plus',
            detail:
              typeof destination === 'object'
                ? 'Scaffolding project files in linked folder'
                : 'Scaffolding project files'
          })
          if (typeof destination === 'object' && isNative) {
            const { libraryId } = destination
            const library = libraries.now.find(entry => entry.id === libraryId)
            if (!library) throw new Error('Linked project folder not found. Link the folder again.')
            const desktop = await loadDesktopRuntime()
            const created = await desktop.scaffoldNativeLibraryProject(
              library.locationKey,
              scaffold
            )
            task.update(opening)
            return openNativeFolder(created.path, { name, libraryId })
          }
          if (path !== undefined) {
            await (await loadDesktopRuntime()).scaffoldNativeProject(path, scaffold)
            task.update(opening)
            return openNativeFolder(path, { name })
          }
          const created =
            typeof destination === 'object'
              ? await createLibraryProject(destination.libraryId, name, scaffold, {
                  mode: modeNow()
                })
              : await createOpfsProject(name, scaffold, { mode: modeNow() })
          task.update(opening)
          return created
        }
        try {
          const opened = await commands.change(
            destination === 'native'
              ? {
                  async choose(signal) {
                    const desktop = await loadDesktopRuntime()
                    signal.throwIfAborted()
                    const path = await desktop.pickNativeProjectDirectory()
                    return () => prepare(path)
                  }
                }
              : { prepare: () => prepare() }
          )
          return { kind: opened ? 'created' : 'cancelled' }
        } catch (cause) {
          if (!task && isFolderSelectionCancelled(cause)) return { kind: 'cancelled' }
          task?.fail(cause)
          return { kind: 'failed', message: messageOf(cause) }
        } finally {
          task?.finish()
        }
      })
    }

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
    function importArchive(
      name: string,
      read: () => Promise<Uint8Array | null>
    ): Promise<OpenedProject | null> {
      return load(async () => {
        let task: ProgressTask | undefined
        let imported: OpenedProject | null = null
        try {
          const opened = await commands.change({
            async choose(signal) {
              const bytes = await read()
              if (!bytes || signal.aborted) return null
              let parent: string | undefined
              if (isNative) {
                const desktop = await loadDesktopRuntime()
                signal.throwIfAborted()
                parent = await desktop.pickNativeImportDirectory()
              }
              return async () => {
                checkWindow()
                task = taskProgress.start({
                  label: `Import ${name}`,
                  icon: 'file-archive',
                  detail: 'Extracting archive into a new project'
                })
                const opening = { detail: 'Opening and indexing imported project' }
                if (parent !== undefined) {
                  const folder = await extractNativeArchive(parent, name, bytes)
                  task.update(opening)
                  imported = await openNativeFolder(folder.path, folder)
                } else {
                  imported = await importArchiveProject(name, bytes, { mode: modeNow() })
                  task.update(opening)
                }
                return imported
              }
            }
          })
          return opened ? imported : null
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

    function openFromCatalog(id: string, checked?: CheckedWebProject): Promise<void> {
      checkWindow()
      return load(async () => {
        try {
          const opened = await commands.change({
            catalogId: id,
            prepare: signal =>
              isNative
                ? openNativeEntry(id, signal)
                : openCatalogProject(id, { mode: modeNow() }, checked)
          })
          if (opened && isNative) void saveOpenTime(id)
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
        const closed = await commands.change({ close: 'missing' })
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

    return {
      ...workspace,
      unlinkLibrary: catalogAction((id: string) => catalog.unlinkLibrary(commands, id)),
      removeFromCatalog: catalogAction((id: string, deleteFiles?: boolean) =>
        catalog.removeFromCatalog(commands, id, deleteFiles)
      ),
      openProject: open,
      openFolder: catalogAction(openFolder),
      createBrowserProject: catalogAction((scaffold: ScaffoldOptions) =>
        create(scaffold, 'browser')
      ),
      createNativeProject: catalogAction((scaffold: ScaffoldOptions) => create(scaffold, 'native')),
      createInLibrary: catalogAction((libraryId: string, scaffold: ScaffoldOptions) =>
        create(scaffold, { libraryId })
      ),
      importArchive: catalogAction(importArchive)
    }
  }

  return { ...workspace, activate }
}

export type ProjectWorkspace = ReturnType<ReturnType<typeof useProjectWorkspace>['activate']>
