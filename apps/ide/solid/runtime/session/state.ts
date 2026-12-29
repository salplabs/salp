import { live } from '../live'
import { createEffect, createMemo, onCleanup, type Accessor } from '@solidjs/signals'
import { menuGroups } from '../../shell/menuItems'
import type { WorkbenchRestoreSnapshot, WorkbenchState } from '../hostContracts'
import {
  editorHasTabs,
  loadRestorePlan,
  planHasTabs,
  restorePlanFromEditor,
  restoringEditorSnapshot,
  saveRestorePlan
} from './restorePlan'
import { menuSectionsFromEntries } from '~/utils/contextMenu'
import { displayKeybindParts, resolveKeybind, trackKeybinds } from '~/utils/actions'
import { isMacPlatform } from '~/utils/keyboard'
import type { SessionContext } from './types'

const IDLE_RESTORE: WorkbenchRestoreSnapshot = { phase: 'idle', project: null }
/** Layout changes settle in bursts (tab drags, splits); persist the placeholder once they stop. */
const RESTORE_PLAN_SAVE_DELAY_MS = 400

/**
 * What the shell shows, read from the session with getters. There is a memo only for what takes
 * work or makes a new object, so moving the caret reaches the caret position and nothing else.
 */
export function createSessionState(context: SessionContext): WorkbenchState {
  const {
    page,
    commandBridge,
    explorerBridge,
    sidebarBridge,
    workflows,
    panels,
    editorBridge,
    outputBridge,
    buildTick,
    activeSidebarPane,
    safely
  } = context
  const { shell, library, sidebar, editor, status, output } = page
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
  const restoringEditor = createMemo(() => {
    const plan = restoringPlan()
    return plan && planHasTabs(plan) ? restoringEditorSnapshot(plan) : null
  })
  // Saved tabs stand in until the restored (or a user-opened) layout has tabs of its own.
  const editorState = createMemo(() => {
    const placeholder = restoringEditor()
    const live = editorBridge.state()
    return placeholder && !editorHasTabs(live) ? placeholder : live
  })
  const recentProjects = createMemo(() =>
    [...library.workspace.catalogProjects()]
      .filter(item => item.id !== project()?.id && item.valid !== false)
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
      .slice(0, 6)
      .map(({ id, name }) => ({ id, name, icon: library.icons[id] }))
  )
  const { registry } = shell.ideActions
  const menuLabels = createMemo(() => registry.menuLabels(), {
    equals: (previous, next) =>
      previous.length === next.length && previous.every((label, index) => label === next[index])
  })
  const menus = createMemo(() =>
    menuLabels().map(label => ({
      id: label,
      label,
      items: () => {
        const actions = shell.actionContext()
        // Some actions ask the editor itself whether they are available.
        void actions.actionRevision
        trackKeybinds()
        return menuGroups(
          menuSectionsFromEntries(registry.menuEntries(label, actions), actions, {
            onAction: action => safely(() => shell.ideActions.run(action.id))
          })
        )
      }
    }))
  )
  const activePaneCollapsed = () => {
    const pane = activeSidebarPane()
    return pane ? !!sidebar.collapsed[pane] : false
  }
  const navigation: WorkbenchState['navigation'] = live({
    railSide: () => shell.panels.primarySide(),
    activePanel: () => shell.panels.activePanel(),
    primary: () => sidebar.primaryItems,
    footer: () => sidebar.footerItems,
    mobile: () => sidebar.mobileItems,
    regions: live({
      left: () => sidebar.desktopPane,
      right: () => sidebar.secondaryPane
    }),
    activePane: () => sidebar.desktopPane,
    mobilePane: () => sidebar.mobilePane,
    collapsed: activePaneCollapsed,
    mobileViewport: () => shell.mobileViewport
  })
  const shortcuts = createMemo(() => {
    trackKeybinds()
    const mac = isMacPlatform()
    const keys = (id: string) => {
      const action = registry.get(id)
      const keybind = action && resolveKeybind(action)
      return keybind ? displayKeybindParts(keybind, mac) : []
    }
    return { quickOpen: keys('work.commandBar'), build: keys('work.build') }
  })
  const windowStyle = createMemo(() => {
    const style: Record<string, string | number> = {}
    for (const [name, value] of Object.entries(shell.windowChromeStyle))
      if (value !== undefined) style[name] = value
    return style
  })
  const { language } = editor
  const buildState = output.build.state[0]
  const pendingChord = createMemo(() => {
    const stroke = shell.pendingChord
    return stroke ? displayKeybindParts(stroke, isMacPlatform()) : null
  })
  const state: WorkbenchState = live({
    ready: true,
    restore,
    hasEditor: () => shell.hasEditor,
    hasProject: () => shell.hasProject,
    project: projectInfo,
    recentProjects,
    agent: live({
      running: () => shell.agent.running()
    }),
    shortcuts,
    dirtyCount: () => shell.dirtyCount,
    runtimeKind: () => library.workspace.runtimeKind(),
    platform: isMacPlatform() ? 'mac' : 'other',
    colorMode: () => editor.colorMode,
    windowStyle,
    navigation,
    commandBar: commandBridge.state,
    sidebar: sidebarBridge.state,
    workflows: () => workflows.requests(),
    explorer: explorerBridge.state,
    panels: panels.state,
    outputContent: outputBridge.state,
    editor: editorState,
    menus,
    library: live({
      visible: () => library.visible,
      loading: () => library.workspace.loading(),
      error: () => library.workspace.error()
    }),
    output: live({
      open: () => output.panel.open(),
      activeTab: () => output.panel.activeTab(),
      tabs: () => output.tabs,
      size: () => output.panel.size(),
      maximized: () => output.maximized
    }),
    status: live({
      path: () => status.path,
      language: () => status.language,
      cursor: () => status.cursor,
      problems: () => status.problems,
      languageStatus: () => language.status[0](),
      languageError: () => language.error[0](),
      indexing: () => language.indexing[0](),
      branch: () => status.git?.branch ?? null,
      gitChanges: () => status.git?.entries.length ?? 0,
      hints: () => status.hints
    }),
    build: live({
      elapsedMs: () => {
        const { startedAt, finishedAt } = buildState()
        return startedAt ? Math.max(0, (finishedAt ?? buildTick[0]()) - startedAt) : 0
      },
      busy: () => ['saving', 'building'].includes(buildState().phase),
      phase: () => buildState().phase,
      mode: () => library.workspace.buildMode(),
      profile: () => library.workspace.buildProfile(),
      tested: () => output.build.tested()?.title ?? null,
      watching: () => output.build.watchEnabled[0](),
      exports: () => output.build.exports(),
      exported: () => (output.build.exports() ? output.build.exported() : null),
      progress: () => buildState().progress,
      error: () => buildState().error,
      finishedAt: () => buildState().finishedAt
    }),
    connectMinecraft: () => page.liveReload.attention(),
    canLeaveWorld: () => page.liveReload.canLeaveWorld(),
    pendingChord,
    notices: context.notices.state
  })
  persistRestorePlan(() => {
    // A project switch shows the new project before its own tabs restore.
    const isSettled = !library.workspace.loading() && (library.recovery?.ready[0]() ?? true)
    const opened = restorePhase() === 'idle' && isSettled ? projectInfo() : null
    return opened ? restorePlanFromEditor(opened, editorBridge.state()) : null
  })
  return state
}

/** Keeps the restoring placeholder in step with the layout the user last saw. */
function persistRestorePlan(plan: Accessor<ReturnType<typeof restorePlanFromEditor> | null>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  createEffect(plan, value => {
    clearTimeout(timer)
    if (value) timer = setTimeout(() => saveRestorePlan(value), RESTORE_PLAN_SAVE_DELAY_MS)
  })
}
