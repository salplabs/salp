import { expect, it, vi } from 'vitest'
import { actionMenuItem } from './contextMenu'
import { navigationActionItem, sidebarActions } from './ideNavigation'

it('shares explicit toggle state between the activity rail and View menu without invoking on projection', async () => {
  let active = true
  const toggle = vi.fn(() => {
    active = !active
  })
  const action = sidebarActions({ toggle, isActive: () => active })[0]!
  const context = { hasProject: true, dirtyCount: 0 }
  expect(action.control).toBe('toggle')
  expect(navigationActionItem(action, context, vi.fn()).active).toBe(true)
  const menu = actionMenuItem(action, context)
  expect(menu).toMatchObject({ type: 'checkbox', checked: true })
  expect(toggle).not.toHaveBeenCalled()
  await menu.onSelect?.()
  expect(toggle).toHaveBeenCalledOnce()
  expect(navigationActionItem(action, context, vi.fn()).active).toBe(false)
  expect(actionMenuItem(action, context).checked).toBe(false)
})

it('configures mobile availability through sidebar metadata and uses content selection for Output', async () => {
  const { sidebarNavigationItems, mobileNavigationItems } = await import('./ideNavigation')
  const actions = sidebarActions({ toggle: vi.fn(), isActive: () => false })
  const sidebars = sidebarNavigationItems({
    mobile: true,
    context: { hasProject: true, dirtyCount: 0 },
    actions,
    run: vi.fn()
  })
  expect(sidebars.map(item => item.id)).toEqual(['explorer', 'search', 'extensions'])
  const select = vi.fn()
  const items = mobileNavigationItems({
    sidebars,
    activePanel: () => 'build',
    hasEditor: () => true,
    select
  })
  expect(items.filter(item => item.active).map(item => item.label)).toEqual(['Output'])
  items.find(item => item.label === 'Output')!.onSelect()
  items.find(item => item.label === 'Output')!.onSelect()
  expect(select.mock.calls).toEqual([['build'], ['build']])
  const customized = mobileNavigationItems({
    sidebars: [],
    activePanel: () => 'editor',
    hasEditor: () => false,
    select,
    content: [{ id: 'editor', label: 'Canvas', icon: 'file', requiresEditor: true }]
  })
  expect(customized[0]?.disabled).toBe(true)
  customized[0]!.onSelect()
  expect(select).toHaveBeenCalledTimes(2)
})
