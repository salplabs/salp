import { taskProgress, updateWorkspaceTask, type ProgressTask } from '~/shared/taskProgress'
import { Accessor, createEffect, createSignal, onCleanup, untrack } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'
import { captureProjectOperation } from '~/utils/projectOperation'
import { pickBrowserFile } from '~/utils/pickBrowserFile'
import { createProjectSearchRead } from './createProjectSearchRead'
import { isOperationRetired } from '@salplabs/ide-core/workspace'
import type { NotificationSink } from '~/utils/notifications'

import { resolveWebProjectDirectoryHandle } from '@salplabs/ide-runtime/browser/hub'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { resolveFileIcon } from '~/utils/packAppearance'
import {
  createProjectSearch,
  downloadBytes,
  exportProject,
  importProjectMcaddon,
  parseIdeProjectConfig,
  requestDocumentSymbols,
  requestWorkspaceSymbols,
  type ExportedProject,
  type ProjectSearchMatch,
  type ProjectSearchQuery
} from '@salplabs/ide-runtime/browser'
import type { CommandBarSymbol } from '../components/commandBarItems'
import { bedrockFileType } from '~/utils/bedrockFileTypes'
import {
  BUILT_IN_PROFILES,
  developmentProfile,
  exportOf,
  findProfile,
  type ProfileSummary
} from '~/shared/buildProfiles'
import type { useIdeDocuments } from './useIdeDocuments'
import type { useLanguageService } from './useLanguageService'
import type { useProjectWorkspace } from './useProjectWorkspace'
import { PACK_IMPORT_SUPPORTED, type PackArchiveFormat } from './useIdeAppActions'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'
import type { ExportFormat } from '@salplabs/ide-runtime/protocol'
import { archiveDownloadName, type TemplateExportTarget } from '~/utils/templateExport'

/** One export from the menu or the Export window. */
type ExportChoice = {
  /** What to make; every export of `profile` when unset. */
  format?: ExportFormat
  /** Selected pack ids for `.mcaddon` and `.mcpack`. Omit to use the profile selection. */
  packs?: string[]
  /** The world of a `.mcworld` or `.mctemplate`. */
  world?: TemplateExportTarget
  /** A channel other than the profile's. */
  channel?: string
  /** Export what the live session builds, with its development profile (else `dev`). */
  development?: boolean
  /** The profile whose export settings apply; `release` when unset. */
  profile?: string
}

type Documents = ReturnType<typeof useIdeDocuments>
type LanguageService = ReturnType<typeof useLanguageService>
type Workspace = ReturnType<typeof useProjectWorkspace>

type IdeProjectCommandsOptions = {
  workspace: Workspace
  documents: Documents
  languageService: LanguageService
  editor: Accessor<Pick<EditorCommands, 'revealPath'> | null>
  toast: NotificationSink
  commandBarOpen: Accessor<boolean>
  activeFilePath: Accessor<string | null>
  markProjectIndexDirty: () => void
  openExplorerFile: (path: string) => Promise<void> | void
  /** Await pending storage effects without saving authored sources. */
  beforeExport: () => Promise<void>
  /** Changes only when saved project files change; draft edits do not advance it. */
  exportSourceRevision?: () => number
  /** An export starts, with unsaved edits when `unsaved`; see `useExportStatus`. */
  exportStarted?: (unsaved: boolean) => { delivered(): void; end(): void }
  /** Cached project-wide file listing; Rust discovery owns the ignore policy. */
  listProjectFiles: (opened: OpenedProject) => Promise<string[]>
}

export function useIdeProjectCommands(options: IdeProjectCommandsOptions) {
  const {
    workspace,
    documents,
    languageService,
    editor,
    toast,
    commandBarOpen,
    activeFilePath,
    markProjectIndexDirty,
    openExplorerFile,
    beforeExport,
    exportSourceRevision = () => 0,
    exportStarted,
    listProjectFiles
  } = options

  const [packRoots, setPackRoots] = createSignal<Record<string, string>>({
    behaviorPack: 'BP',
    resourcePack: 'RP'
  })
  const [projectNamespace, setProjectNamespace] = createSignal<string | null>(null)
  /** Spaces per level of the project's JSON (`salp.format.indent`); null for tabs. */
  const [indentSpaces, setIndentSpaces] = createSignal<number | null>(null)
  const [buildProfiles, setBuildProfiles] =
    createSignal<readonly ProfileSummary[]>(BUILT_IN_PROFILES)
  /**
   * Whether `buildProfiles` holds the open project's own `config.json`
   * profiles (`loaded`), or that file couldn't give them since it opened
   * (`invalid`), so the list is still the built-ins.
   */
  const [profilesState, setProfilesState] = createSignal<'loading' | 'loaded' | 'invalid'>(
    'loading'
  )

  function resolveProjectFileIcon(path: string, fileType = bedrockFileType(path)) {
    return resolveFileIcon(path, packRoots(), fileType)
  }

  async function refreshProjectContext(savedSource?: string) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    try {
      const source = savedSource ?? (await operation.readText('config.json'))
      const config = await operation.run(() => parseIdeProjectConfig(source))
      setProjectNamespace(() => config.namespace?.trim() || null)
      setIndentSpaces(() => config.indentSpaces ?? null)
      if (config.profiles?.length) {
        setBuildProfiles(() => config.profiles)
        setProfilesState('loaded')
      } else invalidProfiles()
      const roots: Record<string, string> = {}
      for (const [id, root] of Object.entries(config.packs ?? {})) {
        roots[id] = String(root).replace(/^\.\//, '').replace(/\/$/, '')
      }
      if (Object.keys(roots).length > 0) setPackRoots(() => roots)
    } catch {
      // Keep the last valid context while a project is being edited.
      if (operation.isCurrent()) invalidProfiles()
    }
  }

  /** Mid-edit, the last profiles stay; a project opened that way has none yet. */
  function invalidProfiles() {
    if (untrack(profilesState) === 'loading') setProfilesState('invalid')
  }

  const stopContext = workspace.subscribeProjectChange(() => {
    setPackRoots(() => ({ behaviorPack: 'BP', resourcePack: 'RP' }))
    setProjectNamespace(null)
    setIndentSpaces(null)
    setBuildProfiles(() => BUILT_IN_PROFILES)
    setProfilesState('loading')
    void refreshProjectContext()
  })
  onCleanup(stopContext)

  const [commandFiles, setCommandFiles] = createSignal<readonly string[]>([])
  const [commandFilesLoading, setCommandFilesLoading] = createSignal(false)
  const [commandFilesError, setCommandFilesError] = createSignal<string | null>(null)
  const [commandSymbols, setCommandSymbols] = createSignal<CommandBarSymbol[]>([])
  const [commandSymbolsLoading, setCommandSymbolsLoading] = createSignal(false)

  let fileRequest = 0
  /** The listing that `commandFiles` shows in order. It stays the same while no file comes or goes. */
  let listedFiles: readonly string[] | null = null
  let symbolRequest = 0
  async function collectCommandFiles() {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    const request = ++fileRequest
    const isCurrent = () => request === fileRequest && operation?.isCurrent()
    if (!operation) {
      listedFiles = null
      setCommandFiles(() => [])
      setCommandFilesLoading(() => false)
      setCommandFilesError(() => null)
      return
    }
    // Files that are on show stay there meanwhile.
    if (!listedFiles) setCommandFilesLoading(() => true)
    setCommandFilesError(() => null)
    try {
      const paths = await operation.run(() => listProjectFiles(operation.project))
      if (isCurrent() && paths !== listedFiles) {
        listedFiles = paths
        setCommandFiles(() => [...paths].sort())
      }
    } catch (cause) {
      if (isCurrent()) {
        listedFiles = null
        setCommandFiles(() => [])
        setCommandFilesError(() => (cause instanceof Error ? cause.message : String(cause)))
      }
    } finally {
      if (isCurrent()) setCommandFilesLoading(() => false)
    }
  }

  async function collectCommandSymbols() {
    const request = ++symbolRequest
    const operation = captureProjectOperation(workspace.currentProject, documents)
    const connection = languageService.connection()
    const path = activeFilePath()
    const isCurrent = () =>
      request === symbolRequest &&
      operation?.isCurrent() &&
      languageService.connection() === connection &&
      activeFilePath() === path
    setCommandSymbols(() => [])
    if (!operation || !connection || !path) {
      setCommandSymbolsLoading(false)
      return
    }
    setCommandSymbolsLoading(() => true)
    try {
      const symbols = await requestDocumentSymbols(connection, connection.toFileUri(path), path)
      if (isCurrent()) setCommandSymbols(() => symbols)
    } catch {
      if (isCurrent()) setCommandSymbols(() => [])
    } finally {
      if (isCurrent()) setCommandSymbolsLoading(() => false)
    }
  }

  const [workspaceSymbols, setWorkspaceSymbols] = createSignal<CommandBarSymbol[]>([])
  const [workspaceSymbolsLoading, setWorkspaceSymbolsLoading] = createSignal(false)
  let workspaceQuery: string | null = null
  let workspaceSymbolsAbort: AbortController | null = null
  let workspaceSymbolsTimer: ReturnType<typeof setTimeout> | null = null

  function cancelWorkspaceSymbols() {
    if (workspaceSymbolsTimer !== null) clearTimeout(workspaceSymbolsTimer)
    workspaceSymbolsTimer = null
    workspaceSymbolsAbort?.abort()
    workspaceSymbolsAbort = null
    workspaceQuery = null
    setWorkspaceSymbols([])
    setWorkspaceSymbolsLoading(false)
  }

  /** Search symbols across the project; typing coalesces into one request. */
  function searchWorkspaceSymbols(query: string) {
    cancelWorkspaceSymbols()
    workspaceQuery = query
    const operation = captureProjectOperation(workspace.currentProject, documents)
    const connection = languageService.connection()
    if (!operation || !connection) return cancelWorkspaceSymbols
    setWorkspaceSymbolsLoading(() => true)
    workspaceSymbolsTimer = setTimeout(async () => {
      workspaceSymbolsTimer = null
      const abort = (workspaceSymbolsAbort = new AbortController())
      const isCurrent = () =>
        !abort.signal.aborted &&
        operation.isCurrent() &&
        languageService.connection() === connection
      try {
        const symbols = await requestWorkspaceSymbols(
          connection,
          query,
          uri => connection.toProjectPath(uri),
          abort.signal
        )
        if (isCurrent()) setWorkspaceSymbols(() => symbols)
      } catch {
        if (isCurrent()) setWorkspaceSymbols(() => [])
      } finally {
        if (isCurrent()) setWorkspaceSymbolsLoading(() => false)
      }
    }, 120)
    return cancelWorkspaceSymbols
  }

  createEffect(
    () => (commandBarOpen() ? ([languageService.connection(), activeFilePath()] as const) : null),
    (current, previous) =>
      untrack(() => {
        if (current) {
          if (!previous) void collectCommandFiles()
          void collectCommandSymbols()
          if (previous && previous[0] !== current[0] && workspaceQuery !== null) {
            searchWorkspaceSymbols(workspaceQuery)
          }
        } else {
          symbolRequest++
          setCommandSymbols([])
          setCommandSymbolsLoading(false)
          cancelWorkspaceSymbols()
        }
      })
  )

  async function openCommandSymbol(symbol: CommandBarSymbol) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    try {
      await operation.run(() => openExplorerFile(symbol.path))
      await operation.run(whenSettled)
      await operation.run(() => editor()?.revealPath(symbol.path, symbol.line, symbol.column))
    } catch (error) {
      if (operation.isCurrent()) throw error
    }
  }

  const searchRead = createProjectSearchRead({
    capture: () => captureProjectOperation(workspace.currentProject, documents),
    async find(operation, query, current) {
      const search = await operation.run(() => projectSearchHandle(operation.project))
      if (!current()) return []
      return operation.run(() => search.find(query, { supersede: true }))
    }
  })
  const searchLoading = () => searchRead.state().loading
  const searchError = () => searchRead.state().error
  const searchMatches = () => searchRead.state().matches

  let activeSearch: {
    project: OpenedProject
    promise: ReturnType<typeof createProjectSearch>
  } | null = null
  function releaseSearch() {
    const previous = activeSearch
    activeSearch = null
    if (previous)
      void previous.promise
        .then(search => search.dispose?.())
        .catch(error => console.error('Could not close project search', error))
  }
  function clearProjectSearch() {
    // Retire publication without disposing the shared handle or interrupting
    // a replacement already admitted by the document controller.
    searchRead.clear()
  }
  const retireProjectCommands = () => {
    clearProjectSearch()
    fileRequest++
    symbolRequest++
    listedFiles = null
    setCommandFiles(() => [])
    setCommandFilesError(() => null)
    setCommandSymbols(() => [])
    setCommandFilesLoading(() => false)
    setCommandSymbolsLoading(() => false)
    cancelWorkspaceSymbols()
    releaseSearch()
  }
  const stopProject = workspace.subscribeProjectChange?.(retireProjectCommands)
  const stopActivation = documents.subscribeActivation?.(retireProjectCommands)
  if (!stopProject || !stopActivation)
    createEffect(
      () => [
        !stopProject && workspace.project(),
        !stopActivation && documents.activationRevision()
      ],
      retireProjectCommands,
      { defer: true }
    )
  onCleanup(() => {
    stopProject?.()
    stopActivation?.()
    cancelWorkspaceSymbols()
    releaseSearch()
  })

  function projectSearchHandle(opened: OpenedProject) {
    if (activeSearch?.project === opened) return activeSearch.promise
    releaseSearch()
    const promise = createProjectSearchHandle(opened)
    activeSearch = { project: opened, promise }
    void promise.catch(() => {
      if (activeSearch?.promise === promise) activeSearch = null
    })
    return promise
  }

  async function createProjectSearchHandle(opened: OpenedProject) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation || operation.project !== opened) throw new Error('Workspace operation is stale')
    const directoryHandle =
      opened.origin === 'native' ? undefined : await resolveWebProjectDirectoryHandle(opened)
    operation.assertCurrent()
    if (opened.origin !== 'native' && !directoryHandle) {
      throw new Error('Project folder permission is unavailable.')
    }
    return createProjectSearch({
      rootPath: opened.origin === 'native' ? opened.locationKey : undefined,
      directoryHandle: directoryHandle ?? undefined,
      async readSource(path) {
        return operation.readCanonicalText(path)
      },
      overlayPaths: () => (operation.isCurrent() ? documents.files().map(file => file.path) : []),
      revision: () => operation.controller.revision
    })
  }

  async function findProjectMatches(query: ProjectSearchQuery): Promise<ProjectSearchMatch[]> {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return []
    const search = await operation.run(() => projectSearchHandle(operation.project))
    return operation.run(() => search.find(query))
  }

  const onProjectSearch = searchRead.search

  async function onProjectReplace(
    payload: ProjectSearchQuery,
    replacement: string,
    paths: readonly string[]
  ) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    const opened = operation.project
    const admission = searchRead.beginReplacement(operation)
    if (!admission) return
    const isCurrent = admission.current
    let failure: string | null = null
    const task = taskProgress.start({
      label: 'Replace All',
      icon: 'edit',
      detail: `Planning replacements in ${paths.length} files`
    })
    try {
      const search = await projectSearchHandle(opened)
      if (!isCurrent()) return
      task.update({ detail: `Planning and staging replacements in ${paths.length} files` })
      const count = await operation.controller.replace(
        [...paths],
        payload,
        replacement,
        async (...args) => {
          const plan = await search.planReplace(...args)
          if (!isCurrent()) throw new Error('Workspace operation is stale')
          return plan
        },
        progress => {
          if (isCurrent()) updateWorkspaceTask(task, progress)
        }
      )
      if (!isCurrent()) return
      if (count > 0) markProjectIndexDirty()
      toast.add({
        title: `Replaced in ${count} file${count === 1 ? '' : 's'}`,
        description: 'Changes are unsaved — review them in the editor and save.',
        color: 'success',
        icon: 'i-lucide-replace-all'
      })
      task.update({ detail: 'Refreshing search results', total: undefined })
      await onProjectSearch(payload)
    } catch (error) {
      if (isCurrent()) {
        failure = error instanceof Error ? error.message : String(error)
        task.fail(error)
      }
    } finally {
      task.finish()
      admission.finish(failure)
    }
  }

  const [exportBusy, setExportBusy] = createSignal(false)
  const [exportDialogOpen, setExportDialogOpen] = createSignal(false)
  const [exportError, setExportError] = createSignal<string | null>(null)
  type Delivered = { id: symbol; archives: Array<{ filename: string; bytes: Uint8Array }> }
  let delivered: Delivered | null = null
  let exporting = false
  let exportTask: ProgressTask | null = null
  let resultNotice: string | null = null
  let exportActive = true
  const retireExportPresentation = () => {
    delivered = null
    exportTask?.finish()
    exportTask = null
    if (resultNotice) toast.remove?.(resultNotice)
    resultNotice = null
    setExportDialogOpen(false)
    setExportError(null)
  }
  const stopExportPresentation = workspace.subscribeProjectChange(retireExportPresentation)
  onCleanup(() => {
    exportActive = false
    stopExportPresentation()
    retireExportPresentation()
  })

  async function exportPackAction(format: PackArchiveFormat) {
    await exportProjectAs({ format })
  }

  async function exportTemplateAction(target: TemplateExportTarget) {
    await exportProjectAs({ format: 'mctemplate', world: target })
  }

  async function exportWorldAction(target: TemplateExportTarget) {
    await exportProjectAs({ format: 'mcworld', world: target })
  }

  /** Export what the live session builds, on its profile's channel. */
  async function developmentExportAction() {
    await exportProjectAs({ format: 'mcaddon', development: true })
  }

  /** Make every export `profile` lists, delivered together. */
  async function exportProfileAction(profile: string) {
    // Resolved as the menus show it: a profile config.json dropped is its built-in.
    const summary = findProfile(buildProfiles(), profile)
    if (!summary.exports.length) {
      toast.add({
        title: `${summary.name} has no exports`,
        description: 'Add one under Edit Profiles…, or choose Export As….',
        color: 'warning'
      })
      return
    }
    await exportProfile(summary)
  }

  /**
   * What Build delivers in a browser: `profile`'s exports, or an `.mcaddon`
   * when it lists none. Returns whether the download started.
   */
  async function exportBuildAction(profile: string): Promise<boolean> {
    if (exporting) {
      toast.add({
        title: 'Another export is still running',
        description: 'Build again when it finishes to download this build.',
        color: 'warning'
      })
      return false
    }
    return (await exportProfile(findProfile(buildProfiles(), profile))) === null
  }

  async function exportProfile(summary: ProfileSummary) {
    // The development profile the session builds with exports what it built,
    // unsaved edits included, as Development Export does.
    const live =
      summary.mode === 'debug' &&
      untrack(workspace.buildMode) === 'debug' &&
      untrack(workspace.buildProfile) === summary.name
    const development = live ? { development: true } : {}
    // One request builds once and makes every export the profile lists.
    return await exportProjectAs({ profile: summary.name, ...development })
  }

  function openExportDialog() {
    setExportError(null)
    setExportDialogOpen(true)
  }

  /** Export from the dialog; it stays open with the error when the export fails. */
  async function exportFromDialog(choice: ExportChoice) {
    setExportError(null)
    const failure = await exportProjectAs(choice)
    if (failure === null) setExportDialogOpen(false)
    else if (failure) setExportError(failure)
  }

  /**
   * Build, version and deliver an export. Returns `null` on success, the error
   * message on failure, or `undefined` when it didn't run.
   */
  async function exportProjectAs(
    choice: ExportChoice | readonly ExportChoice[]
  ): Promise<string | null | undefined> {
    const choices: readonly ExportChoice[] = Array.isArray(choice)
      ? choice
      : [choice as ExportChoice]
    const first = choices[0]
    if (!first) return undefined
    if (exporting) return undefined
    const operation = captureProjectOperation(
      workspace.currentProject,
      documents,
      () => exportActive
    )
    if (!operation) return undefined
    const opened = operation.project
    const { world: target, development = false } = first
    exporting = true
    setExportBusy(() => true)
    const label = !first.format
      ? `Export ${first.profile ?? 'release'}`
      : choices.length > 1
        ? `Export ${choices.length} archives for ${first.profile ?? 'release'}`
        : target
          ? `Export ${target.name}.${first.format}`
          : development
            ? 'Development export'
            : `Export .${first.format}`
    const task = taskProgress.start({
      label,
      icon: 'package',
      detail: 'Waiting for saved project files'
    })
    exportTask = task
    let started: { delivered(): void; end(): void } | undefined
    try {
      await operation.run(beforeExport)
      started = exportStarted?.(choices.every(choice => choice.development))
      const revision = exportSourceRevision()
      const assertRevision = () => {
        operation.assertCurrent()
        if (exportSourceRevision() !== revision) {
          throw new Error(
            'Saved project files changed during export. Export again to include the latest saved content.'
          )
        }
      }
      const directoryHandle =
        opened.origin === 'native'
          ? undefined
          : ((await operation.run(() => resolveWebProjectDirectoryHandle(opened))) ?? undefined)
      assertRevision()
      const results: Array<{ choice: ExportChoice; result: ExportedProject; named: boolean }> = []
      for (const [index, current] of choices.entries()) {
        // Without the session, the export would quietly leave out unsaved edits.
        if (current.development && !opened.session)
          throw new Error(
            'Development Export needs the project’s build session. Open the project again, then export.'
          )
        task.update({
          detail:
            choices.length > 1
              ? `Building export ${index + 1} of ${choices.length}`
              : 'Building saved files and packaging'
        })
        const made = await operation.run(() =>
          exportProject({
            rootPath: opened.origin === 'native' ? opened.locationKey : undefined,
            directoryHandle,
            // The profile the session builds with, so its built packs are reused.
            ...(current.development
              ? {
                  session: opened.session,
                  profile: developmentProfile(
                    untrack(workspace.buildMode),
                    untrack(workspace.buildProfile)
                  )
                }
              : {}),
            ...(current.profile ? { profile: current.profile } : {}),
            ...(current.format ? { format: current.format } : {}),
            ...(current.packs ? { packs: current.packs } : {}),
            ...(current.world ? { worldPath: current.world.path } : {}),
            ...(current.channel ? { channel: current.channel } : {})
          })
        )
        // The service names archives with the profile's `fileName`, so keep those.
        const used =
          current.profile ??
          (!current.development
            ? 'release'
            : untrack(workspace.buildMode) === 'debug'
              ? untrack(workspace.buildProfile)
              : 'dev')
        const named = !!exportOf(findProfile(untrack(buildProfiles), used), current.format)
          ?.fileName
        results.push(...made.map(result => ({ choice: current, result, named })))
      }
      const several = results.length > 1
      const format = first.format ?? results[0]?.result.format
      // Pending saves must settle before checking the saved revision for
      // download. A Development Export took unsaved edits from the session, so
      // a save landing meanwhile is already in it.
      if (!choices.every(choice => choice.development)) {
        await operation.run(beforeExport)
        assertRevision()
      }
      const archives = uniqueFilenames(
        results.flatMap(({ choice: current, result, named }) =>
          result.archives.map(archive => ({
            filename:
              current.world && !named
                ? archiveDownloadName(
                    current.world.name,
                    result.label,
                    result.version,
                    result.format
                  )
                : archive.name,
            bytes: archive.bytes
          }))
        )
      )
      task.update({
        detail: `Delivering ${archives.length === 1 ? archives[0]!.filename : `${archives.length} archives`}`
      })
      for (const archive of archives) downloadBytes(archive.filename, archive.bytes)
      started?.delivered()
      const id = Symbol('export artifact')
      delivered = { id, archives }
      const artifact = () => {
        // Notification actions can outlive their captured project activation.
        if (!exportActive || !operation.isCurrent()) return null
        if (delivered?.id === id) return delivered
        toast.add({
          title: 'This export is no longer retained',
          description:
            'Only the latest export is kept in this open project session. Export again to create a new update.',
          color: 'info'
        })
        return null
      }
      const actions: Array<{ label: string; onClick: (event?: MouseEvent) => unknown }> = [
        {
          label: 'Download again',
          onClick: event => {
            event?.preventDefault()
            for (const archive of artifact()?.archives ?? [])
              downloadBytes(archive.filename, archive.bytes)
          }
        }
      ]
      // Browsers may block every download after the first one a page starts
      // on its own; one click per archive always works.
      if (archives.length > 1 && opened.origin !== 'native')
        for (const [index, archive] of archives.entries())
          actions.push({
            label: `Download ${archive.filename}`,
            onClick: event => {
              event?.preventDefault()
              const current = artifact()?.archives[index]
              if (current) downloadBytes(current.filename, current.bytes)
            }
          })
      const files = () =>
        archives.map(
          archive => new File([], archive.filename, { type: 'application/octet-stream' })
        )
      if (
        typeof globalThis.navigator?.share === 'function' &&
        globalThis.navigator.canShare?.({ files: files() })
      ) {
        // Opening it in Minecraft is what's next, so this leads.
        actions.unshift({
          label: 'Share / open with…',
          onClick: async event => {
            event?.preventDefault()
            const current = artifact()
            if (!current) return
            try {
              await navigator.share({
                title: current.archives[0]!.filename,
                files: current.archives.map(
                  archive =>
                    new File([archive.bytes.slice().buffer], archive.filename, {
                      type: 'application/octet-stream'
                    })
                )
              })
            } catch (error) {
              if (
                !(error instanceof DOMException && error.name === 'AbortError') &&
                exportActive &&
                operation.isCurrent()
              )
                toast.add({ title: 'Sharing failed', description: String(error), color: 'error' })
            }
          }
        })
      }
      const note = target
        ? format === 'mcworld'
          ? 'Import as a new test world; existing player worlds are not updated.'
          : 'Install the newer template and create a new test world; existing worlds are not updated.'
        : `Open ${archives.length > 1 ? 'each file' : 'the file'} to import it into Minecraft.`
      if (resultNotice) toast.remove?.(resultNotice)
      resultNotice = toast.remove
        ? `export-result:${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}:${Math.random()}`}`
        : null
      const versions = [
        ...new Set(results.flatMap(({ result }) => result.version?.join('.') ?? []))
      ]
      const size = formatBytes(archives.reduce((total, archive) => total + archive.bytes.length, 0))
      toast.add({
        id: resultNotice ?? undefined,
        duration: 0,
        progress: false,
        title:
          archives.length === 1
            ? `Exported ${archives[0]!.filename}`
            : several
              ? `Exported ${archives.length} archives`
              : `Exported ${archives.length} .${format} files`,
        description: `${versions.length ? `Version${versions.length > 1 ? 's' : ''} ${versions.join(' and ')}, ` : ''}${size}. ${note}`,
        color: 'success',
        actions
      })
      const reused = results.find(({ result }) => result.versionReused)?.result.version
      if (reused)
        toast.add({
          title: `Raise the version before you publish`,
          description: `The packs differ from the last ${reused.join('.')} export, and Minecraft doesn’t update an installed pack to the version it already has. Raise it in the manifests or with “salp version patch”.`,
          color: 'warning'
        })
      const warnings = results.flatMap(({ result }) => result.report.warnings)
      if (warnings.length)
        toast.add({
          title: 'Large files in this export',
          description: [...new Set(warnings)].join(' '),
          color: 'warning'
        })
      return null
    } catch (error) {
      if (!operation.isCurrent()) return undefined
      task.fail(error)
      const message = error instanceof Error ? error.message : String(error)
      toast.add({ title: 'Export failed', description: message, color: 'error' })
      return message
    } finally {
      started?.end()
      task.finish()
      if (exportTask === task) exportTask = null
      exporting = false
      setExportBusy(() => false)
    }
  }

  async function importPackAction(format: PackArchiveFormat) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    const opened = operation.project
    if (!PACK_IMPORT_SUPPORTED.has(format)) {
      toast.add({
        title: `Import ${format} is not available yet`,
        description: 'Salp currently imports .mcpack and .mcaddon archives.',
        color: 'warning'
      })
      return
    }
    const file = await pickBrowserFile(`.${format},.zip`)
    if (!file || !operation.isCurrent()) return
    const task = taskProgress.start({
      label: `Import ${file.name}`,
      icon: 'file-archive',
      detail: 'Reading archive'
    })
    try {
      const bytes = new Uint8Array(await operation.run(() => file.arrayBuffer()))
      const directoryHandle =
        opened.origin === 'native'
          ? undefined
          : ((await operation.run(() => resolveWebProjectDirectoryHandle(opened))) ?? undefined)
      task.update({ detail: 'Extracting archive and writing project files' })
      await operation.controller.write('', () =>
        operation.runWrite(() =>
          importProjectMcaddon({
            rootPath: opened.origin === 'native' ? opened.locationKey : undefined,
            directoryHandle,
            bytes
          })
        )
      )
      if (operation.isCurrent()) toast.add({ title: `Imported .${format}`, color: 'success' })
    } catch (error) {
      if (!operation.isCurrent()) {
        if (!isOperationRetired(error)) console.error('[salp] Retired project import failed', error)
        return
      }
      task.fail(error)
      toast.add({
        title: 'Import failed',
        description: error instanceof Error ? error.message : String(error),
        color: 'error'
      })
    } finally {
      task.finish()
    }
  }

  return {
    packRoots,
    projectNamespace,
    indentSpaces,
    /** The project's build profiles, resolved by Rust from `config.json`. */
    buildProfiles: buildProfiles,
    profilesState,
    resolveProjectFileIcon,
    refreshProjectContext,
    commandFiles,
    commandFilesLoading,
    commandFilesError,
    collectCommandFiles,
    commandSymbols,
    commandSymbolsLoading,
    workspaceSymbols,
    workspaceSymbolsLoading,
    searchWorkspaceSymbols,
    openCommandSymbol,
    searchLoading,
    searchError,
    searchMatches,
    findProjectMatches,
    clearProjectSearch,
    onProjectSearch,
    onProjectReplace,
    exportBusy,
    exportPackAction,
    exportTemplateAction,
    exportWorldAction,
    developmentExportAction,
    exportProfileAction,
    exportBuildAction,
    openExportDialog,
    exportFromDialog,
    exportDialogOpen,
    setExportDialogOpen,
    exportError,
    importPackAction
  }
}

/** `archives` with a number before the extension of any filename already taken. */
function uniqueFilenames<T extends { filename: string }>(archives: readonly T[]): T[] {
  const taken = new Set<string>()
  return archives.map(archive => {
    let filename = archive.filename
    const dot = filename.lastIndexOf('.')
    const [stem, extension] =
      dot > 0 ? [filename.slice(0, dot), filename.slice(dot)] : [filename, '']
    for (let index = 2; taken.has(filename); index++) filename = `${stem}-${index}${extension}`
    taken.add(filename)
    return filename === archive.filename ? archive : { ...archive, filename }
  })
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}
