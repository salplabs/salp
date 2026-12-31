/** Renderer-neutral panel descriptors and layout transitions shared by hosts. */
export type EditorPanelPlacement = 'left' | 'right' | 'bottom' | 'center' | 'inline'
export type EditorPanelControlLocation = 'activity-rail' | 'tab-action-bar'
export type EditorPanelDescriptor = {
  id: string
  label: string
  icon?: string
  description?: string
  badge?: string | number
  placement: EditorPanelPlacement
  defaultSize: number
  minSize: number
  maxSize: number
  /** Disable dragging for a constrained panel while retaining its saved size. */
  resizable?: boolean
  /** Lower values appear first in the ordered inline desktop layout. */
  desktopOrder?: number
  /** An inline panel that fills the remaining desktop row width. */
  flexible?: boolean
  /** Where the generated panel activation control is rendered. */
  location?: EditorPanelControlLocation
  collapsible?: boolean
  /** Show a panel-header control that closes the panel. */
  closable?: boolean
  exclusiveGroup?: string
  /** A child opens with its parent and closes/collapses when its parent does. */
  parentId?: string
  /** Whether the panel is available in the mobile surface switcher. */
  mobile?: boolean
  /** Lower values are shown first in the mobile switcher. */
  mobileOrder?: number
  /** Panels are open by default unless explicitly set to false. */
  defaultOpen?: boolean
  /** Its content also works while the panel is closed, so it is made with the editor
   * instead of when it first shows. */
  worksClosed?: boolean
  /** Nothing to show yet: the panel starts closed instead of opening onto an empty state,
   * and opens once it gains content unless the reader already chose its visibility. */
  empty?: boolean
  /** Opt out of the generated action bar control (for central preview surfaces). */
  action?: boolean
}
export type EditorPanelLayoutState = {
  sizes: Record<string, number>
  collapsed: Record<string, boolean>
  open: Record<string, boolean>
  activeMobileTab: string | null
}
/** Commands observe the controller's layout; there is no second action-state model. */
export type EditorPanelActionState = EditorPanelLayoutState
export function validateEditorPanels(descriptors: readonly EditorPanelDescriptor[]): void {
  const byId = new Map<string, EditorPanelDescriptor>()
  for (const descriptor of descriptors) {
    if (!descriptor.id || byId.has(descriptor.id))
      throw new Error(`Duplicate or empty panel id: ${descriptor.id}`)
    byId.set(descriptor.id, descriptor)
    const { minSize, maxSize, defaultSize } = descriptor
    if (
      ![minSize, maxSize, defaultSize].every(Number.isFinite) ||
      minSize < 0 ||
      minSize > defaultSize ||
      defaultSize > maxSize
    ) {
      throw new Error(`Invalid size constraints for panel: ${descriptor.id}`)
    }
  }
  for (const descriptor of descriptors) {
    const ancestors = new Set([descriptor.id])
    let parentId = descriptor.parentId
    while (parentId) {
      if (ancestors.has(parentId)) throw new Error(`Panel parent cycle: ${descriptor.id}`)
      ancestors.add(parentId)
      const parent = byId.get(parentId)
      if (!parent) throw new Error(`Unknown panel parent: ${parentId}`)
      parentId = parent.parentId
    }
  }
}
export function editorPanelIsChild(descriptor: EditorPanelDescriptor): boolean {
  return descriptor.parentId !== undefined
}
export function editorPanelCanCollapse(descriptor: EditorPanelDescriptor): boolean {
  return descriptor.collapsible === true && !editorPanelIsChild(descriptor)
}
/** Root panels own the visible toolbar control; child commands remain routable. */
export function editorPanelShowsActionBarControl(descriptor: EditorPanelDescriptor): boolean {
  return (
    descriptor.action !== false &&
    !editorPanelIsChild(descriptor) &&
    (descriptor.location ?? 'tab-action-bar') === 'tab-action-bar'
  )
}
export function editorPanelShowsRailControl(descriptor: EditorPanelDescriptor): boolean {
  return !editorPanelIsChild(descriptor) && descriptor.location === 'activity-rail'
}
/** Fixed-size fill surfaces are resized by their adjacent constrained panels. */
export function editorPanelCanResize(descriptor: EditorPanelDescriptor): boolean {
  return descriptor.resizable !== false && descriptor.maxSize > descriptor.minSize
}
export function clampEditorPanelSize(descriptor: EditorPanelDescriptor, value: number): number {
  const safeValue = Number.isFinite(value) ? value : descriptor.defaultSize
  return Math.round(Math.min(descriptor.maxSize, Math.max(descriptor.minSize, safeValue)))
}
export function createEditorPanelLayoutState(
  descriptors: readonly EditorPanelDescriptor[],
  saved?: Partial<EditorPanelLayoutState> | null
): EditorPanelLayoutState {
  validateEditorPanels(descriptors)
  const sizes: Record<string, number> = {}
  const collapsed: Record<string, boolean> = {}
  const open: Record<string, boolean> = {}
  for (const descriptor of descriptors) {
    sizes[descriptor.id] = clampEditorPanelSize(
      descriptor,
      saved?.sizes?.[descriptor.id] ?? descriptor.defaultSize
    )
    collapsed[descriptor.id] = editorPanelCanCollapse(descriptor)
      ? (saved?.collapsed?.[descriptor.id] ?? false)
      : false
    open[descriptor.id] =
      saved?.open?.[descriptor.id] ?? (descriptor.empty ? false : (descriptor.defaultOpen ?? true))
  }
  // Normalize older or malformed caches through the same exclusivity contract
  // used by interactive panel changes. Descriptor order makes the last saved
  // member the visible one when a cache incorrectly marks several as open.
  const activeExclusivePanel = new Map<string, string>()
  for (const descriptor of descriptors) {
    if (!descriptor.exclusiveGroup || open[descriptor.id] !== true) continue
    const previous = activeExclusivePanel.get(descriptor.exclusiveGroup)
    if (previous) open[previous] = false
    activeExclusivePanel.set(descriptor.exclusiveGroup, descriptor.id)
  }
  for (const descriptor of descriptors) {
    if (descriptor.parentId && saved?.open?.[descriptor.id] === undefined)
      open[descriptor.id] = true
    let parentId = descriptor.parentId
    while (parentId) {
      if (open[parentId] === false) open[descriptor.id] = false
      if (collapsed[parentId] === true) collapsed[descriptor.id] = true
      parentId = descriptors.find(panel => panel.id === parentId)?.parentId
    }
  }
  const mobileDescriptors = descriptors
    .filter(descriptor => descriptor.mobile !== false)
    .sort((a, b) => (a.mobileOrder ?? 0) - (b.mobileOrder ?? 0))
  const activeMobileTab =
    saved?.activeMobileTab &&
    mobileDescriptors.some(descriptor => descriptor.id === saved.activeMobileTab)
      ? saved.activeMobileTab
      : (mobileDescriptors[0]?.id ?? null)
  return { sizes, collapsed, open, activeMobileTab }
}
export function cloneEditorPanelLayoutState(state: EditorPanelLayoutState): EditorPanelLayoutState {
  return {
    sizes: { ...state.sizes },
    collapsed: { ...state.collapsed },
    open: { ...state.open },
    activeMobileTab: state.activeMobileTab
  }
}
export function editorPanelDescriptorsForMobile<T extends EditorPanelDescriptor>(
  descriptors: readonly T[]
): T[] {
  return descriptors
    .filter(descriptor => descriptor.mobile !== false)
    .sort((a, b) => (a.mobileOrder ?? 0) - (b.mobileOrder ?? 0))
}
export function editorPanelDescriptorsForDesktop<T extends EditorPanelDescriptor>(
  descriptors: readonly T[]
): T[] {
  return descriptors
    .map((descriptor, index) => ({ descriptor, index }))
    .filter(({ descriptor }) => descriptor.placement === 'inline')
    .sort((a, b) => (a.descriptor.desktopOrder ?? a.index) - (b.descriptor.desktopOrder ?? b.index))
    .map(({ descriptor }) => descriptor)
}
/**
 * Return the panels that belong in the main horizontal splitter.
 *
 * Inline panels use their explicit desktop order. Other editors use the
 * conventional left / center / right placement order while retaining the
 * declaration order inside each placement.
 */
export function editorPanelDescriptorsForMain<T extends EditorPanelDescriptor>(
  descriptors: readonly T[]
): T[] {
  const mainDescriptors = descriptors.filter(descriptor => descriptor.placement !== 'bottom')
  if (mainDescriptors.every(descriptor => descriptor.placement === 'inline')) {
    return editorPanelDescriptorsForDesktop(mainDescriptors)
  }
  const placementOrder: Record<EditorPanelPlacement, number> = {
    left: 0,
    inline: 0,
    center: 1,
    right: 2,
    bottom: 3
  }
  return mainDescriptors
    .map((descriptor, index) => ({ descriptor, index }))
    .sort((a, b) => {
      const placementDelta =
        placementOrder[a.descriptor.placement] - placementOrder[b.descriptor.placement]
      return placementDelta || a.index - b.index
    })
    .map(({ descriptor }) => descriptor)
}
export function setEditorPanelOpen(
  state: EditorPanelLayoutState,
  descriptors: readonly EditorPanelDescriptor[],
  id: string,
  open: boolean
): void {
  const descriptor = descriptors.find(entry => entry.id === id)
  if (!descriptor) return
  const visited = new Set<string>()
  const closeTree = (panelId: string) => {
    if (visited.has(panelId)) return
    visited.add(panelId)
    state.open[panelId] = false
    for (const child of descriptors) {
      if (child.parentId === panelId) closeTree(child.id)
    }
  }
  const openTree = (panelId: string) => {
    if (visited.has(panelId)) return
    const panel = descriptors.find(entry => entry.id === panelId)
    if (!panel) return
    visited.add(panelId)
    if (panel.parentId) openTree(panel.parentId)
    if (panel.exclusiveGroup) {
      for (const other of descriptors) {
        if (other.id !== panelId && other.exclusiveGroup === panel.exclusiveGroup)
          closeTree(other.id)
      }
    }
    state.open[panelId] = true
    state.collapsed[panelId] = false
    for (const child of descriptors) {
      if (child.parentId === panelId) openTree(child.id)
    }
  }
  if (open) openTree(id)
  else closeTree(id)
}
export function setEditorPanelCollapsed(
  state: EditorPanelLayoutState,
  descriptors: readonly EditorPanelDescriptor[],
  id: string,
  collapsed: boolean
): void {
  const descriptor = descriptors.find(entry => entry.id === id)
  if (!descriptor || !editorPanelCanCollapse(descriptor)) return
  state.collapsed[id] = collapsed
  const collapseChildren = (parentId: string) => {
    for (const child of descriptors) {
      if (child.parentId !== parentId) continue
      state.collapsed[child.id] = collapsed
      collapseChildren(child.id)
    }
  }
  collapseChildren(id)
}
const panelOpenIcons = {
  left: 'i-lucide-panel-left-open',
  right: 'i-lucide-panel-right-open',
  bottom: 'i-lucide-panel-bottom-open'
} as const
export function editorPanelToggleIcon(placement: EditorPanelPlacement, open: boolean): string {
  const edge = placement === 'center' || placement === 'inline' ? 'right' : placement
  return open ? 'i-lucide-x' : panelOpenIcons[edge]
}
export type EditorPanelLayoutSnapshot = {
  descriptors: readonly EditorPanelDescriptor[]
  state: EditorPanelLayoutState
}
export type EditorPanelCommands = {
  activate(id: string): void
  toggle(id: string): void
  setOpen(id: string, open: boolean): void
  setCollapsed(id: string, collapsed: boolean): void
  setSize(id: string, size: number): void
  resetSize(id: string): void
  resizeEnd?(): void
  /** Reports whether the host collapsed panels into the mobile tab bar. */
  setMobile?(mobile: boolean): void
}
