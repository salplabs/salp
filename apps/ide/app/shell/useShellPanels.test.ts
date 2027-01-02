import { whenSettled } from '~/shared/settled'
import { createLifetime } from '~/shared/owner'
import { trackLifetimes } from '../../test/lifetimes'
import { createSignal } from '@solidjs/signals'

import { describe, expect, it } from 'vitest'
import { useSidebarLayout } from './sidebar/useSidebarLayout'
import { registerSidebarPane } from './sidebar/sidebarPanes'
import { useShellPanels as createShellPanels } from './useShellPanels'
const newLifetime = trackLifetimes()
function useShellPanels(options?: Parameters<typeof createShellPanels>[0]) {
  return newLifetime().run(() => createShellPanels(options))
}

function panelStorage() {
  let stored: string | null = null
  return {
    read: () => stored,
    write: (value: string) => {
      stored = value
    }
  }
}

describe('useShellPanels', () => {
  it('starts on library and opens the explorer sidebar when a project opens', async () => {
    const panels = useShellPanels()
    await whenSettled()
    expect(panels.activePanel()).toBe('library')
    expect(panels.regionPanes().left).toBeNull()

    panels.onProjectOpened()
    await whenSettled()
    expect(panels.regionPanes().left).toBe('explorer')
    expect(panels.activePanel()).toBe('editor')

    panels.showPanel('editor')
    await whenSettled()
    expect(panels.activePanel()).toBe('editor')
    expect(panels.regionPanes().left).toBe('explorer')

    panels.onProjectClosed()
    await whenSettled()
    expect(panels.activePanel()).toBe('library')
    expect(panels.regionPanes().left).toBe('explorer')
  })

  it('toggles sidebar content from the activity rail', async () => {
    const panels = useShellPanels()
    panels.onProjectOpened()
    await whenSettled()
    expect(panels.regionPanes().left).toBe('explorer')

    const { toggleSidebarPane } = useSidebarLayout({ panels, canOpen: () => true })
    toggleSidebarPane('explorer')
    await whenSettled()
    expect(panels.regionPanes().left).toBeNull()

    toggleSidebarPane('explorer')
    await whenSettled()
    expect(panels.regionPanes().left).toBe('explorer')
  })

  it('toggles worlds sidebar content from the activity rail', async () => {
    const panels = useShellPanels()
    panels.onProjectOpened()
    const { toggleSidebarPane } = useSidebarLayout({ panels, canOpen: () => true })
    toggleSidebarPane('worlds')
    await whenSettled()
    expect(panels.regionPanes().left).toBe('worlds')
    expect(panels.activePanel()).toBe('worlds')

    toggleSidebarPane('worlds')
    await whenSettled()
    expect(panels.regionPanes().left).toBeNull()
  })

  it('opens the agent in the right island next to the explorer', async () => {
    const panels = useShellPanels()
    panels.onProjectOpened()
    const { toggleSidebarPane } = useSidebarLayout({ panels, canOpen: () => true })
    toggleSidebarPane('agent')
    await whenSettled()
    expect(panels.regionPanes()).toEqual({ left: 'explorer', right: 'agent' })

    toggleSidebarPane('agent')
    await whenSettled()
    expect(panels.regionPanes()).toEqual({ left: 'explorer', right: null })
  })

  it('keeps a moved pane visible in its new island', async () => {
    const panels = useShellPanels()
    panels.onProjectOpened()
    panels.movePane('explorer', 'right')
    await whenSettled()
    expect(panels.regionPanes()).toEqual({ left: null, right: 'explorer' })
    expect(panels.paneRegion('explorer')).toBe('right')
    expect(panels.regionReopenPane('left')).toBe('search')
  })

  it('hides every island for the library and falls back to the editor panel', async () => {
    const panels = useShellPanels()
    panels.onProjectOpened()
    panels.showSidebar('agent')
    panels.hideSidebarForLibrary()
    await whenSettled()
    expect(panels.regionPanes()).toEqual({ left: null, right: null })
    expect(panels.activePanel()).toBe('editor')
  })

  it('restores the open explorer after visiting the library and opening another project', async () => {
    const panels = useShellPanels()
    panels.onProjectOpened()
    panels.hideSidebarForLibrary()
    panels.showPanel('library')
    await whenSettled()
    expect(panels.regionPanes()).toEqual({ left: null, right: null })

    panels.onProjectOpened()
    await whenSettled()
    expect(panels.regionPanes().left).toBe('explorer')
    expect(panels.activePanel()).toBe('editor')
  })

  it('keeps the project layout while the library hides the sidebars', async () => {
    const storage = panelStorage()
    const [side, setSide] = createSignal<'left' | 'right'>('left')
    const panels = useShellPanels({ storage, primarySide: side })
    panels.onProjectOpened()
    panels.showSidebar('agent')
    panels.hideSidebarForLibrary()
    panels.showPanel('library')
    setSide('right')
    await whenSettled()
    expect(panels.regionPanes()).toEqual({ left: null, right: null })
    const restored = useShellPanels({ storage, primarySide: side })
    restored.onProjectOpened()
    panels.onProjectOpened()
    await whenSettled()
    expect(restored.regionPanes()).toEqual({ left: 'agent', right: 'explorer' })
    expect(panels.regionPanes()).toEqual(restored.regionPanes())
  })

  it('persists the island layout', async () => {
    const storage = panelStorage()
    const first = useShellPanels({ storage })
    first.movePane('search', 'right')
    first.showSidebar('search')
    await whenSettled()

    const second = useShellPanels({ storage })
    await whenSettled()
    expect(second.paneRegion('search')).toBe('right')
    expect(second.regionPanes().right).toBe('search')
  })

  it('docks the main sidebar on the right and Agent on the left when requested', async () => {
    const panels = useShellPanels({ primarySide: () => 'right' })
    panels.onProjectOpened()
    panels.showSidebar('agent')
    await whenSettled()
    expect(panels.regionPanes()).toEqual({ left: 'agent', right: 'explorer' })
    expect(panels.paneRegion('search')).toBe('right')
  })

  it('mirrors the current islands live and preserves that layout across reloads', async () => {
    const [side, setSide] = createSignal<'left' | 'right'>('left')
    const storage = panelStorage()
    const scope = createLifetime()
    const panels = scope.run(() => useShellPanels({ storage, primarySide: () => side() }))!
    panels.onProjectOpened()
    panels.showSidebar('agent')
    panels.movePane('search', 'right')
    setSide(() => 'right')
    await whenSettled()
    await whenSettled()
    expect(panels.regionPanes()).toEqual({ left: 'agent', right: 'explorer' })
    expect(panels.paneRegion('search')).toBe('left')
    const restored = useShellPanels({ storage, primarySide: () => 'right' })
    await whenSettled()
    expect(restored.layout()).toEqual(panels.layout())
    scope.dispose()
  })
})

it('admits extension panes on the preferred side and retains their moved docking across unload and reload', async () => {
  const storage = panelStorage()
  const scope = createLifetime()
  const panels = scope.run(() => createShellPanels({ storage, primarySide: () => 'right' }))!
  panels.onProjectOpened()
  const pane = {
    id: 'extension.test.notes' as const,
    label: 'Notes',
    icon: 'notebook',
    defaultRegion: 'left' as const
  }
  let unregister = registerSidebarPane(pane)
  try {
    await whenSettled()
    expect(panels.paneRegion(pane.id)).toBe('right')
    panels.showSidebar(pane.id)
    panels.movePane(pane.id, 'left')
    await whenSettled()
    expect(panels.regionPanes().left).toBe(pane.id)
    unregister()
    await whenSettled()
    expect(panels.regionPanes().left).toBe('agent')
    expect(panels.activePanel()).toBe('editor')
    expect(panels.layout().left.views).toContain(pane.id)
    expect(panels.layout().left.active).toBe(pane.id)
    expect(panels.regionViews().left).not.toContain(pane.id)
    expect(panels.regionReopenPane('left')).not.toBe(pane.id)
    panels.hideSidebarForLibrary()
    unregister = registerSidebarPane(pane)
    await whenSettled()
    expect(panels.regionPanes()).toEqual({ left: null, right: null })
    expect(panels.layout().left.active).toBeNull()
    expect(JSON.parse(storage.read()!).left.active).toBe(pane.id)
    panels.onProjectOpened()
    await whenSettled()
    expect(panels.paneRegion(pane.id)).toBe('left')
    expect(panels.regionPanes().left).toBe(pane.id)
    const restored = scope.run(() => createShellPanels({ storage, primarySide: () => 'right' }))!
    await whenSettled()
    expect(restored.paneRegion(pane.id)).toBe('left')
    expect(restored.regionPanes().left).toBe(pane.id)
    scope.dispose()
    const retired = panels.layout()
    unregister()
    await whenSettled()
    expect(panels.layout()).toBe(retired)
  } finally {
    scope.dispose()
    unregister()
  }
})

it('preserves unregistered extension panes across reload and shows fallbacks until registered', async () => {
  const storage = panelStorage()
  storage.write(
    JSON.stringify({
      version: 1,
      left: {
        views: ['explorer', 'removed-pane', 'extension.acme.notes', 'search', 'extension.'],
        active: 'extension.acme.notes',
        last: 'extension.acme.notes'
      },
      right: {
        views: ['extension.acme.inspector'],
        active: 'extension.acme.inspector',
        last: 'extension.acme.inspector'
      }
    })
  )
  const panels = useShellPanels({ storage })
  await whenSettled()

  // Unknown non-extension ids and empty extension prefix are dropped.
  expect(panels.layout().left.views).not.toContain('removed-pane')
  expect(panels.layout().left.views).not.toContain('extension.')

  // Unknown extension ids keep their region, order, active and last state.
  expect(panels.layout().left.views.slice(0, 3)).toEqual([
    'explorer',
    'extension.acme.notes',
    'search'
  ])
  expect(panels.layout().left.active).toBe('extension.acme.notes')
  expect(panels.layout().right).toEqual({
    views: ['extension.acme.inspector', 'agent'],
    active: 'extension.acme.inspector',
    last: 'extension.acme.inspector'
  })

  // Unregistered panes are omitted from regionViews and fall back to the next available pane.
  expect(panels.regionViews().left).not.toContain('extension.acme.notes')
  expect(panels.regionViews().right).toEqual(['agent'])
  expect(panels.regionPanes()).toEqual({ left: 'search', right: 'agent' })
  expect(panels.isPaneVisible('extension.acme.notes')).toBe(false)
  expect(panels.isPaneVisible('search')).toBe(true)

  // Layout edits while unregistered keep the unknown extension ids persisted.
  panels.movePane('worlds', 'right')
  await whenSettled()
  const persisted = JSON.parse(storage.read()!)
  expect(persisted.left.views.slice(0, 3)).toEqual(['explorer', 'extension.acme.notes', 'search'])
  expect(persisted.left.active).toBe('extension.acme.notes')
  expect(persisted.right.views).toEqual(['extension.acme.inspector', 'agent', 'worlds'])
  expect(persisted.right.active).toBe('extension.acme.inspector')

  // Registering after start restores the panes in their exact stored place and active state,
  // ignoring their defaultRegion when a stored placement exists.
  const unregisterNotes = registerSidebarPane({
    id: 'extension.acme.notes',
    label: 'Notes',
    icon: 'notebook',
    defaultRegion: 'right'
  })
  const unregisterInspector = registerSidebarPane({
    id: 'extension.acme.inspector',
    label: 'Inspector',
    icon: 'search',
    defaultRegion: 'left'
  })
  const unregisterFresh = registerSidebarPane({
    id: 'extension.acme.fresh',
    label: 'Fresh',
    icon: 'sparkles',
    defaultRegion: 'right'
  })
  try {
    await whenSettled()
    expect(panels.regionViews().left.slice(0, 3)).toEqual([
      'explorer',
      'extension.acme.notes',
      'search'
    ])
    expect(panels.regionViews().right).toEqual([
      'extension.acme.inspector',
      'agent',
      'worlds',
      'extension.acme.fresh'
    ])
    expect(panels.regionPanes()).toEqual({
      left: 'extension.acme.notes',
      right: 'extension.acme.inspector'
    })
    expect(panels.isPaneVisible('extension.acme.notes')).toBe(true)
    expect(panels.isPaneVisible('search')).toBe(false)
  } finally {
    unregisterFresh()
    unregisterInspector()
    unregisterNotes()
  }
})

it('hides an empty extension-only region until registered and hides cleanly when unregistering', async () => {
  const storage = panelStorage()
  storage.write(
    JSON.stringify({
      version: 1,
      left: {
        views: ['explorer', 'search', 'sourceControl', 'agent', 'worlds', 'extensions'],
        active: 'explorer',
        last: 'explorer'
      },
      right: {
        views: ['extension.solo.panel'],
        active: 'extension.solo.panel',
        last: 'extension.solo.panel'
      }
    })
  )
  const panels = useShellPanels({ storage })
  await whenSettled()

  expect(panels.regionViews().right).toEqual([])
  expect(panels.regionPanes()).toEqual({ left: 'explorer', right: null })
  expect(panels.regionReopenPane('right')).toBeNull()

  const unregister = registerSidebarPane({
    id: 'extension.solo.panel',
    label: 'Solo',
    icon: 'box',
    defaultRegion: 'left'
  })
  try {
    await whenSettled()
    expect(panels.regionViews().right).toEqual(['extension.solo.panel'])
    expect(panels.regionPanes().right).toBe('extension.solo.panel')
    unregister()
    await whenSettled()
    expect(panels.regionViews().right).toEqual([])
    expect(panels.regionPanes().right).toBeNull()
    expect(panels.layout().right.active).toBe('extension.solo.panel')
  } finally {
    unregister()
  }
})

it('toggles off a region that is displaying a fallback pane while keeping the unregistered pane stored', async () => {
  const storage = panelStorage()
  storage.write(
    JSON.stringify({
      version: 1,
      left: {
        views: ['explorer', 'extension.acme.notes', 'search'],
        active: 'extension.acme.notes',
        last: 'extension.acme.notes'
      },
      right: { views: ['agent'], active: null, last: null }
    })
  )
  const panels = useShellPanels({ storage })
  await whenSettled()
  expect(panels.regionPanes().left).toBe('search')

  const { toggleSidebarPane } = useSidebarLayout({ panels, canOpen: () => true })
  toggleSidebarPane('search')
  await whenSettled()
  expect(panels.regionPanes().left).toBeNull()
  expect(panels.layout().left.views.slice(0, 3)).toEqual([
    'explorer',
    'extension.acme.notes',
    'search'
  ])
  expect(panels.layout().left.last).toBe('extension.acme.notes')
})

it('restores both active islands across closing a project and a fresh session instead of forcing Explorer', async () => {
  const storage = panelStorage()
  const scope = createLifetime()
  const first = scope.run(() => useShellPanels({ storage }))!
  first.onProjectOpened()
  first.showSidebar('search')
  first.showSidebar('agent')
  first.movePane('search', 'right')
  await whenSettled()
  const regions = { ...first.regionPanes() }
  first.onProjectClosed()
  await whenSettled()
  await whenSettled()
  expect(first.regionPanes()).toEqual(regions)
  scope.dispose()
  const secondScope = createLifetime()
  const second = secondScope.run(() => useShellPanels({ storage }))!
  second.onProjectOpened()
  await whenSettled()
  expect(second.regionPanes()).toEqual(regions)
  second.hideSidebar()
  await whenSettled()
  secondScope.dispose()
  const third = useShellPanels({ storage })
  third.onProjectOpened()
  await whenSettled()
  expect(third.regionPanes()).toEqual({ left: null, right: null })
  expect(third.regionReopenPane('right')).toBe('search')
})

it('uses a safe first-project default when saved sidebar layout is corrupt', async () => {
  const panels = useShellPanels({
    storage: { read: () => '{broken', write: () => {} },
    primarySide: () => 'right'
  })
  panels.onProjectOpened()
  await whenSettled()
  expect(panels.regionPanes()).toEqual({ left: null, right: 'explorer' })
})
