import { it, expect } from 'vitest'
import { mountOwner } from '../../../test/owner'
import { createEditorPanelActionGroup } from './editorPanels'
import { createEditorPanelLayout } from './createEditorPanelLayout'
import { resolveAction } from '~/shell/actions/actions'

const descriptors = [
  {
    id: 'inspector',
    label: 'Inspector',
    placement: 'right' as const,
    minSize: 100,
    maxSize: 400,
    defaultSize: 200,
    collapsible: true
  }
]
const context = { hasProject: true, dirtyCount: 1, editorGroupId: 'left' }

it('resolves checked state from the live controller after toolbar and rail changes', () => {
  const wrapper = mountOwner(() => {
    const controller = createEditorPanelLayout(() => descriptors)
    const actions = createEditorPanelActionGroup(descriptors, null, {
      controller: { snapshot: controller.snapshot, toggle: controller.toggle }
    })
    return { controller, action: actions.actions[0]! }
  })
  const { controller, action } = wrapper.value
  expect(resolveAction(action, context).pressed).toBe(true)
  controller.setCollapsed('inspector', true)
  expect(resolveAction(action, context).pressed).toBe(false)
  action.run?.(context)
  expect(resolveAction(action, context).pressed).toBe(true)
  wrapper.unmount()
})
