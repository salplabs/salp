import { createEffect, createMemo, getOwner, onCleanup } from '@solidjs/signals'
import { Cell } from '~/shared/cell'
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

type ShellPanelsStorage = {
  read: () => string | null
  write: (value: string) => void
}

/**
 * Shell view state: the mobile content panel plus the island layout, i.e.
 * which pane each sidebar region docks and shows. The layout is persisted so
 * moved panes and an open right island survive reloads.
 */
export function useShellPanels(
  options: { storage?: ShellPanelsStorage | null; primarySide?: () => ShellRegionId } = {}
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
  const panel = new Cell<ContentPanelId>('library')
  const projectLayout = new Cell(restoreShellLayout(savedLayout, defaultViews))
  projectLayout.onChange = next => options.storage?.write(serializeShellLayout(next))
  const hiddenForLibrary = new Cell(false)
  const hideBoth = (value: typeof projectLayout.now) =>
    hideRegion(hideRegion(value, 'left'), 'right')
  const layout = createMemo(() =>
    hiddenForLibrary.value ? hideBoth(projectLayout.value) : projectLayout.value
  )
  createEffect(primarySide, side => {
    if (side === previousSide) return
    previousSide = side
    projectLayout.set({ left: projectLayout.now.right, right: projectLayout.now.left })
  })
  if (getOwner())
    onCleanup(
      onSidebarPanesChanged(() => {
        const retained = (['left', 'right'] as const).flatMap(region =>
          projectLayout.now[region].views.map(id => ({ id, defaultRegion: region }))
        )
        const known = new Set(retained.map(view => view.id))
        const added = IDE_SHELL_VIEWS.filter(view => !known.has(view.id)).map(defaultView)
        let next = restoreShellLayout(serializeShellLayout(projectLayout.now), [
          ...retained,
          ...added
        ])
        for (const region of ['left', 'right'] as const) {
          const active = next[region].active
          if (active && !isSidebarPaneId(active)) next = hideRegion(next, region)
        }
        projectLayout.set(next)
        if (panel.now.startsWith('extension.') && !isSidebarPaneId(panel.now)) panel.set('editor')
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
  function showSidebar(id: SidebarPaneId) {
    if (!isSidebarPaneId(id)) return
    hiddenForLibrary.set(false)
    projectLayout.set(showView(projectLayout.now, id))
    panel.set(id)
  }
  function hideSidebar(id?: SidebarPaneId) {
    if (
      id
        ? panel.now === id
        : isSidebarPaneId(panel.now) && isViewVisible(projectLayout.now, panel.now)
    )
      panel.set('editor')
    projectLayout.set(id ? hideView(projectLayout.now, id) : hideBoth(projectLayout.now))
  }
  function regionReopenPane(region: ShellRegionId): SidebarPaneId | null {
    const state = projectLayout.now[region]
    return state.last && state.views.includes(state.last) && isSidebarPaneId(state.last)
      ? state.last
      : (state.views.find(isSidebarPaneId) ?? null)
  }
  function movePane(id: SidebarPaneId, region: ShellRegionId, index?: number) {
    projectLayout.set(moveView(projectLayout.now, id, region, index))
  }
  function hideSidebarForLibrary() {
    if (isSidebarPaneId(panel.now) && isViewVisible(projectLayout.now, panel.now))
      panel.set('editor')
    hiddenForLibrary.set(true)
  }
  function onProjectOpened() {
    hiddenForLibrary.set(false)
    if (!initialized) showSidebar('explorer')
    initialized = true
    panel.set('editor')
  }
  return {
    primarySide,
    activePanel: () => panel.value,
    layout,
    regionPanes,
    regionViews,
    isPaneVisible: (id: SidebarPaneId) => isViewVisible(layout(), id),
    paneRegion: (id: SidebarPaneId): ShellRegionId => regionOf(projectLayout.now, id) ?? 'left',
    regionReopenPane,
    showPanel: (id: ContentPanelId) => panel.set(id),
    showSidebar,
    hideSidebar,
    hideSidebarForLibrary,
    movePane,
    onProjectOpened,
    onProjectClosed: () => panel.set('library')
  }
}
