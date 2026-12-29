import { createRoot, createSignal } from '@solidjs/signals'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { EditorActionGroup } from '../../../app/workbench/editor/editorActions'
import { actionIsAvailable, type ActionContext } from '../../../app/utils/actions'
import { followChanges } from '../../testState'
import { createEditorMenus, createEditorToolbar } from './chrome'

function setup(source: () => EditorActionGroup[], context: () => ActionContext) {
  return createRoot(dispose => {
    onTestFinished(dispose)
    const menus = createEditorMenus()
    return { menus, toolbar: createEditorToolbar(source, menus, context) }
  })
}
const OPEN: ActionContext = { hasProject: true, dirtyCount: 0, editorFocused: false }

it('admits explicit local toolbar actions without waiting for editor focus events', async () => {
  const context: ActionContext = {
    hasProject: true,
    dirtyCount: 0,
    editorGroupId: 'clicked-group',
    editorFocused: true
  }
  const run = vi.fn()
  const action = { id: 'world.frame', title: 'Frame everything', requiresEditorFocus: true, run }
  const { toolbar } = setup(
    () => [{ id: 'world.camera', actions: [action] }],
    () => context
  )
  expect(toolbar.groups()[0]!.entries[0]!.disabled).toBe(false)
  context.editorFocused = false
  await toolbar.run(action.id)
  expect(run).toHaveBeenCalledExactlyOnceWith({ ...context, editorFocused: true })
  // Keyboard routing still checks the actual focused editor independently.
  expect(actionIsAvailable(action, context)).toBe(false)
})

it('admits explicit local submenu actions without waiting for editor focus events', async () => {
  const context: ActionContext = {
    hasProject: true,
    dirtyCount: 0,
    editorGroupId: 'clicked-group',
    editorFocused: false
  }
  const run = vi.fn()
  const { toolbar, menus } = setup(
    () => [
      {
        id: 'world.camera',
        actions: [
          {
            id: 'world.view',
            title: 'Camera view',
            submenu: [
              {
                id: 'world.views',
                actions: [
                  { id: 'world.view.top', title: 'Top view', requiresEditorFocus: true, run }
                ]
              }
            ]
          }
        ]
      }
    ],
    () => context
  )
  const item = toolbar.groups()[0]!.entries[0]!.menu!()[0]![0]!
  expect(item.disabled).toBe(false)
  await menus.run(item.id)
  expect(run).toHaveBeenCalledExactlyOnceWith({ ...context, editorFocused: true })
})

it('still rechecks non-focus availability when an enabled local action is activated', async () => {
  let disabled = false
  const run = vi.fn()
  const { toolbar } = setup(
    () => [
      {
        id: 'world.camera',
        actions: [
          {
            id: 'world.frame',
            title: 'Frame everything',
            requiresEditorFocus: true,
            disabled: () => disabled,
            run
          }
        ]
      }
    ],
    () => OPEN
  )
  expect(toolbar.groups()[0]!.entries[0]!.disabled).toBe(false)
  disabled = true
  await toolbar.run('world.frame')
  expect(run).not.toHaveBeenCalled()
})

it('typing in its search field changes that field and nothing else', async () => {
  const query = createSignal('')
  const run = vi.fn()
  const submenu = vi.fn(() => [
    { id: 'sorts', actions: [{ id: 'by-name', title: 'By name', run }] }
  ])
  const { toolbar } = setup(
    () => [
      {
        id: 'form',
        actions: [],
        entries: [
          { type: 'search', id: 'find', label: 'Find', value: query[0], onInput: query[1] },
          { id: 'save', title: 'Save', run },
          { id: 'sort', title: 'Sort', submenu }
        ]
      }
    ],
    () => OPEN
  )
  const [find, save, sort] = toolbar.groups()[0]!.entries
  const changed = await followChanges({ find, save, sort })
  submenu.mockClear()
  expect(await changed(() => toolbar.search('find', 'pig'))).toEqual(['find.value'])
  expect(find!.value).toBe('pig')
  expect(submenu).not.toHaveBeenCalled()
  expect(sort!.menu!()[0]![0]!.label).toBe('By name')
})
