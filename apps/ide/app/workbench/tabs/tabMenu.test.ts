// @vitest-environment jsdom
import { setContext } from '@solidjs/signals'
import { expect, it } from 'vitest'
import { groupActions } from '../../../test/editorWorkspace'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { mountOwner } from '../../../test/owner'
import type { EditorGroupInput } from '~/workbench/editor/groupInput'
import { createFileTab } from './ideTabs'
import { TabGroupsKey } from './tabGroups'
import { TabHost } from '~/workbench/editor/tabHost'
import { createTabLabels } from './tabLabels'
import { createTabMenu } from './tabMenu'

it('places group close actions before the group controls', async () => {
  const host = new TabHost({ registry: createEditorDefinitionRegistry([]) })
  const first = createFileTab({ id: 'first', path: 'a.json' })
  const second = createFileTab({ id: 'second', path: 'b.json' })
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
    canSplitTab: () => false,
    otherGroups: [],
    tabHost: host
  } as unknown as EditorGroupInput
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
    const group = createTabMenu(props, createTabLabels(props), actions, {
      groupActionContext: () => ({ hasProject: true, dirtyCount: 0, editorFocused: true }),
      toggleTabGroup() {},
      reloadPreviewForTab() {},
      moveTabBy: () => false
    })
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
