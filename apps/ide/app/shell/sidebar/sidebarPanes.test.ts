import { describe, expect, it } from 'vitest'
import {
  getSidebarPane,
  registerSidebarPane,
  IDE_SIDEBAR_PANE_ORDER,
  canOpenSidebarPane,
  isExtensionSidebarPaneId,
  isSidebarPaneId
} from './sidebarPanes'

describe('sidebarPanes', () => {
  it('registers the built-in panes and Extensions', () => {
    expect(IDE_SIDEBAR_PANE_ORDER).toEqual([
      'explorer',
      'search',
      'sourceControl',
      'agent',
      'worlds',
      'extensions'
    ])
    expect(getSidebarPane('search').icon).toBe('i-lucide-search')
    expect(getSidebarPane('explorer').keybind).toEqual({ key: 'e', primary: true, shift: true })
    expect(getSidebarPane('sourceControl').label).toBe('Source Control')
    expect(getSidebarPane('sourceControl').icon).toBe('i-lucide-git-branch')
    expect(getSidebarPane('worlds').icon).toBe('i-lucide-globe-2')
    expect(getSidebarPane('agent').label).toBe('Agent')
    expect(getSidebarPane('agent').icon).toBe('i-lucide-bot')
    expect(getSidebarPane('agent').keybind).toBeUndefined()
    expect(getSidebarPane('extensions').icon).toBe('i-lucide-puzzle')
    expect(isSidebarPaneId('worlds')).toBe(true)
    expect(isSidebarPaneId('library')).toBe(false)
    expect(canOpenSidebarPane('extensions', false)).toBe(false)
    expect(canOpenSidebarPane('extensions', true)).toBe(true)
  })
})

it('keeps a replacement registration when an old release callback runs twice', () => {
  const pane = { id: 'extension.registration.notes' as const, label: 'Notes', icon: 'notebook' }
  const release = registerSidebarPane(pane)
  release()
  const replacement = registerSidebarPane(pane)
  try {
    release()
    expect(getSidebarPane(pane.id)).toBe(pane)
  } finally {
    replacement()
  }
})

it('rejects inherited properties as sidebar ids', () => {
  for (const id of ['constructor', 'toString', '__proto__']) {
    expect(isSidebarPaneId(id)).toBe(false)
  }
})

it('recognizes extension sidebar ids and rejects empty or built-in ids', () => {
  expect(isExtensionSidebarPaneId('extension.acme.notes')).toBe(true)
  expect(isExtensionSidebarPaneId('extension.')).toBe(false)
  expect(isExtensionSidebarPaneId('explorer')).toBe(false)
  expect(isExtensionSidebarPaneId('other.acme.notes')).toBe(false)
  expect(() =>
    registerSidebarPane({ id: 'extension.' as const, label: 'Empty', icon: 'box' })
  ).toThrow()
})
