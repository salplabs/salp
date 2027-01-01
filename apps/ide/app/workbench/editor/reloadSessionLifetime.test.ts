// @vitest-environment jsdom
import { groupActions } from '../../../test/editorWorkspace'
import { mountOwner } from '../../../test/owner'
import { createSignal } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import { whenSettled } from '~/runtime/settled'
import { createFileTab } from './ideTabs'
import { TabHost } from './tabHost'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import type { EditorDefinition } from './editorDefinitions'
import { useSalpEditorGroup } from './useSalpEditorGroup'

afterEach(() => vi.useRealTimers())

function groupDefaults() {
  return {
    documentIds: new Map(),
    focused: true,
    readonly: false,
    lspClient: null,
    lspConnection: null,
    toFileUri: null,
    isSaving: () => false,
    canSplit: false,
    otherGroups: [],
    fontSize: 13,
    tabSize: 2,
    resolveFileIcon: null
  }
}
it.each([
  'selection',
  'same-id replacement',
  'selection before invocation',
  'same-id replacement before invocation',
  'slow pane',
  'current session'
] as const)('scopes a pending preview reload to its captured owner: %s', async change => {
  vi.useFakeTimers()
  const definition: EditorDefinition = {
    type: 'file',
    getProps: () => ({}),
    createViewState: () => ({}),
    createSession: () => ({ resources: [] }),
    actionAdapter: {
      getState: () => ({}),
      writeState: () => {},
      createGroups: context => [
        {
          id: 'reload',
          actions: [
            {
              id: 'probe.reload',
              title: 'Reload',
              icon: 'reload',
              run: context.onReloadPreview
            }
          ]
        }
      ]
    }
  }
  const host = new TabHost({ registry: createEditorDefinitionRegistry([definition]) })
  const first = createFileTab({ id: 'first', path: 'a.json', documentId: 'a' })
  const second = createFileTab({ id: 'second', path: 'b.json', documentId: 'b' })
  first.lifecycle = { editable: false, reloadable: true, identity: tab => tab.path }
  second.lifecycle = first.lifecycle
  const props = {
    group: { id: 'group', activeTabId: first.id, tabIds: [first.id, second.id] },
    tabs: [first, second],
    ...groupDefaults(),
    tabHost: host
  }
  let group!: ReturnType<typeof useSalpEditorGroup>
  const wrapper = mountOwner(() => {
    group = useSalpEditorGroup(props, groupActions())
  })
  try {
    const callback = group.localActionGroups()[0]!.actions[0]!.run!
    if (!change.endsWith('before invocation')) callback()
    if (change.startsWith('selection')) props.group.activeTabId = second.id
    if (change.startsWith('same-id replacement'))
      props.tabs = [{ ...first, path: 'replacement.json' }, second]
    if (change === 'slow pane') await vi.advanceTimersByTimeAsync(2000)
    const reload = vi.fn()
    group.bindPane({ reload })
    if (change.endsWith('before invocation')) callback()
    await vi.advanceTimersByTimeAsync(30)
    if (change === 'current session' || change === 'slow pane')
      expect(reload).toHaveBeenCalledOnce()
    else expect(reload).not.toHaveBeenCalled()
  } finally {
    wrapper.unmount()
    await host.clear()
  }
})

it('waits for the selected preview before reloading a background tab', async () => {
  const host = new TabHost({ registry: createEditorDefinitionRegistry([]) })
  const first = createFileTab({ id: 'first', path: 'a.json', documentId: 'a' })
  const second = createFileTab({ id: 'second', path: 'b.json', documentId: 'b' })
  second.lifecycle = { editable: false, reloadable: true, identity: tab => tab.path }
  const props = {
    group: { id: 'group', activeTabId: first.id, tabIds: [first.id, second.id] },
    tabs: [first, second],
    ...groupDefaults(),
    tabHost: host
  }
  const actions = groupActions()
  actions.activateTab.mockImplementation(id => {
    props.group.activeTabId = id
  })
  let group!: ReturnType<typeof useSalpEditorGroup>
  const wrapper = mountOwner(() => {
    group = useSalpEditorGroup(props, actions)
  })
  try {
    const old = vi.fn()
    const reload = vi.fn()
    group.bindPane({ reload: old })
    const menu = group.tabMenuItems(second).flat()
    const selected = menu.find(item => item.actionId === 'tab.reloadPreview')!.onSelect!()
    group.bindPane({ reload })
    await selected
    await whenSettled()
    expect(actions.activateTab).toHaveBeenCalledExactlyOnceWith(second.id)
    expect(old).not.toHaveBeenCalled()
    expect(reload).toHaveBeenCalledOnce()
  } finally {
    wrapper.unmount()
    await host.clear()
  }
})

it('places group close actions before the group controls', async () => {
  const { setContext } = await import('@solidjs/signals')
  const { TabGroupsKey } = await import('./tabGroups')
  const host = new TabHost({ registry: createEditorDefinitionRegistry([]) })
  const first = createFileTab({ id: 'first', path: 'a.json', documentId: 'a' })
  const second = createFileTab({ id: 'second', path: 'b.json', documentId: 'b' })
  const record = {
    id: 'animals',
    paneId: 'group',
    label: 'Animals',
    featureKey: null,
    tabIds: [first.id, second.id],
    expanded: true,
    recentTabIds: [first.id]
  }
  const props = {
    group: { id: 'group', activeTabId: first.id, tabIds: [first.id, second.id] },
    tabs: [first, second],
    ...groupDefaults(),
    tabHost: host
  }
  const fakeGroups = {
    visibleTabs: () => [first, second],
    groupForTab: () => record,
    read: () => ({ groups: [record], contexts: [] }),
    renderSections: () => [
      { id: record.id, group: record, tabs: [first, second], collapsed: false }
    ]
  }
  const wrapper = mountOwner(() => {
    setContext(TabGroupsKey, () => fakeGroups as never)
    const actions = groupActions()
    const group = useSalpEditorGroup(props, actions)
    const menu = group.tabMenuItems(first, true)
    expect(menu[0]?.map(item => item.label)).toEqual([
      'Close Tab Group',
      'Close to the Right',
      'Close Other Tabs',
      'Close All Tabs'
    ])
    expect(menu[1]?.map(item => item.label)).toEqual(['Collapse Tab Group', 'Rename Tab Group…'])
    const tabMenu = group.tabMenuItems(first)
    expect(tabMenu[1]?.map(item => item.label)).toEqual([
      first.preview ? 'Pin' : 'Unpin',
      'Rename Tab Group…',
      'Collapse Tab Group',
      'Open in Separate Tab'
    ])
    /** What each close action of a menu closes, or null if it closes nothing. */
    const closes = (sections: typeof menu) =>
      sections[0]!.map(item => {
        actions.requestClose.mockClear()
        actions.requestCloseMany.mockClear()
        void item.onSelect!()
        return actions.requestClose.mock.lastCall ?? actions.requestCloseMany.mock.lastCall ?? null
      })
    expect(closes(menu)).toEqual([[['first', 'second']], null, null, [['first', 'second']]])
    expect(closes(tabMenu)).toEqual([['first'], [['second']], [['second']], [['first', 'second']]])
    expect(closes(group.tabMenuItems(second))).toEqual([
      ['second'],
      null,
      [['first']],
      [['first', 'second']]
    ])
  })
  wrapper.unmount()
  await host.clear()
})

it.each([true, false])(
  'focuses a newly active tab unless its open preserves focus: %s',
  async preserves => {
    const host = new TabHost({ registry: createEditorDefinitionRegistry([]) })
    const first = createFileTab({ id: 'first', path: 'a.json', documentId: 'a' })
    const second = createFileTab({ id: 'second', path: 'b.json', documentId: 'b' })
    const [active, setActive] = createSignal(first.id)
    let preserving = false
    const props = {
      get group() {
        return { id: 'group', activeTabId: active(), tabIds: [first.id, second.id] }
      },
      tabs: [first, second],
      ...groupDefaults(),
      preservesFocus: () => preserving,
      tabHost: host
    }
    const focusEditor = vi.fn()
    let group!: ReturnType<typeof useSalpEditorGroup>
    const wrapper = mountOwner(() => {
      group = useSalpEditorGroup(props, groupActions())
    })
    try {
      group.bindPane({ focusEditor })
      await whenSettled()
      focusEditor.mockClear()
      preserving = preserves
      setActive(second.id)
      await whenSettled()
      await whenSettled()
      expect(focusEditor).toHaveBeenCalledTimes(preserves ? 0 : 1)
    } finally {
      wrapper.unmount()
      await host.clear()
    }
  }
)
