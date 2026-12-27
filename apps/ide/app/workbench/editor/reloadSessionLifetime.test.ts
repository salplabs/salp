// @vitest-environment jsdom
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
    documentsById: new Map(),
    focused: true,
    readonly: false,
    lspClient: null,
    lspConnection: null,
    lspWorkspace: null,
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
    group = useSalpEditorGroup(props, vi.fn())
  })
  try {
    const callback = group.localActionGroups()[0]!.actions[0]!.run!
    if (!change.endsWith('before invocation')) callback()
    if (change.startsWith('selection')) props.group.activeTabId = second.id
    if (change.startsWith('same-id replacement'))
      props.tabs = [{ ...first, path: 'replacement.json' }, second]
    const reload = vi.fn()
    group.paneRef[1](() => ({ reload }))
    if (change.endsWith('before invocation')) callback()
    await vi.advanceTimersByTimeAsync(30)
    if (change === 'current session') expect(reload).toHaveBeenCalledOnce()
    else expect(reload).not.toHaveBeenCalled()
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
    renderSections: () => []
  }
  const wrapper = mountOwner(() => {
    setContext(TabGroupsKey, () => fakeGroups as never)
    const group = useSalpEditorGroup(props, vi.fn())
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
    const active = createSignal(first.id)
    let preserving = false
    const props = {
      get group() {
        return { id: 'group', activeTabId: active[0](), tabIds: [first.id, second.id] }
      },
      tabs: [first, second],
      ...groupDefaults(),
      preservesFocus: () => preserving,
      tabHost: host
    }
    const focusEditor = vi.fn()
    let group!: ReturnType<typeof useSalpEditorGroup>
    const wrapper = mountOwner(() => {
      group = useSalpEditorGroup(props, vi.fn())
    })
    try {
      group.paneRef[1](() => ({ focusEditor }))
      await whenSettled()
      focusEditor.mockClear()
      preserving = preserves
      active[1](() => second.id)
      await whenSettled()
      await whenSettled()
      expect(focusEditor).toHaveBeenCalledTimes(preserves ? 0 : 1)
    } finally {
      wrapper.unmount()
      await host.clear()
    }
  }
)
