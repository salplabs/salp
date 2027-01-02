/**
 * Framework-free model of where workbench views live in the shell.
 *
 * The shell has a left and a right island region. Each region docks an ordered
 * list of views and shows at most one of them; `last` remembers what to reopen
 * when the region is toggled back on. Every operation returns a new layout so
 * hosts can keep it in any reactive store and persist it as JSON.
 */

export type ShellRegionId = 'left' | 'right'

const SHELL_REGIONS: readonly ShellRegionId[] = ['left', 'right']

type ShellRegionState<V extends string> = {
  /** Views docked in this region, in rail order. */
  readonly views: readonly V[]
  /** View shown in the island, or null while the island is hidden. */
  readonly active: V | null
  /** Most recently shown view, reopened when the region is toggled on. */
  readonly last: V | null
}

type ShellLayout<V extends string> = Readonly<Record<ShellRegionId, ShellRegionState<V>>>

export type ShellViewDescriptor<V extends string> = {
  id: V
  defaultRegion: ShellRegionId
}

export type RestoreShellLayoutOptions = {
  /** Retain persisted ids that are not registered yet (e.g. deferred extension panes). */
  retain?: (id: string) => boolean
}

const STORAGE_VERSION = 1

function emptyRegion<V extends string>(): ShellRegionState<V> {
  return { views: [], active: null, last: null }
}

function withRegion<V extends string>(
  layout: ShellLayout<V>,
  region: ShellRegionId,
  next: ShellRegionState<V>
): ShellLayout<V> {
  return { ...layout, [region]: next }
}

function createShellLayout<V extends string>(
  views: readonly ShellViewDescriptor<V>[]
): ShellLayout<V> {
  const layout: Record<ShellRegionId, ShellRegionState<V>> = {
    left: emptyRegion(),
    right: emptyRegion()
  }
  for (const view of views) {
    const region = layout[view.defaultRegion]
    if (!region.views.includes(view.id)) {
      layout[view.defaultRegion] = { ...region, views: [...region.views, view.id] }
    }
  }
  return layout
}

export function regionOf<V extends string>(layout: ShellLayout<V>, view: V): ShellRegionId | null {
  return SHELL_REGIONS.find(region => layout[region].views.includes(view)) ?? null
}

export function isViewVisible<V extends string>(layout: ShellLayout<V>, view: V): boolean {
  return SHELL_REGIONS.some(region => layout[region].active === view)
}

/**
 * The view to display for a region: its stored active view when available,
 * otherwise the next available view in rail order, or null if the region is
 * hidden or has no available views.
 */
export function resolveActiveView<V extends string>(
  state: ShellRegionState<V>,
  isAvailable: (view: V) => boolean
): V | null {
  if (!state.active) return null
  if (isAvailable(state.active)) return state.active
  const { views } = state
  const start = Math.max(0, views.indexOf(state.active))
  for (let offset = 1; offset <= views.length; offset++) {
    const candidate = views[(start + offset) % views.length]
    if (candidate !== undefined && isAvailable(candidate)) return candidate
  }
  return null
}

/** Show a view in the region it is docked in, replacing that region's active view. */
export function showView<V extends string>(layout: ShellLayout<V>, view: V): ShellLayout<V> {
  const region = regionOf(layout, view)
  if (!region || layout[region].active === view) return layout
  return withRegion(layout, region, { ...layout[region], active: view, last: view })
}

export function hideView<V extends string>(layout: ShellLayout<V>, view: V): ShellLayout<V> {
  const region = regionOf(layout, view)
  if (!region || layout[region].active !== view) return layout
  return withRegion(layout, region, { ...layout[region], active: null })
}

export function hideRegion<V extends string>(
  layout: ShellLayout<V>,
  region: ShellRegionId
): ShellLayout<V> {
  if (!layout[region].active) return layout
  return withRegion(layout, region, { ...layout[region], active: null })
}

/**
 * Dock a view in another region (or reorder it within its own). A visible
 * view stays visible in its new island; its old island hides.
 */
export function moveView<V extends string>(
  layout: ShellLayout<V>,
  view: V,
  target: ShellRegionId,
  index?: number
): ShellLayout<V> {
  const source = regionOf(layout, view)
  if (!source) return layout
  if (source === target) {
    const state = layout[source]
    const views = state.views.filter(id => id !== view)
    const at = index === undefined ? views.length : Math.max(0, Math.min(index, views.length))
    views.splice(at, 0, view)
    return withRegion(layout, source, { ...state, views })
  }
  const wasVisible = layout[source].active === view
  const sourceState = layout[source]
  let next = withRegion(layout, source, {
    views: sourceState.views.filter(id => id !== view),
    active: sourceState.active === view ? null : sourceState.active,
    last: sourceState.last === view ? null : sourceState.last
  })
  const targetViews = [...next[target].views]
  const at =
    index === undefined ? targetViews.length : Math.max(0, Math.min(index, targetViews.length))
  targetViews.splice(at, 0, view)
  next = withRegion(next, target, { ...next[target], views: targetViews })
  return wasVisible ? showView(next, view) : next
}

export function serializeShellLayout<V extends string>(layout: ShellLayout<V>): string {
  return JSON.stringify({ version: STORAGE_VERSION, left: layout.left, right: layout.right })
}

/**
 * Restore a persisted layout against the views that exist now: unknown views
 * are dropped unless `options.retain` accepts them, new views join their
 * default region, and stale active/last pointers are cleared. Corrupt input
 * yields the default layout.
 */
export function restoreShellLayout<V extends string>(
  raw: string | null | undefined,
  views: readonly ShellViewDescriptor<V>[],
  options?: RestoreShellLayoutOptions
): ShellLayout<V> {
  const defaults = createShellLayout(views)
  if (!raw) return defaults
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return defaults
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (parsed as { version?: unknown }).version !== STORAGE_VERSION
  ) {
    return defaults
  }
  const known = new Set(views.map(view => view.id))
  const retain = options?.retain
  const placed = new Set<V>()
  const layout: Record<ShellRegionId, ShellRegionState<V>> = {
    left: emptyRegion(),
    right: emptyRegion()
  }
  for (const region of SHELL_REGIONS) {
    const stored = (parsed as Record<string, unknown>)[region] as
      | Partial<Record<keyof ShellRegionState<V>, unknown>>
      | undefined
    const ids = Array.isArray(stored?.views) ? stored.views : []
    const regionViews: V[] = []
    for (const id of ids) {
      if (typeof id !== 'string' || (!known.has(id as V) && !retain?.(id)) || placed.has(id as V))
        continue
      placed.add(id as V)
      regionViews.push(id as V)
    }
    const pick = (value: unknown) =>
      typeof value === 'string' && regionViews.includes(value as V) ? (value as V) : null
    layout[region] = { views: regionViews, active: pick(stored?.active), last: pick(stored?.last) }
  }
  for (const view of views) {
    if (placed.has(view.id)) continue
    const region = layout[view.defaultRegion]
    layout[view.defaultRegion] = { ...region, views: [...region.views, view.id] }
  }
  return layout
}
