import { describe, expect, it } from 'vitest'
import { actionMenuItem, menuSectionsFromActions, menuSectionsFromEntries } from './contextMenu'
import type { ActionContext, AppActionGroup } from '../actions/actions'

const context: ActionContext = {
  hasProject: true,
  dirtyCount: 0,
  target: { kind: 'tab', id: 'tab-1' }
}

describe('context menu normalization', () => {
  it('preserves sections, separators, keyboard hints, and disabled state', () => {
    const sections = menuSectionsFromEntries(
      [
        {
          type: 'action',
          action: {
            id: 'tab.close',
            title: 'Close',
            defaultKeybind: { key: 'w', primary: true },
            when: ctx => ctx.target != null,
            run: () => {}
          }
        },
        { type: 'separator' },
        {
          type: 'submenu',
          label: 'Move',
          entries: [
            {
              type: 'action',
              action: { id: 'tab.move', title: 'Group 2', disabled: true, run: () => {} }
            }
          ]
        }
      ],
      context,
      { mac: false }
    )

    expect(sections).toHaveLength(2)
    expect(sections[0]?.[0]).toMatchObject({ label: 'Close', kbds: ['Ctrl', 'W'] })
    expect(sections[1]?.[0]?.children?.[0]?.[0]).toMatchObject({
      label: 'Group 2',
      disabled: true
    })
  })

  it('filters actions opted out of the contextual surface', () => {
    const groups: AppActionGroup[] = [
      {
        id: 'tab',
        actions: [
          { id: 'tab.visible', title: 'Visible', run: () => {} },
          { id: 'tab.hidden', title: 'Hidden', surfaces: { contextMenu: false }, run: () => {} }
        ]
      }
    ]
    expect(
      menuSectionsFromActions(groups, context)
        .flat()
        .map(item => item.label)
    ).toEqual(['Visible'])
  })

  it('runs a normalized action with its contextual target', async () => {
    let target: unknown
    const sections = menuSectionsFromActions(
      [
        {
          id: 'tab.close',
          actions: [
            {
              id: 'tab.close',
              title: 'Close',
              run: ctx => {
                target = ctx?.target
              }
            }
          ]
        }
      ],
      context
    )
    await sections[0]?.[0]?.onSelect?.()
    expect(target).toEqual(context.target)
  })

  it('normalizes recursive action submenus and action colors', () => {
    const sections = menuSectionsFromActions(
      [
        {
          id: 'explorer-open-with',
          actions: [
            {
              id: 'explorer.openWith',
              title: 'Open with…',
              submenu: () => [
                {
                  id: 'explorer-open-with-types',
                  actions: [
                    { id: 'explorer.textEditor', title: 'Text Editor', run: () => {} },
                    { id: 'explorer.flow', title: 'Flow Editor', run: () => {} }
                  ]
                }
              ]
            }
          ]
        },
        {
          id: 'explorer-manage',
          actions: [{ id: 'explorer.delete', title: 'Delete', color: 'error', run: () => {} }]
        }
      ],
      context
    )

    expect(sections[0]?.[0]).toMatchObject({
      label: 'Open with…',
      children: [[{ label: 'Text Editor' }, { label: 'Flow Editor' }]]
    })
    expect(sections[1]?.[0]).toMatchObject({ label: 'Delete', color: 'error' })
  })
})

it('projects checkbox semantics only for explicit toggles and preserves diagnostic badges', () => {
  const ordinary = actionMenuItem(
    { id: 'undo', title: 'Undo', active: true, run: () => {} },
    context
  )
  expect(ordinary.type).toBeUndefined()
  expect(ordinary.checked).toBeUndefined()
  const toggle = actionMenuItem(
    {
      id: 'warnings',
      title: 'Warnings',
      control: 'toggle',
      pressed: true,
      badge: 4,
      badgeColor: () => 'warning',
      run: () => {}
    },
    context
  )
  expect(toggle).toMatchObject({
    type: 'checkbox',
    checked: true,
    badge: '4',
    badgeColor: 'warning'
  })
})
