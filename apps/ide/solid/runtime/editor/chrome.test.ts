import { expect, it, vi } from 'vitest'
import { actionIsAvailable, type ActionContext } from '../../../app/utils/actions'
import { createEditorChrome } from './chrome'

it('admits explicit local toolbar actions without waiting for editor focus events', async () => {
  const context: ActionContext = {
    hasProject: true,
    dirtyCount: 0,
    editorGroupId: 'clicked-group',
    editorFocused: true
  }
  const run = vi.fn()
  const action = { id: 'world.frame', title: 'Frame everything', requiresEditorFocus: true, run }
  const chrome = createEditorChrome(() => context)
  const toolbar = chrome.toolbar([{ id: 'world.camera', actions: [action] }])
  expect(toolbar[0]!.entries[0]!.disabled).toBe(false)
  context.editorFocused = false
  await chrome.runAction(action.id)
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
  const chrome = createEditorChrome(() => context)
  const toolbar = chrome.toolbar([
    {
      id: 'world.camera',
      actions: [
        {
          id: 'world.view',
          title: 'Camera view',
          submenu: [
            {
              id: 'world.views',
              actions: [{ id: 'world.view.top', title: 'Top view', requiresEditorFocus: true, run }]
            }
          ]
        }
      ]
    }
  ])
  const item = toolbar[0]!.entries[0]!.menu![0]![0]!
  expect(item.disabled).toBe(false)
  await chrome.runMenu(item.id)
  expect(run).toHaveBeenCalledExactlyOnceWith({ ...context, editorFocused: true })
})

it('still rechecks non-focus availability when an enabled local action is activated', async () => {
  let disabled = false
  const run = vi.fn()
  const chrome = createEditorChrome(() => ({
    hasProject: true,
    dirtyCount: 0,
    editorFocused: false
  }))
  const toolbar = chrome.toolbar([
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
  ])
  expect(toolbar[0]!.entries[0]!.disabled).toBe(false)
  disabled = true
  await chrome.runAction('world.frame')
  expect(run).not.toHaveBeenCalled()
})
