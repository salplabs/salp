import { createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'
import type { MissingExtension, RegistryExtension } from '@salplabs/protocol'
import {
  extensionRequest,
  listExtensions,
  type InstalledExtension,
  type InstalledExtensions as ExtensionList,
  type OpenedProject
} from '@salplabs/ide-runtime/browser/shell'
import { Jsonc, hasJsoncValue, jsoncNodeValue, setJsoncPath } from '@salplabs/json-source'
import type { ProjectFiles } from '~/files/useProjectFiles'
import type { useLanguageService } from '~/language/useLanguageService'
import type { ProjectLifetime, ProjectSelection } from '~/project/projectOperation'
import { Cell } from '~/shared/cell'
import { createExtensionThemes } from './extensionThemes'
import { setEditorLanguages, type ContributedLanguage } from './languages'

const NOTHING: ExtensionList = {
  extensions: [],
  missing: [],
  global: {},
  scriptsNeedTrust: false,
  scriptsTrusted: null,
  noticeAccepted: false
}
const PROJECT_FOLDER = 'salp/extensions'
/** Edits closer together than this share one refresh. */
const EDITS_TOGETHER_MS = 300

export type Catalog = { extensions: readonly RegistryExtension[]; stale: boolean }
/** What the user is asked about the code that a project brings. */
export type TrustQuestion = {
  extensions: readonly InstalledExtension[]
  /** The project's own generator scripts and plugins, which run in browsers without a sandbox. */
  scripts: boolean
}
export type InstalledExtensions = ReturnType<typeof createInstalledExtensions>

const affectsExtensions = (path: string) =>
  path === 'config.json' || path === PROJECT_FOLDER || path.startsWith(`${PROJECT_FOLDER}/`)
const isGenerator = (path: string) => /\.gen\.m?[jt]s$/i.test(path)
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** The extensions of the open project and of this computer, and what changes them. */
export function createInstalledExtensions(options: {
  workspace: ProjectSelection
  lifetime: ProjectLifetime
  languageService: Pick<
    ReturnType<typeof useLanguageService>,
    'status' | 'captureWorkspaceFileChanges' | 'onOutsideChanges'
  >
  projectFiles: Pick<ProjectFiles, 'assetChanges' | 'list'>
  /** The last project is still opening. */
  restoring: () => boolean
  editProjectConfig(edit: (source: string) => string): Promise<void>
  deleteFolder(path: string): Promise<void>
  /** The last build used other extensions. */
  buildsOutdated(): void
}) {
  const { workspace, languageService, lifetime } = options
  const { projectNow } = workspace
  const list = new Cell(NOTHING)
  /** The project `list` is for, or undefined before the first answer. */
  const listed = new Cell<OpenedProject | null | undefined>(undefined)
  const hasScripts = new Cell(false)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const notice = new Cell<{ answer(accepted: boolean): void } | null>(null)
  let disposed = false
  let revision = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  async function refresh() {
    clearTimeout(timer)
    const project = projectNow()
    const request = ++revision
    const isCurrent = () => !disposed && request === revision && projectNow() === project
    setLoading(true)
    try {
      const next = await listExtensions(project)
      if (!isCurrent()) return
      // Only browsers ask, and only if there is something to run.
      const scripts =
        !!project && next.scriptsNeedTrust && (await bringsScripts(project).catch(() => false))
      if (!isCurrent()) return
      setError(null)
      hasScripts.set(scripts)
      list.set(next)
      listed.set(project)
    } catch (cause) {
      if (isCurrent()) setError(messageOf(cause))
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }

  async function bringsScripts(project: OpenedProject) {
    const files = await options.projectFiles.list(project)
    if (files.some(isGenerator)) return true
    // Dash plugins.
    const config = new Jsonc(await project.fs.readText('config.json'))
    return hasJsoncValue(config, '/compiler/plugins/0')
  }

  function refreshSoon(path: string) {
    const firstScript = list.now.scriptsNeedTrust && !hasScripts.now && isGenerator(path)
    if (!affectsExtensions(path) && !firstScript) return
    clearTimeout(timer)
    timer = setTimeout(() => void refresh(), EDITS_TOGETHER_MS)
  }

  /** Browsers ask the engine of the language server, so they wait until it runs. */
  const ready = createMemo(() => {
    const project = workspace.project()
    if (!project) return options.restoring() ? null : { project }
    const status = languageService.status()
    return project.origin === 'native' || status === 'ready' || status === 'error'
      ? { project }
      : null
  })
  const readyProject = createMemo(() => ready()?.project)
  createEffect(readyProject, project => {
    if (project !== undefined) void refresh()
  })
  onCleanup(
    workspace.subscribeProjectChange((previous, next) => {
      if (previous === next) return
      revision++
      clearTimeout(timer)
      // Those for all projects stay, so that their views and colors don't go and come back.
      const extensions = list.now.extensions.filter(extension => extension.source === 'global')
      list.set({ ...list.now, extensions, missing: [], scriptsTrusted: null })
      hasScripts.set(false)
      listed.set(undefined)
    })
  )
  onCleanup(options.projectFiles.assetChanges.subscribe(change => refreshSoon(change.path)))
  onCleanup(
    languageService.onOutsideChanges(changes => {
      for (const path of changes.everything ? ['config.json'] : changes.paths) refreshSoon(path)
    })
  )
  onCleanup(() => {
    disposed = true
    clearTimeout(timer)
    notice.now?.answer(false)
    setEditorLanguages([])
  })
  createEffect(
    () => list.value.extensions,
    extensions =>
      setEditorLanguages(
        // The engine has read them as what they are.
        (extensions.flatMap(extension => extension.languages) as ContributedLanguage[]).filter(
          language => language.lexer
        )
      )
  )

  /** What builds use follows from the extensions, so the next one starts over. */
  async function changed() {
    options.buildsOutdated()
    await refresh()
  }

  /** The store changed, which the language server doesn't follow. */
  async function storeChanged(id: string) {
    if (projectNow())
      await languageService
        .captureWorkspaceFileChanges()(`salp/.local/extensions/${id}/manifest.json`, null)
        .catch(() => undefined)
    await changed()
  }

  async function showNotice() {
    const accepted = await new Promise<boolean>(answer => notice.set({ answer }))
    notice.set(null)
    if (!accepted) return false
    await extensionRequest({ type: 'acceptNotice' }, projectNow())
    list.set({ ...list.now, noticeAccepted: true })
    return true
  }

  /** Asks once on each computer before the first install. */
  let asking: Promise<boolean> | undefined
  async function mayInstall() {
    if (list.now.noticeAccepted) return true
    asking ??= showNotice().finally(() => (asking = undefined))
    return asking
  }

  function captureProject() {
    const operation = lifetime.capture()
    if (!operation) throw new Error('No project is open.')
    return operation
  }

  /** Lists a version in `config.json`, or none. Resolves to whether that changed the file. */
  async function setVersion(id: string, version: string | undefined) {
    let edited = false
    await options.editProjectConfig(source => {
      const config = new Jsonc(source)
      const listed = jsoncNodeValue(config, '/salp/extensions') as
        | Record<string, unknown>
        | undefined
      if (listed?.[id] === version) return source
      edited = true
      const last = version === undefined && Object.keys(listed!).length === 1
      const path = last ? ['salp', 'extensions'] : ['salp', 'extensions', id]
      return setJsoncPath(config, path, version).source
    })
    return edited
  }

  /** Installs `id` for the open project and lists it in `config.json`. */
  async function addToProject(id: string, version?: string) {
    const operation = captureProject()
    if (!(await mayInstall())) return false
    const installed = await operation.run(() =>
      extensionRequest({ type: 'install', id, version, forAllProjects: false }, operation.project)
    )
    // The language server hears of changes to `config.json`.
    await ((await setVersion(id, installed.version)) ? changed() : storeChanged(id))
    return true
  }

  async function installForAll(id: string, version?: string) {
    if (!(await mayInstall())) return false
    await extensionRequest({ type: 'install', id, version, forAllProjects: true })
    await storeChanged(id)
    return true
  }

  /** Installs several for the open project, and stops when another one is opened. */
  async function installAll(wanted: readonly MissingExtension[]) {
    const operation = captureProject()
    for (const { id, version, source } of wanted) {
      const install = source === 'global' ? installForAll : addToProject
      if (!(await operation.run(() => install(id, version)))) return
    }
  }

  return {
    ...createExtensionThemes({
      workspace,
      extensions: () => list.value.extensions,
      loaded: () => listed.value !== undefined && listed.value === workspace.project()
    }),
    project: workspace.project,
    list: () => list.value,
    listNow: () => list.now,
    /** The project that `list` is for, once it is there. */
    listedProject: () => (listed.value === workspace.project() ? listed.value : undefined),
    /** Code of the project waits for the user's answer, or was turned down. */
    scriptsBlocked: () => hasScripts.value && list.value.scriptsTrusted !== true,
    loading,
    error,
    refresh,
    addToProject,
    installForAll,
    installAll,
    async removeFromProject(id: string) {
      await setVersion(id, undefined)
      await changed()
    },
    /** Deletes a local copy, which belongs to the project. */
    async deleteFromProject(id: string) {
      await options.deleteFolder(`${PROJECT_FOLDER}/${id}`)
      await changed()
    },
    /** Deletes all versions from this computer. */
    async uninstall(id: string) {
      await extensionRequest({ type: 'remove', id })
      await storeChanged(id)
    },
    async trust({ extensions, scripts }: TrustQuestion, allowed: boolean) {
      const { project, run } = captureProject()
      const answers = (source: InstalledExtension['source']) =>
        Object.fromEntries(
          extensions.filter(item => item.source === source).map(item => [item.id, allowed])
        )
      await run(() =>
        extensionRequest(
          {
            type: 'trust',
            local: answers('project'),
            listed: answers('listed'),
            scripts: scripts ? allowed : null
          },
          project
        )
      )
      if (extensions.length) await storeChanged(extensions[0]!.id)
      else await changed()
    },
    /** What the user wasn't asked yet. */
    unanswered(): TrustQuestion {
      const { extensions, scriptsTrusted } = list.value
      return {
        extensions: extensions.filter(item => item.needsTrust && item.trusted === null),
        scripts: hasScripts.value && scriptsTrusted === null
      }
    },
    notice: () => notice.value,
    async catalog(refresh: boolean): Promise<Catalog> {
      return extensionRequest({ type: 'catalog', refresh }, projectNow())
    },
    details: (id: string) => extensionRequest({ type: 'details', id }, projectNow()),
    async icon(url: string) {
      const { svg } = await extensionRequest({ type: 'icon', url }, projectNow())
      return `data:image/svg+xml,${encodeURIComponent(svg)}`
    },
    async uiSource(id: string) {
      return (await extensionRequest({ type: 'ui', id }, projectNow())).source
    }
  }
}
