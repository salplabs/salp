import { render, screen } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { Menu } from '@salpland/ui'
import { menuSectionsFromActions } from '../../../app/utils/contextMenu'
import { createSessionMenus } from './menus'
import { menuGroups } from '../../shell/menuItems'

it('retains normalized action count, severity, toggle and nested metadata through the global shell menu', async () => {
  const invoke = vi.fn()
  const context = { hasProject: true, dirtyCount: 0 }
  const normalized = menuSectionsFromActions(
    [
      {
        id: 'diagnostics',
        actions: [
          {
            id: 'warnings',
            title: 'Warnings',
            color: 'warning',
            badge: 3,
            badgeColor: 'warning',
            control: 'toggle',
            pressed: true,
            run: invoke
          },
          {
            id: 'errors',
            title: 'Errors',
            badge: '0',
            badgeColor: 'error',
            submenu: [
              {
                id: 'errors-list',
                actions: [
                  {
                    id: 'error',
                    title: 'One error',
                    color: 'error',
                    badge: 1,
                    badgeColor: 'error',
                    run: invoke
                  }
                ]
              }
            ]
          }
        ]
      }
    ],
    context
  )
  const session = createSessionMenus()
  const snapshot = session.menuItems(normalized, 'diagnostics')
  expect(() => structuredClone(snapshot)).not.toThrow()
  expect(snapshot[0]![0]).toMatchObject({
    checked: true,
    tone: 'warning',
    badge: '3',
    badgeTone: 'warning'
  })
  expect(snapshot[0]![1]).toMatchObject({ badge: '0', badgeTone: 'error' })
  const groups = menuGroups(snapshot)
  expect(groups[0]![1]!.children![0]![0]).toMatchObject({
    tone: 'danger',
    badge: '1',
    badgeTone: 'danger'
  })
  const view = render(() => (
    <Menu
      open
      label="Diagnostics"
      groups={groups}
      onSelect={id => {
        void session.actions.menu.get(id)?.()
      }}
    />
  ))
  flush()
  const warnings = await screen.findByRole('menuitemcheckbox', { name: 'Warnings' })
  expect(warnings.getAttribute('aria-checked')).toBe('true')
  expect(warnings.getAttribute('data-tone')).toBe('warning')
  expect(warnings.querySelector('.salp-badge')?.textContent).toBe('3')
  expect(
    screen.getByRole('menuitem', { name: 'Errors' }).querySelector('.salp-badge')?.textContent
  ).toBe('0')
  expect(invoke).not.toHaveBeenCalled()
  view.unmount()
})
