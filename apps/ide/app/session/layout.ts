import { createMemo, createSignal, onSettled, runWithOwner } from '@solidjs/signals'
import type { useAppPrefs } from '~/settings/useAppPrefs'
import { useShellPanels, type ContentPanelId } from '~/shell/useShellPanels'
import { useSidebarLayout } from '~/shell/sidebar/useSidebarLayout'
import { useBottomPanel } from '~/workbench/output/useBottomPanel'
import type { useAppActions } from '~/shell/actions/useAppActions'
import type { useGitStatus } from '~/workbench/sourceControl/useGitStatus'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'
import { useSidebarRequests, type SidebarRequests } from '~/shell/sidebar/useSidebarRequests'
import { useWindowChrome } from '~/shell/useWindowChrome'
import type { SidebarClipboardTarget } from '~/shell/sidebar/sidebarHost'
import type { GuidedTourId } from '~/shell/tours/guidedTours'
import { outputDescriptors } from '~/workbench/output/bottomPanels'
import { readStored, writeStored, type PersistentStorage } from '~/shared/persistentStorage'
import {
  canOpenSidebarPane,
  sidebarBadges,
  isSidebarPaneId,
  type SidebarPaneId
} from '~/shell/sidebar/sidebarPanes'
import { contentNavigation, navigationActionItem, sidebarNavigationItems } from '~/shell/navigation'
import type { trackFiles } from './files'

type Workspace = ReturnType<typeof useProjectWorkspace>
type Panels = ReturnType<typeof useShellPanels>

function isMobileViewport() {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches
}

export type Layout = ReturnType<typeof createLayout>

export function createLayout(
  workspace: Workspace,
  appPrefs: ReturnType<typeof useAppPrefs>,
  persistentStorage: PersistentStorage | null
) {
  const windowChrome = useWindowChrome({
    native: createMemo(() => workspace.runtimeKind() === 'tauri')
  })
  const windowChromeStyle = windowChrome.style
  const panels = useShellPanels({
    primarySide: () => appPrefs.defaultSidebarSide(),
    storage: persistentStorage
      ? {
          read: () => readStored(persistentStorage, 'salp-ide-shell-layout'),
          write: value => writeStored(persistentStorage, 'salp-ide-shell-layout', value)
        }
      : null
  })
  const [mobileViewport, setMobileViewport] = createSignal(isMobileViewport())
  onSettled(() => {
    const resize = () => setMobileViewport(isMobileViewport())
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  })
  const gitStatusPanelVisible = createMemo(() =>
    mobileViewport()
      ? panels.activePanel() === 'explorer' || panels.activePanel() === 'sourceControl'
      : panels.isPaneVisible('explorer') || panels.isPaneVisible('sourceControl')
  )
  const layout = {
    panels,
    mobileViewport,
    gitStatusPanelVisible,
    windowChromeStyle
  }
  const panelLayout = createPanelLayout(workspace, panels)
  const requests = useSidebarRequests(panelLayout.openSidebarPane)
  const sidebarLayout = createSidebarLayout(layout, panelLayout, workspace.hasProject, requests)
  const dialogs = createLayoutDialogs()
  return { ...layout, panelLayout, requests, sidebarLayout, dialogs }
}

function createPanelLayout(workspace: Workspace, panels: Panels) {
  const bottomPanelDescriptors = createMemo(() => outputDescriptors(workspace))
  /** A maximized panel covers the editor area until it is restored or closed. */
  const [panelMaximized, setPanelMaximized] = createSignal(false)
  const bottomPanel = useBottomPanel(bottomPanelDescriptors)
  const { openSidebarPane, toggleSidebarPane, toggleSidebarRegion } = useSidebarLayout({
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
    showCurrentProject() {
      openSidebarPane('explorer')
      if (!isMobileViewport()) panels.showPanel('editor')
    },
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
  // Undefined closes the window. Null opens it without requesting a specific page.
  const [settingsTarget, setSettingsTarget] = createSignal<string | null | undefined>(undefined)

  // Solid doesn't allow signal writes inside an owned scope, and callers can be effects or
  // components.
  const change = (apply: () => void) => runWithOwner(null, apply)
  const setCommandBarOpen = (value: boolean) => change(() => setBarOpen(value))
  const setCommandBarMode = (value: 'quickOpen' | 'commands') => change(() => setBarMode(value))
  const showSettings = (section: string) => change(() => setSettingsTarget(section))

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
    settingsOpen: () => settingsTarget() !== undefined,
    settingsSection: () => settingsTarget() ?? null,
    showSettings,
    closeSettings: () => change(() => setSettingsTarget(undefined)),
    openCommandBar(mode: 'quickOpen' | 'commands' = 'quickOpen') {
      setCommandBarMode(mode)
      setCommandBarOpen(true)
    },
    openSettings: () => change(() => setSettingsTarget(target => target ?? null)),
    openProfileSettings: () => showSettings('build'),
    openServerSettings: () => showSettings('dedicated-server'),
    startGuidedTour: (id: GuidedTourId) => change(() => setGuidedTour({ id, step: 0 }))
  }
}

function createSidebarLayout(
  layout: { panels: Panels; mobileViewport(): boolean },
  panelLayout: ReturnType<typeof createPanelLayout>,
  hasProject: () => boolean,
  { showPane }: SidebarRequests
) {
  const { panels, mobileViewport } = layout
  const { toggleSidebarPane } = panelLayout
  const desktopSidebarPaneId = createMemo<SidebarPaneId | null>(() =>
    mobileViewport() || !hasProject() ? null : panels.regionPanes().left
  )
  const desktopSecondaryPaneId = createMemo<SidebarPaneId | null>(() =>
    mobileViewport() || !hasProject() ? null : panels.regionPanes().right
  )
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
    focusOrToggleSidebarPane
  }
}

export function createNavigation(options: {
  layout: Layout
  appActions: ReturnType<typeof useAppActions>['appActions']
  actionContext: ReturnType<typeof useAppActions>['actionContext']
  gitStatus: ReturnType<typeof useGitStatus>['gitStatus']
  status: Pick<ReturnType<typeof trackFiles>, 'dirtyCount' | 'hasEditor' | 'shownLooseFiles'>
}) {
  const { appActions, actionContext, gitStatus } = options
  const { dirtyCount, hasEditor, shownLooseFiles } = options.status
  const { panels, mobileViewport } = options.layout
  const { toggleSidebarPane, openSidebarPane, showMobilePanel } = options.layout.panelLayout
  // The rail toggles a pane. A keyboard shortcut first focuses it.
  function toggle(pane: SidebarPaneId) {
    if (mobileViewport() && panels.activePanel() !== pane) openSidebarPane(pane)
    else toggleSidebarPane(pane)
  }
  const sidebarBadge = sidebarBadges(dirtyCount, gitStatus)
  const { library, editor, output } = contentNavigation({
    activePanel: panels.activePanel,
    hasEditor,
    select: showMobilePanel
  })
  const showsLooseFiles = createMemo(() => shownLooseFiles().size > 0)
  // Each item updates its own state. The list is only rebuilt when panes are added, removed or
  // moved.
  const sidebarPrimaryItems = createMemo(() => [
    library,
    ...(showsLooseFiles() ? [editor] : []),
    ...sidebarNavigationItems({
      mobile: false,
      context: actionContext(),
      actions: { toggle, isActive: panels.isPaneVisible },
      badge: sidebarBadge,
      regions: panels.regionViews(),
      move: panels.movePane
    })
  ])
  const sidebarFooterItems = createMemo(() => {
    const action = appActions.registry.get('work.settings')
    return action
      ? [navigationActionItem(action, actionContext(), () => void appActions.run(action.id))]
      : []
  })
  const mobileTabItems = createMemo(() => [
    library,
    ...sidebarNavigationItems({
      mobile: true,
      context: actionContext(),
      actions: { toggle, isActive: id => panels.activePanel() === id },
      badge: sidebarBadge
    }),
    editor,
    output
  ])
  return { sidebarPrimaryItems, sidebarFooterItems, mobileTabItems }
}
