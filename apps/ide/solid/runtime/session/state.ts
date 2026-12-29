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
  const navigation: WorkbenchState['navigation'] = {
    get railSide() {
      return shell.panels.primarySide()
    },
    get activePanel() {
      return shell.panels.activePanel()
    },
    get primary() {
      return sidebar.primaryItems
    },
    get footer() {
      return sidebar.footerItems
    },
    get mobile() {
      return sidebar.mobileItems
    },
    regions: {
      get left() {
        return sidebar.desktopPane
      },
      get right() {
        return sidebar.secondaryPane
      }
    },
    get activePane() {
      return sidebar.desktopPane
    },
    get mobilePane() {
      return sidebar.mobilePane
    },
    get collapsed() {
      return activePaneCollapsed()
    },
    get mobileViewport() {
      return shell.mobileViewport
    }
  }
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
  const state: WorkbenchState = {
    ready: true,
    get restore() {
      return restore()
    },
    get hasEditor() {
      return shell.hasEditor
    },
    get hasProject() {
      return shell.hasProject
    },
    get project() {
      return projectInfo()
    },
    get recentProjects() {
      return recentProjects()
    },
    agent: {
      get running() {
        return shell.agent.running()
      }
    },
    get shortcuts() {
      return shortcuts()
    },
    get dirtyCount() {
      return shell.dirtyCount
    },
    get runtimeKind() {
      return library.workspace.runtimeKind()
    },
    platform: isMacPlatform() ? 'mac' : 'other',
    get colorMode() {
      return editor.colorMode
    },
    get windowStyle() {
      return windowStyle()
    },
    navigation,
    commandBar: commandBridge.state,
    sidebar: sidebarBridge.state,
    get workflows() {
      return workflows.requests()
    },
    explorer: explorerBridge.state,
    panels: panels.state,
    outputContent: outputBridge.state,
    get editor() {
      return editorState()
    },
    get menus() {
      return menus()
    },
    library: {
      get visible() {
        return library.visible
      },
      get loading() {
        return library.workspace.loading()
      },
      get error() {
        return library.workspace.error()
      }
    },
    output: {
      get open() {
        return output.panel.open()
      },
      get activeTab() {
        return output.panel.activeTab()
      },
      get tabs() {
        return output.tabs
      },
      get size() {
        return output.panel.size()
      },
      get maximized() {
        return output.maximized
      }
    },
    status: {
      get path() {
        return status.path
      },
      get language() {
        return status.language
      },
      get cursor() {
        return status.cursor
      },
      get problems() {
        return status.problems
      },
      get languageStatus() {
        return language.status[0]()
      },
      get languageError() {
        return language.error[0]()
      },
      get indexing() {
        return language.indexing[0]()
      },
      get branch() {
        return status.git?.branch ?? null
      },
      get gitChanges() {
        return status.git?.entries.length ?? 0
      },
      get hints() {
        return status.hints
      }
    },
    build: {
      get elapsedMs() {
        const { startedAt, finishedAt } = buildState()
        return startedAt ? Math.max(0, (finishedAt ?? buildTick[0]()) - startedAt) : 0
      },
      get busy() {
        return ['saving', 'building'].includes(buildState().phase)
      },
      get phase() {
        return buildState().phase
      },
      get mode() {
        return library.workspace.buildMode()
      },
      get profile() {
        return library.workspace.buildProfile()
      },
      get tested() {
        return output.build.tested()?.title ?? null
      },
      get watching() {
        return output.build.watchEnabled[0]()
      },
      get exports() {
        return output.build.exports()
      },
      get exported() {
        return output.build.exports() ? output.build.exported() : null
      },
      get progress() {
        return buildState().progress
      },
      get error() {
        return buildState().error
      },
      get finishedAt() {
        return buildState().finishedAt
      }
    },
    get connectMinecraft() {
      return page.liveReload.attention()
    },
    get canLeaveWorld() {
      return page.liveReload.canLeaveWorld()
    },
    get pendingChord() {
      return pendingChord()
    },
    notices: context.notices.state
  }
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
