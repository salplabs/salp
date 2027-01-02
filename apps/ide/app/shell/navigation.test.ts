import { createMemo, flush } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { actionMenuItem } from './menus/contextMenu'
import { navigationActionItem, sidebarActions, sidebarNavigationItems } from './navigation'
import { registerSidebarPane } from './sidebar/sidebarPanes'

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
  const { contentNavigation } = await import('./navigation')
  const actions = { toggle: vi.fn(), isActive: () => false }
  const sidebars = sidebarNavigationItems({
    mobile: true,
    context: { hasProject: true, dirtyCount: 0 },
    actions
  })
  expect(sidebars.map(item => item.id)).toEqual(['explorer', 'search', 'extensions'])
  const select = vi.fn()
  let hasEditor = true
  const { library, editor, output } = contentNavigation({
    activePanel: () => 'build',
    hasEditor: () => hasEditor,
    select
  })
  expect([library, editor, output].filter(item => item.active).map(item => item.label)).toEqual([
    'Output'
  ])
  output.onSelect()
  output.onSelect()
  expect(select.mock.calls).toEqual([['build'], ['build']])
  hasEditor = false
  expect(editor.disabled).toBe(true)
  editor.onSelect()
  expect(select).toHaveBeenCalledTimes(2)
})

it('updates sidebar actions and mobile navigation when extension panes register and unregister', () => {
  const owner = createLifetime()
  const actions = { toggle: vi.fn(), isActive: () => false }
  const context = { hasProject: true, dirtyCount: 0 }
  const viewActionIds = owner.run(() =>
    createMemo(() => sidebarActions(actions).map(action => action.id))
  )
  const mobileIds = owner.run(() =>
    createMemo(() =>
      sidebarNavigationItems({ mobile: true, context, actions }).map(item => item.id)
    )
  )
  const unregister = registerSidebarPane({
    id: 'extension.nav.notes',
    label: 'Notes',
    icon: 'notebook'
  })
  try {
    flush()
    expect(viewActionIds()).toContain('work.extension.nav.notes')
    expect(mobileIds()).toContain('extension.nav.notes')
    unregister()
    flush()
    expect(viewActionIds()).not.toContain('work.extension.nav.notes')
    expect(mobileIds()).not.toContain('extension.nav.notes')
  } finally {
    unregister()
    owner.dispose()
  }
})
