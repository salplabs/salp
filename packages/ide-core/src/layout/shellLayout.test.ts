import { describe, expect, it } from 'vite-plus/test'
import {
  hideRegion,
  hideView,
  isViewVisible,
  moveView,
  regionOf,
  resolveActiveView,
  restoreShellLayout,
  serializeShellLayout,
  showView,
  type ShellViewDescriptor
} from './shellLayout'

type View = 'explorer' | 'search' | 'agent'

const VIEWS: ShellViewDescriptor<View>[] = [
  { id: 'explorer', defaultRegion: 'left' },
  { id: 'search', defaultRegion: 'left' },
  { id: 'agent', defaultRegion: 'right' }
]

function visibleViews(layout: ReturnType<typeof restoreShellLayout<View>>) {
  return { left: layout.left.active, right: layout.right.active }
}

describe('shell layout', () => {
  it('docks views in their default regions with every island hidden', () => {
    const layout = restoreShellLayout(null, VIEWS)
    expect(layout.left.views).toEqual(['explorer', 'search'])
    expect(layout.right.views).toEqual(['agent'])
    expect(visibleViews(layout)).toEqual({ left: null, right: null })
  })

  it('shows one view per region and keeps both islands independent', () => {
    let layout = showView(restoreShellLayout(null, VIEWS), 'explorer')
    layout = showView(layout, 'agent')
    expect(visibleViews(layout)).toEqual({ left: 'explorer', right: 'agent' })

    layout = showView(layout, 'search')
    expect(visibleViews(layout)).toEqual({ left: 'search', right: 'agent' })
  })

  it('hides and shows a docked view', () => {
    let layout = showView(restoreShellLayout(null, VIEWS), 'explorer')
    layout = hideView(layout, 'explorer')
    expect(isViewVisible(layout, 'explorer')).toBe(false)
    layout = showView(layout, 'explorer')
    expect(isViewVisible(layout, 'explorer')).toBe(true)
  })

  it('moves a visible view to the other island and keeps it visible', () => {
    let layout = showView(restoreShellLayout(null, VIEWS), 'search')
    layout = moveView(layout, 'search', 'right', 0)
    expect(regionOf(layout, 'search')).toBe('right')
    expect(layout.right.views).toEqual(['search', 'agent'])
    expect(visibleViews(layout)).toEqual({ left: null, right: 'search' })
  })

  it('moves a hidden view without opening either island', () => {
    const layout = moveView(restoreShellLayout(null, VIEWS), 'agent', 'left')
    expect(layout.left.views).toEqual(['explorer', 'search', 'agent'])
    expect(visibleViews(layout)).toEqual({ left: null, right: null })
  })

  it('keeps the last hidden pane when reordering inside its region', () => {
    let layout = showView(restoreShellLayout(null, VIEWS), 'search')
    layout = hideRegion(layout, 'left')
    layout = moveView(layout, 'search', 'left', 0)
    expect(layout.left.views).toEqual(['search', 'explorer'])
    expect(layout.left.active).toBeNull()
    expect(layout.left.last).toBe('search')
  })

  it('round-trips through storage', () => {
    let layout = moveView(showView(restoreShellLayout(null, VIEWS), 'agent'), 'search', 'right')
    layout = showView(layout, 'explorer')
    expect(restoreShellLayout(serializeShellLayout(layout), VIEWS)).toEqual(layout)
  })

  it('reconciles stored layouts with the views that exist now', () => {
    const stored = JSON.stringify({
      version: 1,
      left: { views: ['agent', 'removed', 'agent'], active: 'removed', last: 'agent' },
      right: { views: ['explorer'], active: 'explorer', last: 'search' }
    })
    const layout = restoreShellLayout(stored, VIEWS)
    expect(layout.left).toEqual({ views: ['agent', 'search'], active: null, last: 'agent' })
    expect(layout.right).toEqual({ views: ['explorer'], active: 'explorer', last: null })
  })

  it('falls back to defaults for corrupt or foreign data', () => {
    const defaults = restoreShellLayout(null, VIEWS)
    expect(restoreShellLayout('{', VIEWS)).toEqual(defaults)
    expect(restoreShellLayout('{"version":99}', VIEWS)).toEqual(defaults)
    expect(restoreShellLayout(null, VIEWS)).toEqual(defaults)
  })

  it('retains unknown views matching the retain predicate while dropping others', () => {
    type ExtView = View | `extension.${string}`
    const stored = JSON.stringify({
      version: 1,
      left: {
        views: ['explorer', 'removed', 'extension.acme.notes', 'extension.acme.notes', 'search'],
        active: 'extension.acme.notes',
        last: 'extension.acme.notes'
      },
      right: {
        views: ['extension.acme.inspector', 'removed-right'],
        active: 'removed-right',
        last: 'extension.acme.inspector'
      }
    })
    const layout = restoreShellLayout<ExtView>(stored, VIEWS, {
      retain: id => id.startsWith('extension.') && id.length > 'extension.'.length
    })
    expect(layout.left).toEqual({
      views: ['explorer', 'extension.acme.notes', 'search'],
      active: 'extension.acme.notes',
      last: 'extension.acme.notes'
    })
    expect(layout.right).toEqual({
      views: ['extension.acme.inspector', 'agent'],
      active: null,
      last: 'extension.acme.inspector'
    })
  })

  it('resolves the active view to the next available view when stored active is unavailable', () => {
    const available = new Set(['explorer', 'search'])
    const isAvailable = (view: string) => available.has(view)
    expect(
      resolveActiveView(
        { views: ['explorer', 'extension.a.b', 'search'], active: 'extension.a.b', last: null },
        isAvailable
      )
    ).toBe('search')
    expect(
      resolveActiveView(
        { views: ['explorer', 'search', 'extension.a.b'], active: 'extension.a.b', last: null },
        isAvailable
      )
    ).toBe('explorer')
    expect(
      resolveActiveView(
        { views: ['extension.a.b'], active: 'extension.a.b', last: null },
        isAvailable
      )
    ).toBeNull()
    expect(
      resolveActiveView(
        { views: ['explorer', 'extension.a.b'], active: null, last: 'explorer' },
        isAvailable
      )
    ).toBeNull()
  })
})
