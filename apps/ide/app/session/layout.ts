import { createMemo, createSignal, runWithOwner } from '@solidjs/signals'
import type { useIdePrefs } from '~/composables/useIdePrefs'
import { useIdePanels, type ContentPanelId } from '~/composables/useIdePanels'
import { useIdeSidebarLayout } from '~/composables/useIdeSidebarLayout'
import { useBottomPanel } from '~/composables/useBottomPanel'
import type { useIdeAppActions } from '~/composables/useIdeAppActions'
import type { useIdeGitStatus } from '~/composables/useIdeGitStatus'
import type { useProjectWorkspace } from '~/composables/useProjectWorkspace'
import type { SidebarRequests } from '~/composables/useSidebarRequests'
import { useWindowChrome } from '~/composables/useWindowChrome'
import type { SidebarClipboardTarget } from '~/shared/sidebarHost'
import type { GuidedTourId } from '~/shared/guidedTours'
import type { BottomPanelDescriptor } from '~/utils/bottomPanels'
import { readStored, writeStored, type PersistentStorage } from '~/utils/persistentStorage'
import { canOpenSidebarPane, isSidebarPaneId, type SidebarPaneId } from '~/utils/sidebarPanes'
import {
  mobileNavigationItems,
  navigationActionItem,
  sidebarActions,
  sidebarNavigationItems,
  type IdeNavigationItem
} from '~/utils/ideNavigation'
import type { trackFiles } from './files'

type Workspace = ReturnType<typeof useProjectWorkspace>
type Panels = ReturnType<typeof useIdePanels>

export function isMobileViewport() {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches
}

export function createLayout(
  workspace: Workspace,
  idePrefs: ReturnType<typeof useIdePrefs>,
  persistentStorage: PersistentStorage | null
) {
  const windowChrome = useWindowChrome({
    native: createMemo(() => workspace.runtimeKind() === 'tauri')
  })
  const windowChromeStyle = windowChrome.style
  const panels = useIdePanels({
    primarySide: () => idePrefs.defaultSidebarSide(),
    storage: persistentStorage
      ? {
          read: () => readStored(persistentStorage, 'salp-ide-shell-layout'),
          write: value => writeStored(persistentStorage, 'salp-ide-shell-layout', value)
        }
      : null
  })
  const [mobileViewport, setMobileViewport] = createSignal(isMobileViewport())
  const gitStatusPanelVisible = createMemo(() =>
    mobileViewport()
      ? panels.activePanel() === 'explorer' || panels.activePanel() === 'sourceControl'
      : panels.isPaneVisible('explorer') || panels.isPaneVisible('sourceControl')
  )
  return {
    panels,
    mobileViewport,
    gitStatusPanelVisible,
    windowChromeStyle,
    updateMobileViewport: () => setMobileViewport(isMobileViewport())
  }
}

export function createPanelLayout(workspace: Workspace, panels: Panels) {
  // `useBottomPanel` reads this before the build and terminal sessions exist, so badges and status
  // are missing here. `panelTabs` adds them.
  const bottomPanelDescriptors = createMemo<BottomPanelDescriptor[]>(() => [
    { id: 'compiler', label: 'Build', icon: 'i-lucide-hammer' },
    {
      id: 'problems',
      label: 'Problems',
      icon: 'i-lucide-circle-alert',
      available: !!workspace.project()
    },
    {
      id: 'terminal',
      label: 'Terminal',
      icon: 'i-lucide-square-terminal',
      available: workspace.runtimeKind() === 'tauri' && !!workspace.project()
    },
    {
      id: 'language',
      label: 'Language Server',
      icon: 'i-lucide-message-square-code',
      available: !!workspace.project()
    },
    {
      id: 'debugger',
      label: 'Debugger',
      icon: 'i-lucide-bug',
      available: workspace.runtimeKind() === 'tauri' && !!workspace.project()
    },
    {
      id: 'performance',
      label: 'Performance',
      icon: 'i-lucide-activity',
      available: workspace.runtimeKind() === 'tauri' && !!workspace.project()
    },
    {
      id: 'server',
      label: 'Server',
      icon: 'i-lucide-server',
      available: workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    }
  ])
  /** A maximized panel covers the editor area until it is restored or closed. */
  const [panelMaximized, setPanelMaximized] = createSignal(false)
  const bottomPanel = useBottomPanel(bottomPanelDescriptors)
  const { openSidebarPane, toggleSidebarPane, toggleSidebarRegion } = useIdeSidebarLayout({
    panels,
    canOpen: id => canOpenSidebarPane(id, !!workspace.project())
  })

  function showBottomTab(id: string) {
    bottomPanel.selectTab(id)
    if (isMobileViewport()) panels.showPanel('build')
  }
  const openConsole = () => showBottomTab('compiler')
  function toggleConsole() {
    if (isMobileViewport()) {
      if (panels.activePanel() === 'build') {
        panels.showPanel('editor')
        return
      }
      openConsole()
      return
    }

    if (bottomPanel.open()) {
      bottomPanel.collapse()
      setPanelMaximized(false)
      if (panels.activePanel() === 'build') {
        panels.showPanel('editor')
      }
      return
    }
    // Reopen on the last used tab, like VS Code.
    bottomPanel.expand()
  }
  function showMobilePanel(id: ContentPanelId) {
    if (id === 'build') {
      openConsole()
      return
    }
    if (id === 'library') {
      panels.hideSidebarForLibrary()
      panels.showPanel('library')
      return
    }
    if (id === 'editor') {
      panels.showPanel('editor')
      return
    }
    // All other ids are sidebar panes.
    openSidebarPane(id)
  }

  return {
    bottomPanel,
    panelMaximized,
    setPanelMaximized,
    toggleConsole,
    openConsole,
    showLibrary: () => showMobilePanel('library'),
    showMobilePanel,
    showProblems: () => showBottomTab('problems'),
    showServerPanel: () => showBottomTab('server'),
    showLanguageServerLog: () => showBottomTab('language'),
    openSidebarPane,
    toggleSidebarPane,
    toggleSidebarRegion
  }
}

export function createLayoutDialogs() {
  const [commandBarOpen, setBarOpen] = createSignal(false)
  const [commandBarMode, setBarMode] = createSignal<'quickOpen' | 'commands'>('quickOpen')
  const [aboutOpen, setAboutOpen] = createSignal(false)
  const [guidedTour, setGuidedTour] = createSignal<{
    id: GuidedTourId
    step: number
    stepId?: string
  } | null>(null)
  const [settingsOpen, setSettingsOpen] = createSignal(false)
  const [settingsSection, setSettingsSection] = createSignal<string | null>(null)

  // Solid doesn't allow signal writes inside an owned scope, and callers can be effects or
  // components.
  const change = (apply: () => void) => runWithOwner(null, apply)
  const setCommandBarOpen = (value: boolean) => change(() => setBarOpen(value))
  const setCommandBarMode = (value: 'quickOpen' | 'commands') => change(() => setBarMode(value))
  const showSettings = (section: string) =>
    change(() => {
      setSettingsSection(section)
      setSettingsOpen(true)
    })

  return {
    commandBarOpen,
    commandBarMode,
    setCommandBarOpen,
    setCommandBarMode,
    aboutOpen,
    setAboutOpen,
    closeAbout: () => change(() => setAboutOpen(false)),
    guidedTour,
    setGuidedTour: (value: ReturnType<typeof guidedTour>) =>
      change(() => setGuidedTour(() => value)),
    settingsOpen,
    settingsSection,
    showSettings,
    closeSettings: () =>
      change(() => {
        setSettingsOpen(false)
        setSettingsSection(null)
      }),
    openCommandBar(mode: 'quickOpen' | 'commands' = 'quickOpen') {
      setCommandBarMode(mode)
      setCommandBarOpen(true)
    },
    openSettings: () => change(() => setSettingsOpen(true)),
    openProfileSettings: () => showSettings('build'),
    openServerSettings: () => showSettings('dedicated-server'),
    startGuidedTour: (id: GuidedTourId) => change(() => setGuidedTour({ id, step: 0 }))
  }
}

export function createSidebarLayout(
  layout: ReturnType<typeof createLayout>,
  panelLayout: ReturnType<typeof createPanelLayout>,
  hasProject: () => boolean,
  { showPane }: SidebarRequests
) {
  const { panels, mobileViewport } = layout
  const { toggleSidebarRegion, toggleSidebarPane } = panelLayout
  const desktopSidebarPaneId = createMemo<SidebarPaneId | null>(() =>
    mobileViewport() || !hasProject() ? null : panels.regionPanes().left
  )
  const desktopSecondaryPaneId = createMemo<SidebarPaneId | null>(() =>
    mobileViewport() || !hasProject() ? null : panels.regionPanes().right
  )
  const toggleSidebar = () => toggleSidebarRegion('left')
  const toggleSecondarySidebar = () => toggleSidebarRegion('right')
  const mobileSidebarPaneId = createMemo<SidebarPaneId | null>(() => {
    const id = panels.activePanel()
    return isSidebarPaneId(id) ? id : null
  })
  function sidebarHasFocus(id: SidebarPaneId) {
    if (typeof document === 'undefined') return false
    return (
      document.activeElement
        ?.closest('[data-salp-sidebar]')
        ?.getAttribute('data-salp-sidebar-pane') === id
    )
  }
  /** For keyboard shortcuts. Focuses the pane, or hides it if it already has focus. */
  function focusOrToggleSidebarPane(id: SidebarPaneId) {
    if (panels.isPaneVisible(id) && sidebarHasFocus(id)) {
      toggleSidebarPane(id)
      return
    }
    showPane(id)
  }
  const [clipboardTarget, setClipboardTarget] = createSignal<SidebarClipboardTarget | null>(null, {
    // Menus only need to know what is available. Commands read the current rows when they run.
    equals: (previous, next) =>
      previous?.canCopy === next?.canCopy && previous?.canPaste === next?.canPaste
  })
  // A hidden Explorer stays mounted and loses focus without an event, so it doesn't reset
  // `clipboardTarget`.
  const explorerShown = () =>
    mobileViewport()
      ? mobileSidebarPaneId() === 'explorer'
      : desktopSidebarPaneId() === 'explorer' || desktopSecondaryPaneId() === 'explorer'
  return {
    desktopSidebarPaneId,
    desktopSecondaryPaneId,
    mobileSidebarPaneId,
    /** What the focused Explorer can copy and paste. */
    clipboardTarget: () => (explorerShown() ? clipboardTarget() : null),
    setClipboardTarget: (target: SidebarClipboardTarget | null) => setClipboardTarget(() => target),
    toggleSidebar,
    toggleSecondarySidebar,
    focusOrToggleSidebarPane
  }
}

export function createNavigation(options: {
  layout: ReturnType<typeof createLayout>
  panelLayout: ReturnType<typeof createPanelLayout>
  ideActions: ReturnType<typeof useIdeAppActions>['ideActions']
  actionContext: ReturnType<typeof useIdeAppActions>['actionContext']
  gitStatus: ReturnType<typeof useIdeGitStatus>['gitStatus']
  status: Pick<ReturnType<typeof trackFiles>, 'dirtyCount' | 'hasEditor' | 'shownLooseFiles'>
}) {
  const { ideActions, actionContext, gitStatus } = options
  const { dirtyCount, hasEditor, shownLooseFiles } = options.status
  const { panels, mobileViewport } = options.layout
  const { toggleSidebarPane, openSidebarPane, showMobilePanel } = options.panelLayout
  const navigationActions = (mobile = false) =>
    sidebarActions({
      toggle: toggleSidebarPane,
      isActive: id => (mobile ? panels.activePanel() === id : panels.isPaneVisible(id))
    })
  const runNavigationAction = (id: string) => {
    // Clicks in the activity bar toggle the pane, like in VS Code. Keyboard shortcuts focus it
    // instead (see `focusOrToggleSidebarPane`).
    const pane = id.startsWith('work.') ? id.slice(5) : ''
    if (isSidebarPaneId(pane)) {
      if (mobileViewport() && panels.activePanel() !== pane) openSidebarPane(pane)
      else toggleSidebarPane(pane)
      return
    }
    void ideActions.run(id)
  }
  const sidebarBadge = (id: SidebarPaneId) => {
    if (id === 'explorer') return dirtyCount()
    const git = id === 'sourceControl' ? gitStatus() : undefined
    return git?.supported ? git.entries.length : 0
  }
  const libraryNavigationItem: IdeNavigationItem = {
    id: 'library',
    label: 'Library',
    icon: 'i-lucide-library',
    disabled: false,
    get active() {
      return panels.activePanel() === 'library' || !hasEditor()
    },
    onSelect: () => showMobilePanel('library')
  }
  const editorNavigationItem: IdeNavigationItem = {
    id: 'editor',
    label: 'Editor',
    icon: 'i-lucide-file-code',
    get active() {
      return panels.activePanel() === 'editor'
    },
    disabled: false,
    onSelect: () => showMobilePanel('editor')
  }
  const showsLooseFiles = createMemo(() => shownLooseFiles().size > 0)
  // Each item updates its own state. The list is only rebuilt when panes are added, removed or
  // moved.
  const sidebarPrimaryItems = createMemo(() => [
    libraryNavigationItem,
    ...(showsLooseFiles() ? [editorNavigationItem] : []),
    ...sidebarNavigationItems({
      mobile: false,
      context: actionContext(),
      actions: navigationActions(),
      run: runNavigationAction,
      badge: sidebarBadge,
      regions: panels.regionViews(),
      move: panels.movePane
    })
  ])
  const sidebarFooterItems = createMemo(() =>
    ['work.settings'].flatMap(id => {
      const action = ideActions.registry.get(id)
      return action ? [navigationActionItem(action, actionContext(), runNavigationAction)] : []
    })
  )
  const mobileTabItems = createMemo(() =>
    mobileNavigationItems({
      sidebars: sidebarNavigationItems({
        mobile: true,
        context: actionContext(),
        actions: navigationActions(true),
        run: runNavigationAction,
        badge: sidebarBadge
      }),
      activePanel: panels.activePanel,
      hasEditor,
      select: showMobilePanel
    })
  )
  return { sidebarPrimaryItems, sidebarFooterItems, mobileTabItems }
}
