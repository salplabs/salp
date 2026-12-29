import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { ActionList } from '../action-list'
import { Menu } from './menu'
import type { MenuItem } from './menu-types'

it('keeps a command name, focus and badge owner stable when its diagnostic feedback changes', () => {
  const [groups, setGroups] = createSignal<MenuItem[][]>([
    [
      {
        id: 'issues',
        label: 'Issues',
        description: 'Current resource',
        badge: 0,
        tone: 'warning',
        checked: false
      }
    ]
  ])
  const view = render(() => <ActionList ariaLabel="Panel actions" groups={groups()} />)
  flush()
  const row = view.getByRole('menuitemcheckbox', {
    name: 'Issues',
    description: 'Current resource 0'
  })
  const badge = row.querySelector('.salp-badge')!
  row.focus()
  setGroups([
    [
      {
        id: 'issues',
        label: 'Issues',
        description: 'Current resource',
        badge: '0',
        tone: 'info',
        checked: true
      }
    ]
  ])
  flush()
  expect(
    view.getByRole('menuitemcheckbox', { name: 'Issues', description: 'Current resource 0' })
  ).toBe(row)
  expect(row.querySelector('.salp-badge')).toBe(badge)
  expect(row.getAttribute('data-tone')).toBe('info')
  expect(row.getAttribute('aria-checked')).toBe('true')
  expect(document.activeElement).toBe(row)
  setGroups([
    [
      {
        id: 'issues',
        label: 'Issues',
        description: 'Current resource',
        badge: 3,
        badgeTone: 'danger',
        checked: true
      }
    ]
  ])
  flush()
  expect(
    view.getByRole('menuitemcheckbox', { name: 'Issues', description: 'Current resource 3' })
  ).toBe(row)
  expect(badge.getAttribute('data-tone')).toBe('danger')
  expect(badge.textContent).toBe('3')
})

it('carries count descriptions and semantic tone through popup submenus without losing checkbox state', async () => {
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => (
    <Menu
      open
      onOpenChange={() => {}}
      label="Actions"
      groups={[
        [
          {
            id: 'panels',
            label: 'Panels',
            badge: '0',
            tone: 'info',
            children: [
              [{ id: 'issues', label: 'Issues', checked: true, badge: 2, badgeTone: 'danger' }]
            ]
          }
        ]
      ]}
    />
  ))
  try {
    flush()
    const parent = await screen.findByRole('menuitem', { name: 'Panels', description: '0' })
    expect(parent.getAttribute('data-tone')).toBe('info')
    parent.focus()
    fireEvent.keyDown(parent, { key: 'ArrowRight' })
    flush()
    const child = await screen.findByRole('menuitemcheckbox', { name: 'Issues', description: '2' })
    expect(child.getAttribute('aria-checked')).toBe('true')
    expect(child.querySelector('.salp-badge')?.getAttribute('data-tone')).toBe('danger')
    await waitFor(() => expect(child.isConnected).toBe(true))
    view.unmount()
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|REACTIVE_WRITE_IN_OWNED_SCOPE/.test(
          event.code
        )
      )
    ).toEqual([])
  } finally {
    capture.stop()
  }
})

it('shows a disabled empty submenu as a submenu, with its description', async () => {
  const view = render(() => (
    <Menu
      open
      onOpenChange={() => {}}
      label="Actions"
      groups={[
        [
          {
            id: 'worlds',
            label: '.mcworld',
            description: 'No worlds found',
            disabled: true,
            children: []
          },
          { id: 'empty', label: 'Empty', children: [] }
        ]
      ]}
    />
  ))
  flush()
  const worlds = await screen.findByRole('menuitem', {
    name: '.mcworld',
    description: 'No worlds found'
  })
  expect(worlds.getAttribute('aria-disabled')).toBe('true')
  expect(worlds.querySelector('.salp-menu-submenu-indicator')).not.toBeNull()
  const empty = screen.getByRole('menuitem', { name: 'Empty' })
  expect(empty.querySelector('.salp-menu-submenu-indicator')).toBeNull()
  view.unmount()
})

it('asks for its items only while it is open', async () => {
  const [label, setLabel] = createSignal('One')
  let asked = 0
  const view = render(() => (
    <Menu label="Actions" groups={(asked++, [[{ id: 'item', label: label() }]])} />
  ))
  setLabel('Two')
  flush()
  expect(asked).toBe(0)
  const trigger = screen.getByRole('button', { name: 'Actions' })
  fireEvent.click(trigger)
  flush()
  await screen.findByRole('menuitem', { name: 'Two' })
  const whileOpen = asked
  fireEvent.click(trigger)
  flush()
  await waitFor(() => expect(screen.queryByRole('menuitem')).toBeNull())
  setLabel('Three')
  flush()
  expect(asked).toBe(whileOpen)
  view.unmount()
})
