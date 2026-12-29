import { createEffect, createMemo, onCleanup } from '@solidjs/signals'
import { createSessionMenus } from './menus'
import type { WorkbenchRestoreSnapshot } from '../hostContracts'
import {
  editorHasTabs,
  loadRestorePlan,
  planHasTabs,
  restorePlanFromEditor,
  restoringEditorSnapshot,
  saveRestorePlan
} from './restorePlan'
import { menuSectionsFromEntries } from '~/utils/contextMenu'
import { createMenuModel, displayKeybindParts, resolveKeybind } from '~/utils/actions'
import { isMacPlatform } from '~/utils/keyboard'
import type { SessionContext } from './types'

const IDLE_RESTORE: WorkbenchRestoreSnapshot = { phase: 'idle', project: null }
/** Layout changes settle in bursts (tab drags, splits); persist the placeholder once they stop. */
const RESTORE_PLAN_SAVE_DELAY_MS = 400

/** Independent read models retain identity until their own inputs change. */
export function createSessionReadModels(context: SessionContext) {
  const {
    page,
    commandBridge,
    explorerBridge,
    sidebarBridge,
    workflows,
    panels,
    editorBridge,
    outputBridge,
    keybindRevision,
    buildTick,
    activeSidebarPane,
    safely
  } = context
  const { shell, library, sidebar, editor, status, output, command } = page
  const project = createMemo(() => library.workspace.project())
  const projectInfo = createMemo(() => {
    const current = project()
    return current ? { id: current.id, name: current.name, icon: library.icons[current.id] } : null
  })
  // The initial workspace restore is the only restore the shell renders in place;
  // later project switches keep their own loading states.
  const restorePhase = createMemo(() => shell.restorePhase ?? 'idle')
  const savedPlan = loadRestorePlan(shell.initialProjectId ?? null)
  const restoringPlan = createMemo(() => {
    if (restorePhase() === 'idle' || !savedPlan) return null
    const opened = project()
    return !opened || opened.id === savedPlan.projectId ? savedPlan : null
  })
  const restore = createMemo((): WorkbenchRestoreSnapshot => {
    const phase = restorePhase()
    if (phase === 'idle') return IDLE_RESTORE
    const planned = restoringPlan()
    const opened = projectInfo()
    return {
      phase,
      project: planned
        ? { id: planned.projectId, name: planned.projectName }
        : opened
          ? { id: opened.id, name: opened.name }
          : null
    }
  })
  const liveEditor = createMemo(editorBridge.snapshot[0])
  const restoringEditor = createMemo(() => {
    const plan = restoringPlan()
    return plan && planHasTabs(plan) ? restoringEditorSnapshot(plan) : null
  })
  // Saved tabs stand in until the restored (or a user-opened) layout has tabs of its own.
  const editorModel = createMemo(() => {
    const placeholder = restoringEditor()
    const live = liveEditor()
    return placeholder && !editorHasTabs(live) ? placeholder : live
  })
  const recentProjects = createMemo(() =>
    [...library.workspace.catalogProjects()]
      .filter(item => item.id !== project()?.id && item.valid !== false)
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
      .slice(0, 6)
      .map(({ id, name }) => ({ id, name, icon: library.icons[id] }))
  )
  const menuGroups = createMenuModel(includes => {
    void keybindRevision[0]()
    void command.revision
    const context = shell.actionContext()
    return shell.ideActions.registry.menuGroups(context, includes).map(group => {
      const projected = createSessionMenus()
      const items = projected.menuItems(
        menuSectionsFromEntries(group.entries, context, {
          onAction: action => {
            safely(() => shell.ideActions.run(action.id))
          }
        }),
        group.id
      )
      return {
        id: group.id,
        actions: projected.actions.menu,
        value: { id: group.id, label: group.label ?? group.id, items }
      }
    })
  })
  const menus = createMemo(() => ({
    actions: menuGroups().flatMap(group => [...group.actions]),
    value: menuGroups().map(group => group.value)
  }))
  const navigation = createMemo(() => {
    const projected = createSessionMenus()
    const activePane = activeSidebarPane()
    return {
      actions: projected.actions,
      value: {
        railSide: shell.panels.primarySide(),
        activePanel: shell.panels.activePanel(),
        primary: projected.navigation(sidebar.primaryItems, 'primary'),
        footer: projected.navigation(sidebar.footerItems, 'footer'),
        mobile: projected.navigation(sidebar.mobileItems, 'mobile'),
        regions: { left: sidebar.desktopPane, right: sidebar.secondaryPane },
        activePane: sidebar.desktopPane,
        mobilePane: sidebar.mobilePane,
        collapsed: activePane ? !!sidebar.collapsed[activePane] : false,
        mobileViewport: shell.mobileViewport
      }
    }
  })
  const shortcuts = createMemo(() => {
    void keybindRevision[0]()
    const mac = isMacPlatform()
    return Object.fromEntries(
      ['quickOpen', 'build'].map(key => {
        const action = shell.ideActions.registry.get(
          key === 'quickOpen' ? 'work.commandBar' : 'work.build'
        )
        const keybind = action && resolveKeybind(action)
        return [key, keybind ? displayKeybindParts(keybind, mac) : []]
      })
    ) as { quickOpen: string[]; build: string[] }
  })
  const chrome = createMemo(() => {
    const windowStyle: Record<string, string | number> = {}
    for (const [name, value] of Object.entries(shell.windowChromeStyle))
      if (value !== undefined) windowStyle[name] = value
    return {
      ready: true,
      hasProject: shell.hasProject,
      hasEditor: shell.hasEditor,
      dirtyCount: shell.dirtyCount,
      agent: { running: shell.agent.running() },
      runtimeKind: library.workspace.runtimeKind(),
      platform: isMacPlatform() ? ('mac' as const) : ('other' as const),
      colorMode: editor.colorMode,
      windowStyle
    }
  })
  const libraryState = createMemo(() => ({
    visible: library.visible,
    loading: library.workspace.loading(),
    error: library.workspace.error()
  }))
  const outputState = createMemo(() => ({
    open: output.panel.open(),
    activeTab: output.panel.activeTab(),
    tabs: output.tabs.map(tab => ({ ...tab })),
    size: output.panel.size(),
    maximized: output.maximized
  }))
  const diagnostics = createMemo(() => {
    const indexing = editor.language.indexing[0]()
    return {
      path: status.path,
      language: status.language,
      problems: { ...status.problems },
      languageStatus: editor.language.status[0](),
      languageError: editor.language.error[0](),
      indexing: indexing ? { ...indexing } : null,
      branch: status.git?.branch ?? null,
      gitChanges: status.git?.entries.length ?? 0,
      hints: status.hints.map(hint => ({ ...hint, keys: hint.keys ? [...hint.keys] : undefined }))
    }
  })
  // Cursor movement should not recopy hints, problem counts or indexing progress.
  const statusBar = createMemo(() => {
    const cursor = status.cursor
    return {
      ...diagnostics(),
      cursor: cursor ? { line: cursor.line, column: cursor.column } : null
    }
  })
  const build = createMemo(() => {
    const current = output.build.state[0]()
    return {
      elapsedMs: current.startedAt
        ? Math.max(0, (current.finishedAt ?? buildTick[0]()) - current.startedAt)
        : 0,
      busy: ['saving', 'building'].includes(current.phase),
      phase: current.phase,
      mode: library.workspace.buildMode(),
      profile: library.workspace.buildProfile(),
      tested: output.build.tested()?.title ?? null,
      watching: output.build.watchEnabled[0](),
      exports: output.build.exports(),
      exported: output.build.exports() ? output.build.exported() : null,
      progress: current.progress,
      error: current.error,
      finishedAt: current.finishedAt
    }
  })
  const connectMinecraft = createMemo(() => page.liveReload.attention())
  const canLeaveWorld = createMemo(() => page.liveReload.canLeaveWorld())
  const pendingChord = createMemo(() => {
    const stroke = shell.pendingChord
    return stroke ? displayKeybindParts(stroke, isMacPlatform()) : null
  })
  return {
    menus,
    navigation,
    chrome,
    project: projectInfo,
    recentProjects,
    shortcuts,
    library: libraryState,
    output: outputState,
    status: statusBar,
    build,
    connectMinecraft,
    canLeaveWorld,
    pendingChord,
    commandBar: createMemo(commandBridge.snapshot),
    sidebar: createMemo(sidebarBridge.snapshot),
    workflows: createMemo(workflows.snapshot),
    explorer: createMemo(explorerBridge.snapshot),
    panels: createMemo(panels.snapshot),
    outputContent: createMemo(outputBridge.snapshot),
    editor: editorModel,
    liveEditor,
    restore,
    restorePhase,
    // A project switch publishes the new project before its own tabs restore.
    workspaceSettled: () => !library.workspace.loading() && (library.recovery?.ready[0]() ?? true),
    notices: createMemo(context.notices.snapshot)
  }
}

/** Keep the restoring placeholder in step with the layout the user last saw. */
function persistRestorePlan(models: ReturnType<typeof createSessionReadModels>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  createEffect(
    () => {
      if (models.restorePhase() !== 'idle' || !models.workspaceSettled()) return null
      const opened = models.project()
      return opened ? { project: opened, editor: models.liveEditor() } : null
    },
    value => {
      clearTimeout(timer)
      if (!value) return
      timer = setTimeout(() => {
        timer = undefined
        saveRestorePlan(restorePlanFromEditor(value.project, value.editor))
      }, RESTORE_PLAN_SAVE_DELAY_MS)
    }
  )
}

export function publishSession(context: SessionContext) {
  const models = createSessionReadModels(context)
  persistRestorePlan(models)
  let priorMenus: ReturnType<typeof models.menus> | undefined
  let priorNavigation: ReturnType<typeof models.navigation> | undefined
  createEffect(
    () => ({
      menus: models.menus(),
      navigation: models.navigation(),
      snapshot: {
        ...models.chrome(),
        restore: models.restore(),
        project: models.project(),
        recentProjects: models.recentProjects(),
        shortcuts: models.shortcuts(),
        navigation: models.navigation().value,
        menus: models.menus().value,
        library: models.library(),
        output: models.output(),
        build: models.build(),
        connectMinecraft: models.connectMinecraft(),
        canLeaveWorld: models.canLeaveWorld(),
        pendingChord: models.pendingChord(),
        commandBar: models.commandBar(),
        sidebar: models.sidebar(),
        workflows: models.workflows(),
        explorer: models.explorer(),
        panels: models.panels(),
        outputContent: models.outputContent(),
        editor: models.editor(),
        notices: models.notices()
      }
    }),
    packet => {
      if (packet.menus !== priorMenus || packet.navigation !== priorNavigation) {
        context.actions.menu.clear()
        for (const [id, action] of packet.menus.actions) context.actions.menu.set(id, action)
        for (const [id, action] of packet.navigation.actions.menu)
          context.actions.menu.set(id, action)
        priorMenus = packet.menus
      }
      if (packet.navigation !== priorNavigation) {
        context.actions.navigation.clear()
        for (const [id, action] of packet.navigation.actions.navigation)
          context.actions.navigation.set(id, action)
        priorNavigation = packet.navigation
      }
      context.host.update(packet.snapshot)
    }
  )
  // By itself, because the place of the caret changes with every key.
  createEffect(models.status, status => context.host.update({ status }))
  return models
}
