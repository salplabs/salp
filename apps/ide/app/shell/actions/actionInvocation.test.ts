import { createTestActionRegistry } from '../../../test/actionRegistry'
import { describe, expect, it, vi } from 'vitest'
import { actionIsAvailable, invokeAction, resolveAction, type IdeAction } from './actions'
import { actionMenuItem } from '../menus/contextMenu'

const context = { hasProject: true, dirtyCount: 0, editorFocused: true, editorGroupId: 'right' }

describe('shared action invocation', () => {
  it('rechecks availability for toolbar, context menu, and registry invocations', async () => {
    let disabled = false
    const run = vi.fn()
    const action: IdeAction = {
      id: 'test',
      title: 'Test',
      run,
      disabled: () => disabled,
      when: ctx => ctx.hasProject
    }
    const registry = createTestActionRegistry()
    registry.register(action)
    const item = actionMenuItem(action, context)
    expect(resolveAction(action, context).disabled).toBe(false)
    disabled = true
    await item.onSelect?.()
    expect(await invokeAction(action, context)).toBe(false)
    expect(await registry.run(action.id, context)).toBe(false)
    expect(run).not.toHaveBeenCalled()
    disabled = false
    await item.onSelect?.()
    await invokeAction(action, context)
    await registry.run(action.id, context)
    expect(run.mock.calls).toEqual([[context], [context], [context]])
    expect(actionIsAvailable(action, { ...context, hasProject: false })).toBe(false)
  })

  it('checks focus consistently and disposes only the registering owner', async () => {
    const registry = createTestActionRegistry()
    const action: IdeAction = { id: 'test', title: 'Test', requiresEditorFocus: true, run: vi.fn() }
    const release = registry.register(action)
    expect(await registry.run('test', { ...context, editorFocused: false })).toBe(false)
    expect(() => registry.register(action)).toThrow(/already registered/)
    release()
    registry.register({ ...action, title: 'Replacement' })
    release()
    expect(registry.get('test')?.title).toBe('Replacement')
  })
})
