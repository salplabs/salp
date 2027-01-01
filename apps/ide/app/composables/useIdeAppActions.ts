import {
  findProfile,
  offeredProfiles,
  profileDescription,
  profileExports,
  profileIcon
} from '~/shared/buildProfiles'
import type { NotificationSink } from '~/utils/notifications'
import { DOCUMENTATION_LINKS } from '~/utils/documentationLinks'
import type { SidebarClipboardTarget } from '~/shared/sidebarHost'
import { sidebarActions } from '~/utils/ideNavigation'
import type { SidebarPaneId } from '~/utils/sidebarPanes'
import {
  createSignal,
  onCleanup,
  onSettled,
  runWithOwner,
  type Accessor,
  type Signal
} from '@solidjs/signals'
import {
  launchMinecraft,
  openMinecraftWorld,
  openDocumentationUrl,
  type WorldEntry
} from '@salplabs/ide-runtime/browser/shell'
import type { EditorActionGroup } from '~/workbench/editor/editorActions'
import type { EditorTabCommand } from '~/workbench/editor/tabCommands'
import type { HistoryController } from '~/workbench/editor/history'
import type { FooterHint } from '~/workbench/panels/footerHints'
import { controlsDialog } from '~/workbench/panels/controlsDialog'
import { projectAttentionLabel, selectRecentProjects } from '~/utils/libraryCatalog'
import { playableWorlds } from '~/utils/playableWorlds'
import { reportSave } from '~/utils/reportSave'
import { HISTORY_KEYBINDS } from '~/utils/historyKeybinds'
import { useIdeActions } from './useIdeActions'
import {
  eventMatchesKeybind,
  type PressedKeys,
  type ActionKeybind,
  type IdeAction,
  type ActionContext,
  type IdeActionEntry
} from '~/utils/actions'
import {
  isContentEditableTarget,
  nativeCopyTarget,
  nativeEditTarget,
  nativePasteTarget,
  runNativeEditCommand,
  selectAllUiInput,
  type NativeEditTarget
} from '~/utils/keyboard'
import type { useProjectWorkspace } from './useProjectWorkspace'
import { featureKinds } from '~/shared/featurePlanning'
import { GUIDED_TOURS, type GuidedTourId } from '~/shared/guidedTours'
import type { MinecraftEdition, MinecraftInstall, ProfileSummary } from '@salplabs/protocol'
import {
  installPlace,
  minecraftInstall,
  type MinecraftSyncChoice,
  type MinecraftSyncTarget
} from './useMinecraftSync'
import {
  worldArchiveMenuAction,
  type TemplateExportTarget,
  type WorldDiscoveryStatus
} from '~/utils/templateExport'

export const PACK_ARCHIVE_FORMATS = ['mcpack', 'mcaddon', 'mcworld', 'mctemplate'] as const
export type PackArchiveFormat = (typeof PACK_ARCHIVE_FORMATS)[number]
export const PACK_IMPORT_SUPPORTED = new Set<PackArchiveFormat>(['mcpack', 'mcaddon'])

export type IdeEditorActionsHandle = {
  openTabMenu?: () => boolean
  canOpenTabMenu?: () => boolean
  /** Close or cycle tabs in the focused editor group. */
  runTabCommand?: (command: EditorTabCommand) => boolean
  canRunTabCommand?: (command: EditorTabCommand) => boolean
  saveActive: () => void | Promise<void>
  saveActiveWithoutFormatting?: () => void | Promise<void>
  saveAll: () => void | Promise<void>
  captureRevert?: () => (() => Promise<void>) | null
  canRevertActive?: () => boolean
  formatForSave?: (path: string) => Promise<boolean>
  closeFile: (id: string) => void
  flushTab?: (tabId: string) => void | Promise<void>
  hasPendingEdits?: () => boolean
  revealPath?: (path: string, line?: number, column?: number) => Promise<void> | void
  focusEditor?: () => void
  format?: (scope?: 'auto' | 'document') => Promise<boolean>
  canFormat?: () => boolean
  copySelection?: () => void | Promise<boolean>
  cutSelection?: () => void | Promise<boolean>
  pasteClipboard?: () => void | Promise<boolean>
  canCopySelection?: () => boolean
  canCutSelection?: () => boolean
  canPasteClipboard?: () => boolean
  selectAll?: () => void
  getActionGroups?: () => EditorActionGroup[]
  runEditorAction?: (id: string) => boolean
  canUndo?: () => boolean
  canRedo?: () => boolean
  getHistoryController?: () => HistoryController | undefined
  getFooterHints?: () => FooterHint[]
}

export type IdeAppActionsOptions = {
  workspace: ReturnType<typeof useProjectWorkspace>
  hasEditor?: Accessor<boolean>
  openFiles?: () => void | Promise<void>
  importFiles?: () => void | Promise<void>
  editor: Accessor<IdeEditorActionsHandle | null>
  focusedGroupId?: Accessor<string | null>
  /** The focused sidebar view that owns Cut, Copy and Paste, if any. */
  clipboardTarget?: Accessor<SidebarClipboardTarget | null>
  workspaceHistory?: (direction: 'undo' | 'redo') => HistoryController | undefined
  dirtyCount: Accessor<number>
  /** Changes when an editor may answer differently whether an action is available. */
  editorRevision: Accessor<number>
  discoveredWorlds: Accessor<WorldEntry[]>
  toast: NotificationSink
  withDirtyGuard: (
    action: () => void | Promise<void>,
    title?: string,
    description?: string,
    allowSave?: boolean
  ) => Promise<boolean>
  openProjectCreation: () => void
  toggleSidebarPane: (id: SidebarPaneId) => void
  sidebarContent: Accessor<SidebarPaneId | null>
  isSidebarPaneActive?: (id: SidebarPaneId) => boolean
  toggleSidebar?: () => void
  toggleSecondarySidebar?: () => void
  openRecentProject: (id: string) => void
  toggleConsole: () => void
  showLibrary: () => void
  openCommandBar: (mode: 'quickOpen' | 'commands') => void
  openConsole: () => void
  /** Optional so hosts without a language service can omit these actions. */
  restartLanguageServer?: () => void | Promise<void>
  showLanguageServerLog?: () => void
  showProblems?: () => void
  /** Commands for the agent's threads. */
  agentActions?: () => IdeAction[]
  /** Script debugger commands (desktop only). */
  debuggerActions?: () => IdeAction[]
  /** Bedrock Dedicated Server test runtime (desktop projects on disk only). */
  dedicatedServer?: {
    available: () => boolean
    running: () => boolean
    launch: () => void | Promise<void>
    stop: () => void
    restart: () => void
    showOptions: () => void
  }
  /** Where development builds go in Minecraft; omitted by hosts that cannot write there. */
  minecraftSync?: {
    available: () => boolean
    installs: () => readonly MinecraftInstall[] | null
    edition: () => MinecraftEdition
    choice: () => MinecraftSyncChoice
    target: () => MinecraftSyncTarget
    choose: (choice: MinecraftSyncChoice) => void | Promise<void>
    chooseFolder: () => void | Promise<void>
    enable: () => void | Promise<void>
  }
  build: { runBuild: () => void | Promise<void>; rebuild: () => void | Promise<void> }
  /** The profile Build uses: the menus list the project's profiles to pick from. */
  profile?: {
    current: Accessor<string>
    choose: (name: string) => void | Promise<void>
    /** Open Settings at the project's profiles. */
    edit: () => void
  }
  /** Project lint commands; omitted by hosts without a lint service. */
  lint?: {
    run: () => void | Promise<void>
    fixAll: () => void | Promise<void>
    /** What CI runs, on this computer; only for hosts that can write the exports. */
    runCi?: () => void | Promise<void>
  }
  /** Start the explorer's inline new-file row. */
  newFile?: () => void
  /** Show the Search view (seeded with the current selection). */
  findInFiles: () => void
  exportPackAction: (format: PackArchiveFormat) => Promise<void>
  /** Export what the live session builds, on its profile's channel. */
  developmentExportAction?: () => Promise<void>
  /** Open the Export window: formats, packs, worlds and channel. */
  openExportDialog?: () => void
  /** Offer the development build to devices on this network; desktop only. */
  sendToDeviceAction?: () => void
  /** Whether the open project can be sent: a folder opened in the desktop app. */
  sendToDeviceAvailable?: Accessor<boolean>
  /** Reload Minecraft on this computer after builds. */
  connectMinecraftAction?: () => void
  connectMinecraftAvailable?: Accessor<boolean>
  /** Reload Minecraft on this computer now. */
  reloadMinecraftAction?: () => void
  /** Take Minecraft on this computer out of its world. */
  leaveMinecraftWorldAction?: () => void
  leaveMinecraftWorldAvailable?: Accessor<boolean>
  /** Make every export a profile lists; offered for profiles listing several. */
  exportProfileAction?: (profile: string) => Promise<void>
  buildProfiles?: Accessor<readonly ProfileSummary[]>
  /** Whether Build downloads an export instead of building into a target. */
  buildDownloads?: Accessor<boolean>
  templateWorlds: Accessor<TemplateExportTarget[]>
  /** Discovery state shown on the world formats while `templateWorlds` is empty. */
  worldDiscovery?: Accessor<WorldDiscoveryStatus>
  exportTemplateAction: (target: TemplateExportTarget) => Promise<void>
  exportWorldAction: (target: TemplateExportTarget) => Promise<void>
  importPackAction: (format: PackArchiveFormat) => Promise<void>
  refreshProjectContext: (source?: string) => Promise<void>
  /** Show the Create Feature tab on a feature kind; null keeps the last one. */
  openFeatureStudio: (kind: string | null) => void
  navigation?: { canGo(direction: -1 | 1): boolean; go(direction: -1 | 1): Promise<boolean> }
  openAbout?: () => void
  /** Shows a guided tour from its first step; omitted by hosts without the tour overlay. */
  startGuidedTour?: (id: GuidedTourId) => void
  settingsOpen: Signal<boolean>
}

/**
 * A browser tab keeps Mod+W and Mod+PageUp/PageDown for its own tab strip and never
 * delivers them to the page. The desktop shell and installed app windows have no tab
 * strip and pass them through, so only a plain browser tab needs the Alt variants.
 */
export function browserTabReservesTabKeys(runtimeKind: string | undefined): boolean {
  if (runtimeKind === 'tauri') return false
  if (typeof matchMedia !== 'function') return true
  return !['standalone', 'minimal-ui', 'window-controls-overlay'].some(
    mode => matchMedia(`(display-mode: ${mode})`).matches
  )
}

const SYNC_KEYWORDS = ['com.mojang', 'deploy', 'development packs', 'Minecraft', 'Preview']

/**
 * Where this computer sends development builds. These are commands; the Run
 * menu offers Build into Minecraft only while a profile that builds there
 * misses it (`inMenu`).
 */
function minecraftSyncActions(
  sync: NonNullable<IdeAppActionsOptions['minecraftSync']>,
  inMenu: () => boolean
): IdeAction[] {
  const found = () => minecraftInstall(sync.edition(), sync.installs())
  /** Said on the choices SALP_COM_MOJANG_PATH overrides. */
  const overridden = () =>
    found()?.launcher === 'environment' ? 'Applies when SALP_COM_MOJANG_PATH is unset' : undefined
  const choice = (value: MinecraftSyncChoice, title: string, description?: string): IdeAction => ({
    id: `work.minecraftSync.${value}`,
    title,
    description,
    category: 'Run',
    keywords: SYNC_KEYWORDS,
    control: 'toggle',
    pressed: () => sync.choice() === value,
    run: () => void sync.choose(value)
  })
  return [
    {
      id: 'work.minecraftSync',
      title: 'Build into Minecraft',
      category: 'Run',
      // The profile decides whether builds reach Minecraft; menus offer only
      // Minecraft Folder… for profiles that do.
      surfaces: { menu: false },
      menuGroup: 'Run',
      icon: 'i-lucide-folder-sync',
      keywords: SYNC_KEYWORDS,
      submenu: () => [
        {
          id: 'work.minecraftSync.targets',
          entries: [
            choice(
              'auto',
              sync.edition() === 'preview' ? 'Minecraft Preview' : 'Minecraft',
              installPlace(found())
            ),
            ...(sync.choice() === 'folder'
              ? [
                  choice(
                    'folder',
                    'Custom Folder',
                    overridden() ??
                      (sync.target().kind === 'ready'
                        ? (sync.target() as { comMojang: string }).comMojang
                        : undefined)
                  )
                ]
              : []),
            choice('off', 'Off', overridden() ?? 'Builds go to the project’s target/packs folder'),
            { type: 'divider' as const },
            {
              id: 'work.chooseMinecraftFolder',
              title: 'Choose Minecraft Folder…',
              category: 'Run',
              icon: 'i-lucide-folder-search',
              keywords: [...SYNC_KEYWORDS, 'custom', 'launcher'],
              run: () => void sync.chooseFolder()
            }
          ],
          actions: []
        }
      ]
    },
    {
      id: 'work.minecraftSync.enable',
      title: 'Build into Minecraft',
      category: 'Run',
      icon: 'i-lucide-folder-sync',
      keywords: SYNC_KEYWORDS,
      menuGroup: 'Run',
      menuSection: 'Minecraft',
      // Menus show unavailable actions disabled; this one only belongs there while builds miss Minecraft.
      surfaces: { menu: inMenu() && sync.target().kind !== 'ready' },
      when: () => sync.target().kind !== 'ready',
      run: () => void sync.enable()
    }
  ]
}

export function useIdeAppActions(options: IdeAppActionsOptions) {
  const {
    workspace,
    editor: editorRef,
    dirtyCount,
    editorRevision,
    discoveredWorlds,
    toast,
    withDirtyGuard,
    openProjectCreation,
    toggleSidebarPane,
    sidebarContent,
    openRecentProject,
    toggleConsole,
    showLibrary,
    openCommandBar,
    openConsole,
    restartLanguageServer,
    showLanguageServerLog,
    showProblems,
    build,
    lint,
    findInFiles,
    newFile,
    exportPackAction,
    developmentExportAction,
    openExportDialog,
    sendToDeviceAction,
    sendToDeviceAvailable = () => true,
    connectMinecraftAction,
    connectMinecraftAvailable = () => true,
    reloadMinecraftAction,
    leaveMinecraftWorldAction,
    leaveMinecraftWorldAvailable = () => true,
    profile,
    exportProfileAction,
    buildProfiles = () => [],
    buildDownloads = () => false,
    templateWorlds,
    worldDiscovery = () => 'ready',
    exportTemplateAction,
    exportWorldAction,
    importPackAction,
    refreshProjectContext,
    settingsOpen
  } = options
  const saving = async (save: () => void | Promise<void>) => {
    await reportSave(toast, save)
  }

  /** The profile Build uses, and whether it builds to `target`. */
  const currentProfile = () => findProfile(buildProfiles(), profile?.current() ?? 'dev')
  const targets = (...names: string[]) =>
    currentProfile().targets.some(target => names.includes(target))
  /** The Minecraft editions the project is played in, Minecraft itself first. */
  const playedEditions = (): MinecraftEdition[] => {
    const editions: MinecraftEdition[] = targets('minecraft') ? ['stable'] : []
    if (targets('minecraftPreview')) editions.push('preview')
    return editions.length ? editions : ['stable']
  }
  /** Server controls belong in the menus while builds go there or it runs. */
  const serverInMenu = () => targets('server') || !!options.dedicatedServer?.running()

  function openFeatureStudio(kind: string | null) {
    void (async () => {
      await refreshProjectContext()
      options.openFeatureStudio(kind)
    })()
  }

  /** One command per feature kind, e.g. "Create Entity…", from the file definitions. */
  function featureKindActions() {
    return featureKinds().map(kind => ({
      id: `file.createFeature.${kind.id}`,
      title: `Create ${kind.label}…`,
      category: 'File',
      icon: kind.icon,
      keywords: ['new', 'copy', 'duplicate', 'vanilla', kind.id, kind.label.toLowerCase()],
      when: (ctx: ActionContext) => ctx.hasProject,
      run: () => openFeatureStudio(kind.id)
    }))
  }

  const inputTarget = createSignal<NativeEditTarget | null>(nativeEditTarget(), {
    equals: (previous, next) =>
      previous?.element === next?.element &&
      previous?.canCopy === next?.canCopy &&
      previous?.canCut === next?.canCut &&
      previous?.canPaste === next?.canPaste
  })
  const nativeCopyAvailable = createSignal(nativeCopyTarget() !== null)
  const nativePasteAvailable = createSignal(nativePasteTarget())
  function refreshInputTarget() {
    inputTarget[1](nativeEditTarget())
    nativeCopyAvailable[1](nativeCopyTarget() !== null)
    nativePasteAvailable[1](nativePasteTarget())
  }
  // One click moves the focus and the selection, and each of them is an event.
  let refresh: ReturnType<typeof setTimeout> | undefined
  function queueInputTarget() {
    refresh ??= setTimeout(() => {
      refresh = undefined
      refreshInputTarget()
    })
  }
  const inputEvents = ['focusin', 'focusout', 'selectionchange', 'input', 'keyup'] as const
  onSettled(() => {
    if (typeof document === 'undefined') return
    refreshInputTarget()
    for (const name of inputEvents) document.addEventListener(name, queueInputTarget)
  })
  onCleanup(() => {
    clearTimeout(refresh)
    if (typeof document !== 'undefined') {
      for (const name of inputEvents) document.removeEventListener(name, queueInputTarget)
    }
  })

  function currentInputTarget() {
    void inputTarget[0]()
    return nativeEditTarget()
  }

  const clipboardTarget = () => options.clipboardTarget?.() ?? null

  // Read on demand, so whoever asks follows only what it uses: not every action the focus,
  // the selection and the number of unsaved files.
  const context: ActionContext = {
    get hasProject() {
      return !!workspace.project()
    },
    get nativeInputFocused() {
      return inputTarget[0]() !== null
    },
    get nativeCopyAvailable() {
      return nativeCopyAvailable[0]() && !clipboardTarget()
    },
    get nativePasteAvailable() {
      return nativePasteAvailable[0]() && !clipboardTarget()
    },
    get dirtyCount() {
      return dirtyCount()
    },
    get actionRevision() {
      return editorRevision()
    },
    get editorGroupId() {
      return options.focusedGroupId?.() ?? undefined
    }
  }
  /** The same as the browser has it now, for an action that is about to run. */
  const currentContext: ActionContext = Object.create(context, {
    hasProject: { get: () => !!workspace.currentProject() },
    nativeInputFocused: { get: () => nativeEditTarget() !== null },
    nativeCopyAvailable: { get: () => nativeCopyTarget() !== null && !clipboardTarget() },
    nativePasteAvailable: { get: () => nativePasteTarget() && !clipboardTarget() }
  })
  const actionContext = () => context
  const editorAvailable = (ctx: ActionContext) => ctx.hasProject || Boolean(options.hasEditor?.())
  const whileProjectOpen = (entries: IdeActionEntry[]): IdeActionEntry[] =>
    entries.map(entry => {
      if ('type' in entry) return entry
      const when = entry.when
      return { ...entry, when: ctx => ctx.hasProject && (when?.(ctx) ?? true) }
    })

  const browserReservesTabKeys = browserTabReservesTabKeys(options.workspace.runtimeKind?.())
  const tabKeybind = (key: string): ActionKeybind => ({
    key,
    primary: true,
    alt: browserReservesTabKeys
  })

  const tabCommandAction = (
    id: string,
    command: EditorTabCommand,
    action: Pick<
      IdeAction,
      'title' | 'icon' | 'defaultKeybind' | 'category' | 'menuGroup' | 'menuSection' | 'keywords'
    >
  ): IdeAction => ({
    ...action,
    id,
    when: editorAvailable,
    disabled: () => !editorRef()?.canRunTabCommand?.(command),
    run: () => {
      editorRef()?.runTabCommand?.(command)
    }
  })

  const historyFor = (direction: 'undo' | 'redo') =>
    options.workspaceHistory?.(direction) ?? editorRef()?.getHistoryController?.()

  async function moveHistory(direction: 'undo' | 'redo') {
    if (runNativeEditCommand(direction)) return
    try {
      await historyFor(direction)?.[direction]()
    } catch (error) {
      toast.add({
        title: `Could not ${direction}`,
        description: error instanceof Error ? error.message : String(error),
        color: 'error'
      })
    }
  }

  function selectAllActiveTarget() {
    if (typeof document === 'undefined') return
    if (runNativeEditCommand('selectAll')) return
    const active = document.activeElement
    if (!active) return
    if (selectAllUiInput(active)) return

    if (isContentEditableTarget(active)) {
      const editorGroup = active.closest('[data-salp-editor-group]')
      if (editorGroup) {
        editorRef()?.selectAll?.()
        return
      }
      try {
        document.execCommand('selectAll')
      } catch {
        // Some webviews disable execCommand for generic contenteditable nodes.
      }
      return
    }

    editorRef()?.selectAll?.()
  }

  function projectActions(favorites: boolean): IdeAction[] {
    const entries = workspace.catalogProjects().filter(project => !!project.favorite === favorites)
    return selectRecentProjects(entries, favorites ? Infinity : 5).map(project => ({
      // Keep the command stable when a project moves between the menus.
      id: `file.openRecent:${project.id}`,
      title: project.name,
      category: 'File',
      description: projectAttentionLabel(project) ?? undefined,
      keywords: [favorites ? 'favorite' : 'recent', 'project', project.locationKey],
      run: () => openRecentProject(project.id)
    }))
  }

  const ideActions = useIdeActions({
    context: actionContext,
    currentContext: () => currentContext,
    // Asked again only when what this list itself reads changes. State that changes more often,
    // like what is available, belongs in the functions of an action.
    actions: (): IdeAction[] => [
      {
        id: 'work.undo',
        title: 'Undo',
        category: 'Edit',
        menuGroup: 'Edit',
        icon: 'i-lucide-undo-2',
        defaultKeybind: HISTORY_KEYBINDS.undo,
        surfaces: { tabBar: false, menu: true, command: true },
        when: ctx => !!ctx.nativeInputFocused || editorAvailable(ctx),
        disabled: () => !currentInputTarget() && !historyFor('undo')?.canUndo,
        menuSection: 'History',
        run: () => {
          void moveHistory('undo')
        }
      },
      {
        id: 'work.redo',
        title: 'Redo',
        category: 'Edit',
        menuGroup: 'Edit',
        icon: 'i-lucide-redo-2',
        defaultKeybind: HISTORY_KEYBINDS.redo,
        surfaces: { tabBar: false, menu: true, command: true },
        when: ctx => !!ctx.nativeInputFocused || editorAvailable(ctx),
        disabled: () => !currentInputTarget() && !historyFor('redo')?.canRedo,
        menuSection: 'History',
        run: () => {
          void moveHistory('redo')
        }
      },
      {
        id: 'work.selectAll',
        title: 'Select All',
        category: 'Edit',
        menuGroup: 'Edit',
        menuSection: 'Clipboard',
        icon: 'i-lucide-text-select',
        defaultKeybind: { key: 'a', primary: true },
        surfaces: { tabBar: false, menu: true, command: true },
        run: selectAllActiveTarget
      },
      {
        id: 'work.copy',
        title: 'Copy',
        category: 'Edit',
        menuGroup: 'Edit',
        menuSection: 'Clipboard',
        icon: 'i-lucide-copy',
        defaultKeybind: { key: 'c', primary: true },
        surfaces: { tabBar: false, menu: true, command: true },
        when: ctx =>
          !!clipboardTarget() ||
          !!ctx.nativeCopyAvailable ||
          !!ctx.nativeInputFocused ||
          (editorAvailable(ctx) && ctx.editorFocused !== false),
        disabled: () => {
          const target = clipboardTarget()
          if (target) return !target.canCopy
          return (
            !nativeCopyAvailable[0]() &&
            (currentInputTarget()
              ? !currentInputTarget()!.canCopy
              : !editorRef()?.canCopySelection?.())
          )
        },
        run: () => {
          const target = clipboardTarget()
          if (target) return target.copy()
          if (!runNativeEditCommand('copy')) void editorRef()?.copySelection?.()
        }
      },
      {
        id: 'work.cut',
        title: 'Cut',
        category: 'Edit',
        menuGroup: 'Edit',
        menuSection: 'Clipboard',
        icon: 'i-lucide-scissors',
        defaultKeybind: { key: 'x', primary: true },
        surfaces: { tabBar: false, menu: true, command: true },
        when: ctx =>
          !!clipboardTarget() ||
          !!ctx.nativeInputFocused ||
          (editorAvailable(ctx) && ctx.editorFocused !== false),
        disabled: () => {
          const target = clipboardTarget()
          if (target) return !target.canCopy
          return currentInputTarget()
            ? !currentInputTarget()!.canCut
            : !editorRef()?.canCutSelection?.()
        },
        run: () => {
          const target = clipboardTarget()
          if (target) return target.cut()
          if (!runNativeEditCommand('cut')) void editorRef()?.cutSelection?.()
        }
      },
      {
        id: 'work.paste',
        title: 'Paste',
        category: 'Edit',
        menuGroup: 'Edit',
        menuSection: 'Clipboard',
        icon: 'i-lucide-clipboard-paste',
        defaultKeybind: { key: 'v', primary: true },
        surfaces: { tabBar: false, menu: true, command: true },
        when: ctx =>
          !!clipboardTarget() ||
          !!ctx.nativeInputFocused ||
          (editorAvailable(ctx) && ctx.editorFocused !== false),
        disabled: () => {
          const target = clipboardTarget()
          if (target) return !target.canPaste
          return currentInputTarget()
            ? !currentInputTarget()!.canPaste
            : !editorRef()?.canPasteClipboard?.()
        },
        run: () => {
          const target = clipboardTarget()
          if (target) return target.paste()
          if (!runNativeEditCommand('paste')) void editorRef()?.pasteClipboard?.()
        }
      },
      {
        id: 'work.format',
        title: 'Format',
        category: 'Edit',
        menuGroup: 'Edit',
        menuSection: 'Format',
        icon: 'i-lucide-align-justify',
        keywords: ['format', 'json', 'document', 'selection', 'range'],
        defaultKeybind: { key: 'f', shift: true, alt: true },
        surfaces: { tabBar: false, menu: true, command: true },
        requiresEditorFocus: true,
        when: ctx => ctx.hasProject,
        disabled: () => !editorRef()?.canFormat?.(),
        run: () => {
          void editorRef()?.format?.()
        }
      },
      ...([-1, 1] as const).map(direction => ({
        id: direction === -1 ? 'work.navigateBack' : 'work.navigateForward',
        title: direction === -1 ? 'Go Back' : 'Go Forward',
        category: 'View',
        menuGroup: 'View',
        menuSection: 'Navigation',
        icon: direction === -1 ? 'i-lucide-arrow-left' : 'i-lucide-arrow-right',
        defaultKeybind: {
          key: direction === -1 ? 'arrowleft' : 'arrowright',
          primary: true,
          alt: true
        },
        when: (ctx: ActionContext) => ctx.hasProject,
        disabled: () => !options.navigation?.canGo(direction),
        run: async () => {
          await options.navigation?.go(direction)
        }
      })),
      ...(options.dedicatedServer?.available()
        ? [
            {
              id: 'work.dedicatedServer.stop',
              title: 'Stop Dedicated Server',
              category: 'Run',
              menuGroup: 'Run',
              menuSection: 'Server',
              surfaces: { menu: serverInMenu() },
              icon: 'i-lucide-server-off',
              keywords: ['BDS', 'Bedrock Dedicated Server', 'stop'],
              disabled: () => !options.dedicatedServer?.running(),
              run: () => options.dedicatedServer?.stop()
            },
            {
              id: 'work.dedicatedServer.restart',
              title: 'Restart Dedicated Server',
              category: 'Run',
              menuGroup: 'Run',
              menuSection: 'Server',
              surfaces: { menu: serverInMenu() },
              icon: 'i-lucide-rotate-cw',
              keywords: ['BDS', 'Bedrock Dedicated Server', 'restart', 'reload'],
              disabled: () => !options.dedicatedServer?.running(),
              run: () => options.dedicatedServer?.restart()
            },
            {
              id: 'work.dedicatedServer.options',
              title: 'Dedicated Server Options…',
              category: 'Run',
              menuGroup: 'Run',
              menuSection: 'Server',
              surfaces: { menu: serverInMenu() },
              icon: 'i-lucide-server-cog',
              keywords: [
                'BDS',
                'Bedrock Dedicated Server',
                'version',
                'preview',
                'world',
                'settings'
              ],
              run: () => options.dedicatedServer?.showOptions()
            }
          ]
        : []),
      {
        id: 'work.launch',
        title: 'Open World',
        category: 'Run',
        menuGroup: 'Run',
        menuSection: 'Minecraft',
        // Worlds open in Minecraft on this computer, where profiles that target it build.
        surfaces: { menu: targets('minecraft', 'minecraftPreview') },
        icon: 'i-lucide-gamepad-2',
        keywords: ['Bedrock', 'play', 'world'],
        submenu: () => {
          const editions = playedEditions()
          const worlds = playableWorlds(discoveredWorlds(), editions)
          const actions: IdeAction[] = worlds.map(({ world, title }) => ({
            id: `work.launchWorld:${world.path}`,
            title,
            category: 'Run',
            icon: 'i-lucide-globe',
            keywords: ['Minecraft', 'world', world.name],
            run: () => {
              void openMinecraftWorld(world.name, world.edition).catch(err => {
                toast.add({
                  title: `Could not launch ${title}`,
                  description: err instanceof Error ? err.message : String(err),
                  color: 'error'
                })
              })
            }
          }))
          const firstOther = worlds.findIndex(({ world }) => !world.belongsToProject)
          const visibleWorlds =
            firstOther > 0
              ? [
                  ...actions.slice(0, firstOther),
                  {
                    id: 'work.otherWorlds',
                    title: 'Show all worlds',
                    category: 'Run',
                    submenu: [
                      { id: 'work.otherWorlds.entries', actions: actions.slice(firstOther) }
                    ]
                  }
                ]
              : actions
          return [
            {
              id: 'work.launch.targets',
              entries: [
                ...editions.map(edition => ({
                  // F5 opens the one the project builds for, or else Minecraft.
                  id:
                    edition === editions[0]
                      ? 'work.launchMinecraft'
                      : 'work.launchMinecraftPreview',
                  title: edition === 'preview' ? 'Minecraft Preview' : 'Minecraft',
                  category: 'Run',
                  icon: 'i-lucide-gamepad-2',
                  ...(edition === editions[0] ? { defaultKeybind: { key: 'F5' } } : {}),
                  keywords: ['Bedrock', 'play'],
                  run: () => {
                    void launchMinecraft(edition).catch(err => {
                      toast.add({
                        title: 'Could not launch Minecraft',
                        description: err instanceof Error ? err.message : String(err),
                        color: 'error'
                      })
                    })
                  }
                })),
                ...(worlds.length > 0 ? [{ type: 'divider' as const }, ...visibleWorlds] : [])
              ],
              actions: []
            }
          ]
        }
      },
      ...(options.minecraftSync?.available()
        ? minecraftSyncActions(options.minecraftSync, () =>
            targets('minecraft', 'minecraftPreview')
          )
        : []),
      ...(options.minecraftSync?.available()
        ? [
            {
              id: 'work.minecraftFolder',
              title: 'Minecraft Folder…',
              category: 'Run',
              icon: 'i-lucide-folder-search',
              menuGroup: 'Run',
              menuSection: 'Minecraft',
              // Choose Minecraft Folder… is the command; this is its menu entry.
              surfaces: { command: false, menu: targets('minecraft', 'minecraftPreview') },
              run: () => void options.minecraftSync?.chooseFolder()
            }
          ]
        : []),
      ...(connectMinecraftAction
        ? [
            {
              id: 'work.connectMinecraft',
              title: 'Set Up Minecraft Connection…',
              description: 'For auto-reload and debugging',
              category: 'Run',
              icon: 'i-lucide-refresh-cw',
              menuGroup: 'Run',
              menuSection: 'Minecraft',
              keywords: [
                'connect minecraft',
                'auto-reload',
                'live reload',
                'hot reload',
                'debugger'
              ],
              surfaces: { menu: targets('minecraft', 'minecraftPreview') },
              when: () => connectMinecraftAvailable(),
              run: () => connectMinecraftAction()
            }
          ]
        : []),
      ...(reloadMinecraftAction
        ? [
            {
              id: 'work.reloadMinecraft',
              title: 'Reload Minecraft World',
              category: 'Run',
              icon: 'i-lucide-refresh-cw',
              menuGroup: 'Run',
              menuSection: 'Minecraft',
              keywords: [
                'minecraft',
                '/reload',
                '/reload all',
                'live reload',
                'hot reload',
                'rejoin'
              ],
              surfaces: { menu: targets('minecraft', 'minecraftPreview') },
              defaultKeybind: { key: 'r', primary: true, shift: true },
              when: () => connectMinecraftAvailable(),
              run: () => reloadMinecraftAction()
            }
          ]
        : []),
      ...(leaveMinecraftWorldAction
        ? [
            {
              id: 'work.leaveMinecraftWorld',
              title: 'Leave Minecraft World',
              category: 'Run',
              icon: 'i-lucide-log-out',
              menuGroup: 'Run',
              menuSection: 'Minecraft',
              keywords: ['minecraft', 'quit', 'exit', 'close world', 'disconnect'],
              surfaces: { menu: targets('minecraft', 'minecraftPreview') },
              when: () => leaveMinecraftWorldAvailable(),
              run: () => leaveMinecraftWorldAction()
            }
          ]
        : []),
      ...(options.dedicatedServer?.available()
        ? [
            {
              id: 'work.launchDedicatedServer',
              title: 'Launch Dedicated Server',
              category: 'Run',
              menuGroup: false as const,
              icon: 'i-lucide-server',
              defaultKeybind: { key: 'F5', shift: true },
              keywords: ['BDS', 'Bedrock Dedicated Server', 'LAN', 'iPad', 'phone', 'test'],
              run: () => {
                void Promise.resolve(options.dedicatedServer?.launch()).catch(err => {
                  toast.add({
                    title: 'Could not launch the dedicated server',
                    description: err instanceof Error ? err.message : String(err),
                    color: 'error'
                  })
                })
              }
            }
          ]
        : []),
      ...(sendToDeviceAction
        ? [
            {
              id: 'work.showQrCode',
              title: 'Show QR Code',
              category: 'Run',
              icon: 'i-lucide-qr-code',
              menuGroup: 'Run',
              menuSection: 'Device',
              // Send to Device… is the command; this is its menu entry.
              surfaces: { command: false, menu: targets('device') },
              when: () => sendToDeviceAvailable(),
              run: () => sendToDeviceAction()
            }
          ]
        : []),
      ...(options.agentActions?.() ?? []),
      ...(options.debuggerActions?.() ?? []),
      ...(options.openFiles
        ? [
            {
              id: 'file.openFiles',
              title: 'Open Files…',
              category: 'File',
              menuGroup: 'File',
              menuSection: 'Open',
              icon: 'i-lucide-file-input',
              defaultKeybind: { key: 'o', primary: true },
              run: () => options.openFiles?.()
            }
          ]
        : []),
      {
        id: 'file.openFolder',
        title: 'Open Folder…',
        category: 'File',
        menuGroup: 'File',
        menuSection: 'Open',
        icon: 'i-lucide-folder-open',
        defaultKeybind: { key: 'o', primary: true, shift: Boolean(options.openFiles) },
        run: () => void withDirtyGuard(() => workspace.openFolder())
      },
      ...(newFile
        ? [
            {
              id: 'file.newFile',
              title: 'New File…',
              category: 'File',
              menuGroup: 'File',
              menuSection: 'Open',
              icon: 'i-lucide-file-plus',
              defaultKeybind: { key: 'n', primary: true },
              keywords: ['create', 'file', 'blank'],
              when: (ctx: { hasProject: boolean }) => ctx.hasProject,
              run: () => newFile()
            }
          ]
        : []),
      {
        id: 'file.newProject',
        title: 'New Project…',
        category: 'File',
        menuGroup: 'File',
        menuSection: 'Open',
        icon: 'i-lucide-file-plus-2',
        run: () => openProjectCreation()
      },
      {
        id: 'file.openFavorites',
        title: 'Favorites',
        category: 'File',
        menuGroup: 'File',
        menuSection: 'Open',
        icon: 'i-lucide-star',
        submenu: () => [{ id: 'file.favoriteProjects', actions: projectActions(true) }]
      },
      {
        id: 'file.openRecent',
        title: 'Open Recent',
        category: 'File',
        menuGroup: 'File',
        menuSection: 'Open',
        icon: 'i-lucide-history',
        submenu: () => [
          { id: 'file.recentProjects', actions: projectActions(false) },
          {
            id: 'file.library',
            actions: [
              {
                id: 'file.manageProjects',
                title: 'Project Library',
                category: 'File',
                icon: 'i-lucide-library',
                run: showLibrary
              }
            ]
          }
        ]
      },
      {
        id: 'file.save',
        title: 'Save',
        category: 'File',
        menuGroup: 'File',
        menuSection: 'Save',
        icon: 'i-lucide-save',
        defaultKeybind: { key: 's', primary: true },
        when: editorAvailable,
        run: () => saving(() => editorRef()?.saveActive())
      },
      {
        id: 'file.saveWithoutFormatting',
        title: 'Save without Formatting',
        category: 'File',
        menuGroup: 'File',
        menuSection: 'Save',
        icon: 'i-lucide-save',
        defaultKeybind: { key: 'k', primary: true, second: { key: 's' } },
        when: ctx => editorAvailable(ctx) && !!editorRef()?.saveActiveWithoutFormatting,
        run: () => saving(() => editorRef()?.saveActiveWithoutFormatting?.())
      },
      {
        id: 'file.saveAll',
        title: 'Save All',
        category: 'File',
        menuGroup: 'File',
        menuSection: 'Save',
        icon: 'i-lucide-save-all',
        defaultKeybind: { key: 's', primary: true, shift: true },
        when: ctx => editorAvailable(ctx) && ctx.dirtyCount > 0,
        run: () => saving(() => editorRef()?.saveAll())
      },
      {
        id: 'file.revert',
        title: 'Revert',
        category: 'File',
        menuGroup: 'File',
        menuSection: 'Save',
        icon: 'i-lucide-rotate-ccw',
        when: editorAvailable,
        disabled: () => !editorRef()?.canRevertActive?.(),
        run: () => {
          // Another tab can be chosen before the answer arrives.
          const revert = editorRef()?.captureRevert?.()
          if (!revert) return
          void withDirtyGuard(
            revert,
            'Revert changes',
            'Discard unsaved changes in the active editor? This cannot be undone.',
            false
          )
        }
      },
      ...(
        [
          ['work.closeTab', 'close', 'Close Tab', 'i-lucide-x', tabKeybind('w')],
          ['work.closeOtherTabs', 'closeOthers', 'Close Other Tabs', 'i-lucide-copy-x'],
          [
            'work.closeAllTabs',
            'closeAll',
            'Close All Tabs',
            'i-lucide-list-x',
            browserReservesTabKeys ? undefined : { key: 'w', primary: true, alt: true }
          ]
        ] as const
      ).map(([id, command, title, icon, defaultKeybind]) =>
        tabCommandAction(id, command, {
          title,
          icon,
          defaultKeybind,
          category: 'File',
          menuGroup: 'File',
          menuSection: 'Close',
          keywords: ['tab', 'editor', 'close']
        })
      ),
      {
        id: 'work.commandBar',
        title: 'Quick Open',
        category: 'View',
        menuGroup: 'View',
        menuSection: 'Navigation',
        icon: 'i-lucide-search',
        keywords: ['quick open', 'files', 'symbols'],
        defaultKeybind: { key: 'p', primary: true },
        when: ctx => ctx.hasProject,
        run: () => openCommandBar('quickOpen')
      },
      {
        id: 'work.tabMenu',
        title: 'Open Tab Menu',
        category: 'View',
        menuGroup: 'View',
        menuSection: 'Navigation',
        icon: 'i-lucide-files',
        keywords: ['connected files', 'related files', 'group files', 'tab actions', 'tab group'],
        when: ctx => ctx.hasProject,
        disabled: () => !editorRef()?.canOpenTabMenu?.(),
        run: () => {
          editorRef()?.openTabMenu?.()
        }
      },
      ...(
        [
          ['work.nextTab', 'next', 'Next Tab', 'i-lucide-chevron-right', 'PageDown'],
          ['work.previousTab', 'previous', 'Previous Tab', 'i-lucide-chevron-left', 'PageUp']
        ] as const
      ).map(([id, command, title, icon, key]) =>
        tabCommandAction(id, command, {
          title,
          icon,
          defaultKeybind: tabKeybind(key),
          category: 'View',
          menuGroup: 'View',
          menuSection: 'Navigation',
          keywords: ['tab', 'editor', 'switch', 'cycle']
        })
      ),
      {
        id: 'work.commandPalette',
        title: 'Command Palette',
        category: 'View',
        menuGroup: 'View',
        menuSection: 'Navigation',
        icon: 'i-lucide-terminal-square',
        keywords: ['commands', 'actions', 'palette'],
        defaultKeybind: { key: 'p', primary: true, shift: true },
        run: () => openCommandBar('commands')
      },
      {
        id: 'work.controls',
        title: 'Show Keyboard and Mouse Controls',
        category: 'Help',
        menuGroup: 'Help',
        menuSection: 'Help',
        icon: 'i-lucide-keyboard',
        keywords: ['shortcuts', 'hints', 'keys', 'mouse', 'help', 'controls'],
        when: ctx => ctx.hasProject,
        disabled: () => !editorRef()?.getFooterHints?.().length,
        run: () => controlsDialog.toggle()
      },
      {
        id: 'work.build',
        title: 'Build',
        category: 'Build',
        icon: 'i-lucide-hammer',
        menuGroup: 'Build',
        menuSection: 'Build',
        defaultKeybind: { key: 'b', primary: true },
        when: ctx => ctx.hasProject,
        run: () => {
          openConsole()
          void build.runBuild()
        }
      },
      {
        id: 'work.rebuild',
        title: 'Rebuild Project',
        category: 'Build',
        icon: 'i-lucide-refresh-cw',
        menuGroup: 'Build',
        menuSection: 'Build',
        keywords: ['full', 'clean', 'scratch', 'cache', 'extensions'],
        when: ctx => ctx.hasProject,
        run: () => {
          openConsole()
          void build.rebuild()
        }
      },
      // The profile decides where builds go, so the menus lead with it.
      ...(profile
        ? [
            ...offeredProfiles(buildProfiles(), buildDownloads(), profile.current()).map(
              summary => ({
                id: `work.profile.${summary.name}`,
                title: summary.name,
                description: profileDescription(summary, buildDownloads()),
                category: 'Build',
                icon: `i-lucide-${profileIcon(summary.name)}`,
                menuGroup: 'Build',
                menuSection: 'Profile',
                keywords: ['profile', 'build', 'target', ...summary.targets],
                control: 'toggle' as const,
                pressed: () => profile.current() === summary.name,
                when: (ctx: ActionContext) => ctx.hasProject,
                run: () => void profile.choose(summary.name)
              })
            ),
            {
              id: 'work.editProfiles',
              title: 'Edit Profiles…',
              category: 'Build',
              icon: 'i-lucide-settings-2',
              menuGroup: 'Build',
              menuSection: 'Profile',
              keywords: ['profile', 'target', 'destination', 'config.json'],
              when: (ctx: ActionContext) => ctx.hasProject,
              run: () => profile.edit()
            }
          ]
        : []),
      ...(profile && exportProfileAction
        ? [
            {
              id: 'pack.exportCurrent',
              title: () => `Export ${profile.current()}`,
              description: () =>
                currentProfile()
                  .exports.map(item => `.${item.format ?? 'mcaddon'}`)
                  .join(', '),
              category: 'Build',
              icon: 'i-lucide-package',
              menuGroup: 'Build',
              menuSection: 'Package',
              keywords: ['export', 'mcaddon', 'mcpack', 'profile'],
              defaultKeybind: { key: 'b', primary: true, shift: true },
              when: (ctx: ActionContext) => ctx.hasProject,
              run: () => void exportProfileAction(profile.current())
            }
          ]
        : []),
      ...(openExportDialog
        ? [
            {
              id: 'pack.exportAs',
              title: 'Export As…',
              category: 'Build',
              icon: 'i-lucide-sliders-horizontal',
              menuGroup: 'Build',
              menuSection: 'Package',
              keywords: ['export', 'format', 'mcworld', 'mctemplate', 'packs', 'channel'],
              surfaces: { command: false },
              when: (ctx: ActionContext) => ctx.hasProject,
              run: () => openExportDialog()
            }
          ]
        : []),
      ...(lint
        ? [
            {
              id: 'lint.run',
              title: 'Check Project',
              category: 'Build',
              icon: 'i-lucide-list-checks',
              menuGroup: 'Build',
              menuSection: 'Check',
              keywords: ['lint', 'check', 'problems', 'rules'],
              when: (ctx: { hasProject: boolean }) => ctx.hasProject,
              run: () => void lint.run()
            },
            ...(lint.runCi
              ? [
                  {
                    id: 'lint.runCi',
                    title: 'Run CI Locally',
                    category: 'Build',
                    icon: 'i-lucide-play',
                    menuGroup: 'Build',
                    menuSection: 'Check',
                    keywords: ['ci', 'github', 'actions', 'workflow', 'check', 'export', 'release'],
                    when: () => workspace.project()?.origin === 'native',
                    run: () => void lint.runCi?.()
                  }
                ]
              : []),
            {
              id: 'lint.fixAll',
              title: 'Fix All Safe Problems',
              category: 'Build',
              icon: 'i-lucide-wand-sparkles',
              menuGroup: 'Build',
              menuSection: 'Check',
              keywords: ['lint', 'fix', 'autofix'],
              when: (ctx: { hasProject: boolean }) => ctx.hasProject,
              run: () => void lint.fixAll()
            }
          ]
        : []),
      {
        id: 'work.findInProject',
        title: 'Find in Files…',
        category: 'Edit',
        menuGroup: 'Edit',
        menuSection: 'Search',
        icon: 'i-lucide-text-search',
        defaultKeybind: { key: 'f', primary: true, shift: true },
        when: ctx => ctx.hasProject,
        run: () => findInFiles()
      },
      {
        id: 'work.toggleConsole',
        title: 'Toggle Bottom Panel',
        category: 'View',
        menuGroup: 'View',
        menuSection: 'Panels',
        icon: 'i-lucide-panel-bottom',
        defaultKeybind: { key: 'j', primary: true },
        when: ctx => ctx.hasProject,
        run: () => toggleConsole()
      },
      ...(restartLanguageServer
        ? [
            {
              id: 'language.restart',
              title: 'Restart Language Server',
              category: 'View',
              icon: 'i-lucide-rotate-cw',
              when: (ctx: { hasProject: boolean }) => ctx.hasProject,
              run: () => void restartLanguageServer()
            }
          ]
        : []),
      ...(showProblems
        ? [
            {
              id: 'language.showProblems',
              title: 'Show Problems',
              category: 'View',
              menuGroup: 'View',
              menuSection: 'Panels',
              icon: 'i-lucide-circle-alert',
              keywords: ['diagnostics', 'errors', 'warnings'],
              defaultKeybind: { key: 'm', primary: true, shift: true },
              when: (ctx: { hasProject: boolean }) => ctx.hasProject,
              run: () => showProblems()
            }
          ]
        : []),
      ...(showLanguageServerLog
        ? [
            {
              id: 'language.showLog',
              title: 'Show Language Server Log',
              category: 'View',
              icon: 'i-lucide-scroll-text',
              when: (ctx: { hasProject: boolean }) => ctx.hasProject,
              run: () => showLanguageServerLog()
            }
          ]
        : []),
      ...sidebarActions({
        toggle: toggleSidebarPane,
        isActive: options.isSidebarPaneActive ?? (id => sidebarContent() === id)
      }),
      ...(
        [
          [
            'work.toggleSidebar',
            'Toggle Primary Sidebar',
            options.toggleSidebar,
            'i-lucide-panel-left'
          ],
          [
            'work.toggleSecondarySidebar',
            'Toggle Secondary Sidebar',
            options.toggleSecondarySidebar,
            'i-lucide-panel-right'
          ]
        ] as const
      ).flatMap(([id, title, toggle, icon]) =>
        toggle
          ? [
              {
                id,
                title,
                icon,
                category: 'View',
                menuGroup: 'View',
                menuSection: 'Layout',
                when: (ctx: { hasProject: boolean }) => ctx.hasProject,
                run: toggle
              }
            ]
          : []
      ),
      {
        id: 'pack.export',
        title: 'Build & Export Pack…',
        category: 'Build',
        // Its formats, Development Export and Send to Device stay commands;
        // the menus offer the profile's export and Export As… instead.
        surfaces: { menu: false },
        menuGroup: 'Build',
        menuSection: 'Package',
        icon: 'i-lucide-package',
        when: ctx => ctx.hasProject,
        submenu: () => [
          {
            id: 'pack.export.formats',
            // Commands list these on their own, without the menu's condition.
            entries: whileProjectOpen([
              ...PACK_ARCHIVE_FORMATS.map(format =>
                format === 'mctemplate' || format === 'mcworld'
                  ? worldArchiveMenuAction(
                      format,
                      templateWorlds(),
                      format === 'mcworld' ? exportWorldAction : exportTemplateAction,
                      worldDiscovery()
                    )
                  : {
                      id: format === 'mcaddon' ? 'pack.exportMcaddon' : `pack.export.${format}`,
                      title: `.${format}`,
                      description: format === 'mcpack' ? 'One file per pack' : undefined,
                      category: 'Build',
                      icon: 'i-lucide-package',
                      run: () => void exportPackAction(format)
                    }
              ),
              ...(developmentExportAction || openExportDialog
                ? [{ type: 'divider' as const }]
                : []),
              ...(developmentExportAction
                ? [
                    {
                      id: 'pack.exportDevelopment',
                      title: 'Development Export',
                      description: 'The current build as .mcaddon, on its profile’s export channel',
                      category: 'Build',
                      icon: 'i-lucide-smartphone',
                      keywords: ['dev', 'phone', 'device', 'mcaddon'],
                      run: () => void developmentExportAction()
                    }
                  ]
                : []),
              ...(sendToDeviceAction
                ? [
                    {
                      id: 'pack.sendToDevice',
                      title: 'Send to Device…',
                      description: 'Download the development build on a phone or tablet',
                      category: 'Build',
                      icon: 'i-lucide-qr-code',
                      keywords: ['phone', 'tablet', 'qr', 'device'],
                      when: () => sendToDeviceAvailable(),
                      run: () => sendToDeviceAction()
                    }
                  ]
                : []),
              ...(exportProfileAction
                ? buildProfiles()
                    .filter(profile => profile.exports.length > 1)
                    .map(profile => ({
                      id: `pack.exportProfile.${profile.name}`,
                      title: `Export All for ${profile.name}`,
                      description: profileExports(profile),
                      category: 'Build',
                      icon: 'i-lucide-boxes',
                      keywords: ['export', 'profile', 'all'],
                      run: () => void exportProfileAction(profile.name)
                    }))
                : []),
              ...(openExportDialog
                ? [
                    {
                      id: 'pack.exportOptions',
                      title: 'Export Options…',
                      description: 'Choose packs, a world and the export channel',
                      category: 'Build',
                      icon: 'i-lucide-sliders-horizontal',
                      keywords: ['export', 'packs', 'channel', 'mcpack'],
                      run: () => openExportDialog()
                    }
                  ]
                : [])
            ]),
            actions: []
          }
        ]
      },
      {
        id: 'pack.import',
        title: 'Import Files or Project…',
        category: 'File',
        menuGroup: 'File',
        menuSection: 'Import',
        icon: 'i-lucide-package-open',
        ...((options.importFiles ?? options.openFiles)
          ? { run: () => (options.importFiles ?? options.openFiles)?.() }
          : {
              when: (ctx: ActionContext) => ctx.hasProject,
              submenu: () => [
                {
                  id: 'pack.import.formats',
                  entries: PACK_ARCHIVE_FORMATS.map(format => ({
                    id: format === 'mcaddon' ? 'pack.importMcaddon' : `pack.import.${format}`,
                    title: `.${format}`,
                    category: 'File',
                    icon: 'i-lucide-package-open',
                    disabled: !PACK_IMPORT_SUPPORTED.has(format),
                    run: () => void importPackAction(format)
                  })),
                  actions: []
                }
              ]
            })
      },
      {
        id: 'file.createFeature',
        title: 'Create Feature…',
        category: 'File',
        menuGroup: 'File',
        menuSection: 'Create',
        icon: 'i-lucide-file-plus',
        keywords: ['feature', 'new', 'copy', 'vanilla', 'entity', 'item', 'block'],
        when: ctx => ctx.hasProject,
        run: () => openFeatureStudio(null)
      },
      ...featureKindActions(),
      ...DOCUMENTATION_LINKS.map(link => ({
        id: `help.documentation.${link.id}`,
        title: link.title,
        category: 'Help',
        menuGroup: 'Help',
        menuSection: 'Documentation',
        icon: 'i-lucide-book-open',
        keywords: ['documentation', 'reference', 'help'],
        async run() {
          try {
            await openDocumentationUrl(link.url)
          } catch (error) {
            toast.add({
              title: 'Could not open documentation',
              description: error instanceof Error ? error.message : String(error),
              color: 'error'
            })
          }
        }
      })),
      {
        id: 'help.guidedTours',
        title: 'Guided Tours',
        category: 'Help',
        menuGroup: 'Help',
        menuSection: 'Learn',
        icon: 'i-lucide-signpost',
        keywords: ['tour', 'onboarding', 'tutorial', 'walkthrough', 'getting started'],
        when: () => !!options.startGuidedTour,
        submenu: () => [
          ...(['start', 'studio'] as const).map(group => ({
            id: `help.guidedTours.${group}`,
            entries: GUIDED_TOURS.filter(tour => tour.group === group).map(tour => ({
              id: `help.tour.${tour.id}`,
              title: tour.title,
              description: tour.description,
              category: 'Help',
              icon: tour.icon,
              keywords: ['tour', tour.description],
              when: (ctx: ActionContext) => !tour.requiresProject || ctx.hasProject,
              run: () => options.startGuidedTour?.(tour.id)
            })),
            actions: []
          }))
        ]
      },
      {
        id: 'help.about',
        title: 'About Salp…',
        category: 'Help',
        menuGroup: 'Help',
        menuSection: 'About',
        icon: 'i-lucide-info',
        when: () => !!options.openAbout,
        run: () => options.openAbout?.()
      },
      {
        id: 'work.settings',
        title: 'Settings…',
        category: 'File',
        menuGroup: 'File',
        menuSection: 'Preferences',
        icon: 'i-lucide-settings',
        defaultKeybind: { key: ',', primary: true },
        run: () => {
          runWithOwner(null, () => settingsOpen[1](true))
        }
      }
    ],
    groups: () => editorRef()?.getActionGroups?.() ?? []
  })

  /** Leave the standard Copy gesture to the browser even if Copy was rebound. */
  const isNativeCopy = (event: KeyboardEvent) =>
    !clipboardTarget() &&
    eventMatchesKeybind(event, { key: 'c', primary: true }) &&
    !!nativeCopyTarget()

  /** Leave the standard Paste gesture to the native paste event even if Paste was rebound. */
  const isNativePaste = (event: KeyboardEvent) =>
    !clipboardTarget() &&
    eventMatchesKeybind(event, { key: 'v', primary: true }) &&
    nativePasteTarget()

  const isNativeClipboardShortcut = (event: KeyboardEvent) =>
    isNativeCopy(event) || isNativePaste(event)

  return {
    ideActions: {
      ...ideActions,
      handleKeydown(event: KeyboardEvent, contextOverride?: Partial<ActionContext>) {
        if (isNativeClipboardShortcut(event)) return Promise.resolve(false)
        return ideActions.handleKeydown(event, contextOverride)
      },
      /** The actions `event` could trigger, for the chord tracker. */
      keybindTargets(
        event: KeyboardEvent,
        pressed: PressedKeys,
        contextOverride?: Partial<ActionContext>
      ) {
        return isNativeClipboardShortcut(event)
          ? []
          : ideActions.keybindTargets(pressed, contextOverride)
      }
    },
    actionContext
  }
}
