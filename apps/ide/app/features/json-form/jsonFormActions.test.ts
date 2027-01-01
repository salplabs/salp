import { describe, expect, it, vi } from 'vitest'
import {
  resolveActionBadge,
  resolveActionValue,
  flattenActionGroups
} from '~/shell/actions/actions'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import { FORM_COMMANDS } from '@salplabs/editor-json-form/view'
import { createJsonFormActionGroups } from './jsonFormActions'

describe('Visual Editor local actions', () => {
  it('provides keyboard metadata to Settings without a mounted editor', () => {
    const actions = flattenActionGroups(editorCatalog().commands()).filter(
      action => action.category === 'Visual Editor'
    )
    const commands = actions.filter(action => action.defaultKeybind)
    expect(commands).toHaveLength(FORM_COMMANDS.length)
    expect(commands.map(action => action.id)).toEqual([
      'jsonForm.nextRow',
      'jsonForm.previousRow',
      'jsonForm.firstRow',
      'jsonForm.lastRow',
      'jsonForm.expand',
      'jsonForm.collapse',
      'jsonForm.edit',
      'jsonForm.add',
      'jsonForm.goToDefinition',
      'jsonForm.rename',
      'jsonForm.selectAlike',
      'jsonForm.moveDown',
      'jsonForm.moveUp',
      'jsonForm.toggleComment',
      'jsonForm.duplicate',
      'jsonForm.delete',
      'jsonForm.deleteBackward'
    ])
  })

  it('routes local actions through the mounted form and checks availability', () => {
    const runRowCommand = vi.fn()
    const canRunRowCommand = vi.fn(() => false)
    const actions = flattenActionGroups(
      createJsonFormActionGroups({ runRowCommand, canRunRowCommand })
    )
    const duplicate = actions.find(action => action.id === 'jsonForm.duplicate')!
    expect((duplicate.disabled as () => boolean)()).toBe(true)
    expect(canRunRowCommand).toHaveBeenCalledWith('duplicate')
    duplicate.run?.()
    expect(runRowCommand).toHaveBeenCalledWith('duplicate')
    expect(duplicate.requiresEditorFocus).toBe(true)
    expect(duplicate.surfaces?.tabBar).toBe(false)
  })
})

it('retains live view toggles and diagnostics badge metadata', () => {
  let showKeys = false
  let count = 2
  const toggleShowKeys = vi.fn(() => {
    showKeys = !showKeys
  })
  const actions = flattenActionGroups(
    createJsonFormActionGroups({
      showKeys: () => showKeys,
      toggleShowKeys,
      problemCount: () => count
    })
  )
  const keys = actions.find(action => action.id === 'jsonForm.showKeys')!
  const diagnostics = actions.find(action => action.id === 'jsonForm.nextProblem')!
  expect(keys.control).toBe('toggle')
  expect(resolveActionValue(keys.pressed, true)).toBe(false)
  keys.run?.()
  expect(toggleShowKeys).toHaveBeenCalledOnce()
  expect(resolveActionValue(keys.pressed, false)).toBe(true)
  expect(resolveActionValue(diagnostics.badge, null)).toBe(2)
  expect(resolveActionValue(diagnostics.disabled, true)).toBe(false)
  count = 0
  expect(resolveActionValue(diagnostics.badge, null)).toBe(0)
  expect(resolveActionValue(diagnostics.disabled, false)).toBe(true)
})

it('counts the build settings, and shows when one has a problem', () => {
  let count = 0
  let isUnreadable = false
  let worstProblem: 'error' | 'warning' | null = null
  const toggle = vi.fn()
  const build = {
    isAvailable: () => true,
    count: () => count,
    isUnreadable: () => isUnreadable,
    worstProblem: () => worstProblem,
    isOpen: () => false,
    toggle,
    isAtBottom: () => false
  }
  const action = flattenActionGroups(createJsonFormActionGroups({ build })).find(
    ({ id }) => id === 'jsonForm.build'
  )!
  const badge = () => [resolveActionBadge(action), resolveActionValue(action.badgeColor, undefined)]
  expect(badge()[0]).toBeUndefined()
  count = 2
  expect(badge()).toEqual(['2', 'neutral'])
  worstProblem = 'error'
  expect(badge()).toEqual(['2', 'error'])
  isUnreadable = true
  expect(badge()).toEqual(['!', 'error'])
  expect(action.keywords).toContain('transformer')
  action.run?.()
  expect(toggle).toHaveBeenCalled()
})
