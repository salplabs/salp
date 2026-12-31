import { memoryStorage } from '../../../test/memoryStorage'
import { describe, expect, it } from 'vitest'
import { testEditorWorkspace } from '../../../test/editorGroup'
import {
  editorHasTabs,
  loadRestorePlan,
  parseRestorePlan,
  restoreLayoutOf,
  restoreSelectionOf,
  restoringEditor,
  saveRestoreLayout,
  saveRestoreSelection
} from './restorePlan'

const tab = (id: string, selected = false) => ({
  id,
  label: `${id}.json`,
  kind: 'file',
  title: `BP/${id}.json`,
  path: `BP/${id}.json`,
  icon: 'file-json',
  color: '#fa0',
  preview: false,
  dirty: true,
  saving: false,
  selected,
  menu: true,
  collapsed: false,
  count: 1
})

const editor = testEditorWorkspace(() => ({
  widths: ['60%', '40%'],
  groups: ['left', 'right'].map(id => ({
    id,
    activeTabId: `${id}-b`,
    focused: id === 'right',
    sections: [{ id: `${id}-s`, group: null, tabs: [tab(`${id}-a`), tab(`${id}-b`, true)] }]
  }))
}))

function save(project: { id: string; name: string }, storage: ReturnType<typeof memoryStorage>) {
  saveRestoreLayout(restoreLayoutOf(project, editor), storage)
  saveRestoreSelection(restoreSelectionOf(project, editor), storage)
}

describe('workbench restore plan', () => {
  it('round-trips the visible layout without transient tab state', () => {
    const storage = memoryStorage({ 'salp-shell-paint-snapshot': '{}' })
    save({ id: 'p1', name: 'Pack' }, storage)
    expect(storage.values.has('salp-shell-paint-snapshot')).toBe(false)
    const plan = loadRestorePlan('p1', storage)!
    expect(plan.projectName).toBe('Pack')
    expect(plan.focusedGroupId).toBe('right')
    expect(plan.groups.map(group => group.editor)).toEqual(['file', 'file'])
    expect(plan.groups[0]).toMatchObject({ canSplit: true, toolbar: false })
    expect(restoringEditor(plan).groups()[0]!.canSplit()).toBe(true)
    expect(plan.groups.map(group => group.sections[0]!.tabs.map(entry => entry.id))).toEqual([
      ['left-a', 'left-b'],
      ['right-a', 'right-b']
    ])
    expect(plan.groups[0]!.sections[0]!.tabs[0]).toEqual({
      id: 'left-a',
      label: 'left-a.json',
      title: 'BP/left-a.json',
      path: 'BP/left-a.json',
      icon: 'file-json',
      color: '#fa0',
      kind: 'file'
    })
  })

  it('only offers a plan for the project that is about to restore', () => {
    const storage = memoryStorage()
    save({ id: 'p1', name: 'Pack' }, storage)
    expect(loadRestorePlan('p2', storage)).toBeNull()
    expect(loadRestorePlan(null, storage)).toBeNull()
    expect(loadRestorePlan('p1', null)).toBeNull()
  })

  it('ignores which tabs showed in another project', () => {
    const storage = memoryStorage()
    save({ id: 'p1', name: 'Pack' }, storage)
    saveRestoreSelection(restoreSelectionOf({ id: 'p2' }, editor), storage)
    const plan = loadRestorePlan('p1', storage)!
    expect(plan.focusedGroupId).toBe('left')
    expect(plan.groups.map(group => group.activeTabId)).toEqual([null, null])
  })

  it('discards malformed or foreign data instead of repairing it', () => {
    expect(parseRestorePlan('not json')).toBeNull()
    expect(parseRestorePlan(JSON.stringify({ version: 2, projectId: 'p', groups: [] }))).toBeNull()
    expect(parseRestorePlan(JSON.stringify({ version: 1, projectId: 'p' }))).toBeNull()
    const plan = parseRestorePlan(
      JSON.stringify({
        version: 1,
        projectId: 'p',
        projectName: 'P',
        groups: [{ id: 'g', sections: [{ id: 's', tabs: [{ id: 't' }, tab('ok')] }] }]
      })
    )!
    expect(plan.groups[0]!.sections[0]!.tabs.map(entry => entry.id)).toEqual(['ok'])
    expect(plan.focusedGroupId).toBe('g')
  })

  it('tolerates storage that throws', () => {
    const throwing = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('quota')
      },
      removeItem: () => {}
    }
    expect(loadRestorePlan('p1', throwing)).toBeNull()
    expect(() =>
      saveRestoreLayout(restoreLayoutOf({ id: 'p1', name: 'P' }, editor), throwing)
    ).not.toThrow()
  })

  it('renders the saved layout as inert, clean tabs over a restoring pane', () => {
    const storage = memoryStorage()
    save({ id: 'p1', name: 'Pack' }, storage)
    const restoring = restoringEditor(loadRestorePlan('p1', storage)!)
    expect(restoring.widths()).toEqual(['60%', '40%'])
    expect(restoring.groups().map(group => [group.id, group.kind(), group.focused()])).toEqual([
      ['left', 'restoring', false],
      ['right', 'restoring', true]
    ])
    const tabs = restoring.groups()[1]!.sections()[0]!.tabs()
    expect(tabs.map(entry => [entry.id, entry.selected(), entry.dirty(), entry.menu()])).toEqual([
      ['right-a', false, false, false],
      ['right-b', true, false, false]
    ])
    expect(editorHasTabs(restoring)).toBe(true)
    expect(editorHasTabs({ ...restoring, groups: () => [] })).toBe(false)
    expect(editorHasTabs(null)).toBe(false)
  })
})
