import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vite-plus/test'
import {
  createShellLayout,
  hideRegion,
  hideView,
  isViewVisible,
  moveView,
  regionOf,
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

function visibleViews(layout: ReturnType<typeof createShellLayout<View>>) {
  return { left: layout.left.active, right: layout.right.active }
}

describe('shell layout', () => {
  it('docks views in their default regions with every island hidden', () => {
    const layout = createShellLayout(VIEWS)
    expect(layout.left.views).toEqual(['explorer', 'search'])
    expect(layout.right.views).toEqual(['agent'])
    expect(visibleViews(layout)).toEqual({ left: null, right: null })
  })

  it('shows one view per region and keeps both islands independent', () => {
    let layout = showView(createShellLayout(VIEWS), 'explorer')
    layout = showView(layout, 'agent')
    expect(visibleViews(layout)).toEqual({ left: 'explorer', right: 'agent' })

    layout = showView(layout, 'search')
    expect(visibleViews(layout)).toEqual({ left: 'search', right: 'agent' })
  })

  it('hides and shows a docked view', () => {
    let layout = showView(createShellLayout(VIEWS), 'explorer')
    layout = hideView(layout, 'explorer')
    expect(isViewVisible(layout, 'explorer')).toBe(false)
    layout = showView(layout, 'explorer')
    expect(isViewVisible(layout, 'explorer')).toBe(true)
  })

  it('moves a visible view to the other island and keeps it visible', () => {
    let layout = showView(createShellLayout(VIEWS), 'search')
    layout = moveView(layout, 'search', 'right', 0)
    expect(regionOf(layout, 'search')).toBe('right')
    expect(layout.right.views).toEqual(['search', 'agent'])
    expect(visibleViews(layout)).toEqual({ left: null, right: 'search' })
  })

  it('moves a hidden view without opening either island', () => {
    const layout = moveView(createShellLayout(VIEWS), 'agent', 'left')
    expect(layout.left.views).toEqual(['explorer', 'search', 'agent'])
    expect(visibleViews(layout)).toEqual({ left: null, right: null })
  })

  it('keeps the last hidden pane when reordering inside its region', () => {
    let layout = showView(createShellLayout(VIEWS), 'search')
    layout = hideRegion(layout, 'left')
    layout = moveView(layout, 'search', 'left', 0)
    expect(layout.left.views).toEqual(['search', 'explorer'])
    expect(layout.left.active).toBeNull()
    expect(layout.left.last).toBe('search')
  })

  it('round-trips through storage', () => {
    let layout = moveView(showView(createShellLayout(VIEWS), 'agent'), 'search', 'right')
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
    const defaults = createShellLayout(VIEWS)
    expect(restoreShellLayout('{', VIEWS)).toEqual(defaults)
    expect(restoreShellLayout('{"version":99}', VIEWS)).toEqual(defaults)
    expect(restoreShellLayout(null, VIEWS)).toEqual(defaults)
  })

  it('stays independent of Vue and runtime implementations', () => {
    const source = readFileSync(new URL('./shellLayout.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(
      /from\s+['"](?:vue|@vue\/[^'"]+|@tauri-apps\/[^'"]+|@salpland\/[^'"]+)['"]/
    )
  })
})
