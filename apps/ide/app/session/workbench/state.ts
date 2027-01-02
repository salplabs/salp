import { createEffect, createMemo, onCleanup, type Accessor } from '@solidjs/signals'
import type { ShellRegionId } from '@salplabs/ide-core/layout'
import { menuGroups } from '~/shell/menus/menuItems'
import type { EditorWorkspace } from '~/workbench/editor/group'
import type { WorkbenchRestoreSnapshot, WorkbenchState } from '~/shell/host'
import {
  editorHasTabs,
  planHasTabs,
  restoreLayoutOf,
  restoreSelectionOf,
  restoringEditor,
  saveRestoreLayout,
  saveRestoreSelection
} from './restorePlan'
import { menuSectionsFromEntries } from '~/shell/menus/contextMenu'
import { displayKeybindParts, resolveKeybind, trackKeybinds } from '~/shell/actions/keybinds'
import { isMacPlatform } from '~/shell/actions/keyboard'
import type { Session } from '../createSession'
import type { WorkbenchRestorePlan } from './restorePlan'
import type { useWorkbenchWorkflows } from '~/shell/workflows/workflowBridge'

type ShellModels = Pick<
  WorkbenchState,
  'commandBar' | 'explorer' | 'panels' | 'outputContent' | 'notices'
> & {
  session: Session
  workflows: ReturnType<typeof useWorkbenchWorkflows>
  editorWorkspace: Accessor<EditorWorkspace | null>
  savedPlan: WorkbenchRestorePlan | null
  safely(operation: () => unknown): void
}

const IDLE_RESTORE: WorkbenchRestoreSnapshot = { phase: 'idle', project: null }
/** Layout changes settle in bursts (tab drags, splits); persist the placeholder once they stop. */
const RESTORE_PLAN_SAVE_DELAY_MS = 400

/**
 * What the shell shows, read from the session with getters. There is a memo only for what takes
 * work or makes a new object, so moving the caret reaches the caret position and nothing else.
 */
export function createSessionState(context: ShellModels): WorkbenchState {
  const { session, commandBar, explorer, workflows, panels, editorWorkspace, savedPlan, safely } =
    context
  const { shell, library, layout, editor, status, output } = session
  const { sidebarLayout } = layout
  // Without a memo, because a renamed project is still the same object.
  const project = () => library.workspace.project()
  const projectInfo = createMemo(() => {
    const current = project()
    return current
      ? { id: current.id, name: current.name, icon: library.icons()[current.id] }
      : null
  })
  // The initial workspace restore is the only restore the shell renders in place;
  // later project switches keep their own loading states.
  const restorePhase = createMemo(() => shell.restorePhase())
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
  /** Sidebars keep their place while their project opens, so that the editor stays where it is. */
  const restoringPane = (region: ShellRegionId) =>
    restoringPlan() && !project() && !layout.mobileViewport()
      ? shell.panels.regionPanes()[region]
      : null
  const placeholder = createMemo(() => {
    const plan = restoringPlan()
    return planHasTabs(plan) ? restoringEditor(plan!) : null
  })
  // Saved tabs stand in until the restored (or a user-opened) layout has tabs of its own.
  const editorState = createMemo(() => {
    const saved = placeholder()
    const live = editorWorkspace()
    return saved && !editorHasTabs(live) ? saved : live
  })
  const recentProjects = createMemo(() =>
    [...library.workspace.catalogProjects()]
      .filter(item => item.id !== project()?.id && item.valid !== false)
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
      .slice(0, 6)
      .map(({ id, name }) => ({ id, name, icon: library.icons()[id] }))
  )
  const { registry } = shell.appActions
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
            onAction: action => safely(() => shell.appActions.run(action.id))
          })
        )
      }
    }))
  )
  const navigation: WorkbenchState['navigation'] = {
    get railSide() {
      return shell.panels.primarySide()
    },
    get activePanel() {
      return shell.panels.activePanel()
    },
    get primary() {
      return session.navigation.sidebarPrimaryItems()
    },
    get footer() {
      return session.navigation.sidebarFooterItems()
    },
    get mobile() {
      return session.navigation.mobileTabItems()
    },
    regions: {
      get left() {
        return sidebarLayout.desktopSidebarPaneId() ?? restoringPane('left')
      },
      get right() {
        return sidebarLayout.desktopSecondaryPaneId() ?? restoringPane('right')
      }
    },
    get mobilePane() {
      return sidebarLayout.mobileSidebarPaneId()
    },
    get mobileViewport() {
      return layout.mobileViewport()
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
    return {
      quickOpen: keys('work.commandBar'),
      build: keys('work.build'),
      newFile: keys('file.newFile')
    }
  })
  const windowStyle = createMemo(() => {
    const style: Record<string, string | number> = {}
    for (const [name, value] of Object.entries(layout.windowChromeStyle()))
      if (value !== undefined) style[name] = value
    return style
  })
  const { language } = editor
  const buildState = output.build.state
  const pendingChord = createMemo(() => {
    const stroke = session.pendingChord()
    return stroke ? displayKeybindParts(stroke, isMacPlatform()) : null
  })
  const state: WorkbenchState = {
    get restore() {
      return restore()
    },
    get hasEditor() {
      return shell.hasEditor()
    },
    get hasProject() {
      return shell.hasProject()
    },
    get project() {
      return projectInfo()
    },
    get recentProjects() {
      return recentProjects()
    },
    get shortcuts() {
      return shortcuts()
    },
    get dirtyCount() {
      return shell.dirtyCount()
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
    commandBar,
    sidebar: session.sidebar.host,
    get workflows() {
      return workflows.requests()
    },
    explorer,
    panels,
    outputContent: context.outputContent,
    get editor() {
      return editorState()
    },
    get menus() {
      return menus()
    },
    get libraryVisible() {
      return library.visible()
    },
    output: {
      get open() {
        return output.panel.open()
      },
      get activeTab() {
        return output.panel.activeTab()
      },
      get tabs() {
        return output.tabs()
      },
      get size() {
        return output.panel.size()
      },
      get maximized() {
        return output.maximized()
      }
    },
    status: {
      get cursor() {
        return status.cursor
      },
      get problems() {
        return session.problemCounts()
      },
      get languageStatus() {
        return language.status()
      },
      get languageBusy() {
        return language.busy()
      },
      get languageError() {
        return language.error()
      },
      get indexing() {
        return language.indexing()
      },
      get branch() {
        return session.gitStatus()?.branch ?? null
      },
      get gitChanges() {
        return session.gitStatus()?.entries.length ?? 0
      },
      get hints() {
        return status.hints()
      }
    },
    build: {
      get elapsedMs() {
        return output.build.elapsedMs()
      },
      get busy() {
        return ['saving', 'building'].includes(buildState().phase)
      },
      get phase() {
        return buildState().phase
      },
      get profile() {
        return library.workspace.buildProfile()
      },
      get tested() {
        return output.build.tested()?.title ?? null
      },
      get watching() {
        return output.build.watchEnabled()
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
      get finishedAt() {
        return buildState().finishedAt
      }
    },
    get connectMinecraft() {
      return session.liveReload.attention()
    },
    get canLeaveWorld() {
      return session.liveReload.canLeaveWorld()
    },
    get pendingChord() {
      return pendingChord()
    },
    get notices() {
      return context.notices
    }
  }
  /** The project whose layout the user sees. A switch shows the new one before its own tabs restore. */
  const settledProject = createMemo(() => {
    const isSettled = !library.workspace.loading() && (library.recovery?.ready() ?? true)
    return restorePhase() === 'idle' && isSettled ? projectInfo() : null
  })
  const whileSettled =
    <Part>(read: (project: { id: string; name: string }, editor: EditorWorkspace | null) => Part) =>
    () => {
      const project = settledProject()
      return project && read(project, editorWorkspace())
    }
  persist(whileSettled(restoreLayoutOf), saveRestoreLayout)
  persist(whileSettled(restoreSelectionOf), saveRestoreSelection)
  return state
}

/** Keeps a part of the restoring placeholder in step with what the user last saw. */
function persist<Part>(read: Accessor<Part | null>, save: (part: Part) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  createEffect(read, part => {
    clearTimeout(timer)
    if (part) timer = setTimeout(() => save(part), RESTORE_PLAN_SAVE_DELAY_MS)
  })
}
