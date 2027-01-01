import {
  createEffect,
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner
} from '@solidjs/signals'
import {
  hideRegion,
  hideView,
  isViewVisible,
  moveView,
  regionOf,
  restoreShellLayout,
  serializeShellLayout,
  showView,
  type ShellRegionId
} from '@salplabs/ide-core/layout'
import {
  IDE_SHELL_VIEWS,
  isSidebarPaneId,
  onSidebarPanesChanged,
  type SidebarPaneId
} from './sidebar/sidebarPanes'

/** Main content views (library hub, editor, build console, or a mobile sidebar pane). */
export type ContentPanelId = 'library' | 'editor' | 'build' | SidebarPaneId

type IdePanelsStorage = {
  read: () => string | null
  write: (value: string) => void
}

/**
 * Shell view state: the mobile content panel plus the island layout, i.e.
 * which pane each sidebar region docks and shows. The layout is persisted so
 * moved panes and an open right island survive reloads.
 */
export function useIdePanels(
  options: { storage?: IdePanelsStorage | null; primarySide?: () => ShellRegionId } = {}
) {
  const primarySide = createMemo(() => options.primarySide?.() ?? 'left')
  let previousSide = options.primarySide?.() ?? 'left'
  const defaultView = (view: (typeof IDE_SHELL_VIEWS)[number]) => ({
    ...view,
    defaultRegion:
      previousSide === 'left'
        ? view.defaultRegion
        : view.defaultRegion === 'right'
          ? ('left' as const)
          : ('right' as const)
  })
  const defaultViews = IDE_SHELL_VIEWS.map(defaultView)
  const savedLayout = options.storage?.read()
  let initialized = false
  try {
    const saved = savedLayout ? JSON.parse(savedLayout) : null
    initialized = !!saved && Array.isArray(saved.left?.views) && Array.isArray(saved.right?.views)
  } catch {
    /* Invalid persisted layout uses first-project defaults. */
  }
  const current = {
    activePanel: 'library' as ContentPanelId,
    layout: restoreShellLayout(savedLayout, defaultViews)
  }
  let layoutBeforeLibrary: typeof current.layout | null = null
  const [read, publish] = createSignal({ ...current })
  function commit() {
    options.storage?.write(serializeShellLayout(current.layout))
    runWithOwner(null, () => publish({ ...current }))
  }
  const layout = createMemo(() => read().layout)
  const activePanel = createMemo(() => read().activePanel)
  createEffect(primarySide, side => {
    if (side === previousSide) return
    previousSide = side
    current.layout = { ...current.layout, left: current.layout.right, right: current.layout.left }
    commit()
  })
  if (getOwner())
    onCleanup(
      onSidebarPanesChanged(() => {
        const retained = (['left', 'right'] as const).flatMap(region =>
          current.layout[region].views.map(id => ({ id, defaultRegion: region }))
        )
        const known = new Set(retained.map(view => view.id))
        const added = IDE_SHELL_VIEWS.filter(view => !known.has(view.id)).map(defaultView)
        let next = restoreShellLayout(serializeShellLayout(current.layout), [...retained, ...added])
        for (const region of ['left', 'right'] as const) {
          const active = next[region].active
          if (active && !isSidebarPaneId(active)) next = hideRegion(next, region)
        }
        current.layout = next
        if (current.activePanel.startsWith('extension.') && !isSidebarPaneId(current.activePanel))
          current.activePanel = 'editor'
        commit()
      })
    )
  const regionPanes = createMemo<Record<ShellRegionId, SidebarPaneId | null>>(() => ({
    left: layout().left.active,
    right: layout().right.active
  }))
  const samePanes = (a: readonly SidebarPaneId[], b: readonly SidebarPaneId[]) =>
    a.length === b.length && a.every((id, index) => id === b[index])
  // Showing or hiding a pane makes a new layout with the same panes in the same places.
  const regionViews = createMemo<Record<ShellRegionId, readonly SidebarPaneId[]>>(
    () => ({
      left: layout().left.views.filter(isSidebarPaneId),
      right: layout().right.views.filter(isSidebarPaneId)
    }),
    { equals: (a, b) => samePanes(a.left, b.left) && samePanes(a.right, b.right) }
  )
  function showPanel(id: ContentPanelId) {
    current.activePanel = id
    commit()
  }
  function showSidebar(id: SidebarPaneId) {
    if (!isSidebarPaneId(id)) return
    current.layout = showView(current.layout, id)
    showPanel(id)
  }
  function hideSidebar(id?: SidebarPaneId) {
    const hidden = id
      ? [id]
      : [current.layout.left.active, current.layout.right.active].filter(pane => pane !== null)
    current.layout = id
      ? hideView(current.layout, id)
      : hideRegion(hideRegion(current.layout, 'left'), 'right')
    if (hidden.some(pane => pane === current.activePanel)) current.activePanel = 'editor'
    commit()
  }
  function regionReopenPane(region: ShellRegionId): SidebarPaneId | null {
    const state = current.layout[region]
    return state.last && state.views.includes(state.last) && isSidebarPaneId(state.last)
      ? state.last
      : (state.views.find(isSidebarPaneId) ?? null)
  }
  function movePane(id: SidebarPaneId, region: ShellRegionId, index?: number) {
    current.layout = moveView(current.layout, id, region, index)
    commit()
  }
  function hideSidebarForLibrary() {
    if (current.layout.left.active !== null || current.layout.right.active !== null)
      layoutBeforeLibrary = current.layout
    hideSidebar()
  }
  function onProjectOpened() {
    if (layoutBeforeLibrary) {
      current.layout = layoutBeforeLibrary
      layoutBeforeLibrary = null
      commit()
    } else if (!initialized) showSidebar('explorer')
    initialized = true
    showPanel('editor')
  }
  function onProjectClosed() {
    showPanel('library')
  }
  return {
    primarySide,
    activePanel,
    layout,
    regionPanes,
    regionViews,
    snapshot: () => ({ ...current }),
    isPaneVisible: (id: SidebarPaneId) => isViewVisible(layout(), id),
    paneRegion: (id: SidebarPaneId): ShellRegionId => regionOf(current.layout, id) ?? 'left',
    regionReopenPane,
    showPanel,
    showSidebar,
    hideSidebar,
    hideSidebarForLibrary,
    movePane,
    onProjectOpened,
    onProjectClosed
  }
}
