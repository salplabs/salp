import { afterEach, describe, expect, it } from 'vitest'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { createFileTab, createMediaTab } from './ideTabs'

const workspaces: ReturnType<typeof useIdeWorkspace>[] = []
afterEach(async () => {
  for (const workspace of workspaces.splice(0)) await workspace.disposeActivation()
})
function setup() {
  const workspace = useIdeWorkspace()
  workspaces.push(workspace)
  const open = (path: string) => workspace.open({ path, content: '{}', preview: false }).tab
  return { workspace, open, groups: workspace.tabGroups }
}

describe('first-class workspace tab groups', () => {
  it.each([false, true])(
    'isolates close boundaries from recovered layouts (new boundary: %s)',
    newBoundary => {
      const { workspace, open, groups } = setup()
      const a = open('a.json')
      const b = open('b.json')
      groups.merge(a.id, b.id)
      const record = groups.groupForTab(a.id)!
      groups.linkSaved(record.id, 'bookmark')
      const releaseOld = groups.beginClose(record.tabIds)
      const snapshot = groups.snapshot()
      workspace.groupStore.restoreLayout(
        workspace.snapshot().groups,
        workspace.snapshot().tabs,
        workspace.snapshot().focusedGroupId,
        snapshot
      )
      const releaseNew = newBoundary ? groups.beginClose(groups.get(record.id)!.tabIds) : null
      const changes: string[][] = []
      const stop = groups.onMembershipChange(change =>
        changes.push(change.tabs.map(tab => tab.path))
      )
      releaseOld()
      workspace.closeTab(a.id)
      expect(changes).toEqual(newBoundary ? [] : [['b.json']])
      releaseNew?.()
      stop()
    }
  )

  it('remembers a feature selection without creating a singleton group, then groups the second opened member', async () => {
    const { workspace, open, groups } = setup()
    const first = open('first.json')
    groups.selectGroup(first.id, 'feature:first', 'demo:first')
    expect(groups.list()).toEqual([])
    expect(groups.groupForTab(first.id)).toBeNull()
    expect(groups.groupKey(first.id)).toBe('feature:first')
    expect(groups.renderSections(workspace.snapshot().focusedGroupId)[0]).toMatchObject({
      group: null,
      tabs: [first]
    })
    await groups.switchMember(first.id, () => open('second.json').id)
    expect(groups.groupForTab(first.id)).toMatchObject({
      label: 'demo:first',
      featureKey: 'feature:first',
      tabIds: [first.id, (workspace.groupStore.getActiveTab() ?? null)!.id]
    })
  })

  it.each(['close', 'detach', 'move'] as const)(
    'dissolves a two-member group after a member is removed by %s',
    action => {
      const { workspace, open, groups } = setup()
      const first = open('first.json')
      const second = open('second.json')
      groups.merge(first.id, second.id)
      const record = groups.groupForTab(first.id)!
      groups.rename(record.id, 'Grouped Files')
      if (action === 'close') workspace.closeTab(second.id)
      if (action === 'detach') groups.detach(second.id)
      if (action === 'move')
        workspace.moveTab(
          second.id,
          workspace.createGroupBeside(workspace.snapshot().focusedGroupId, 'after')!
        )
      expect(groups.get(record.id)).toBeNull()
      expect(groups.groupForTab(first.id)).toBeNull()
      expect(first.groupMemberPath).toBeUndefined()
      expect(
        groups
          .renderSections(
            workspace.snapshot().groups.find(pane => pane.tabIds.includes(first.id))!.id
          )
          .find(section => section.tabs.some(tab => tab.id === first.id))
      ).toMatchObject({ group: null, collapsed: false })
    }
  )

  it('creates a custom group by merging canonical tabs and renders its expanded members', () => {
    const { workspace, open, groups } = setup()
    const first = open('first.json')
    const second = open('second.json')
    expect(groups.merge(first.id, second.id)).toBe(true)
    const record = groups.groupForTab(first.id)!
    expect(record).toMatchObject({
      label: 'Tab Group',
      featureKey: null,
      expanded: true,
      tabIds: [second.id, first.id]
    })
    expect(groups.groupForTab(second.id)).toBe(record)
    expect(groups.renderSections(workspace.snapshot().focusedGroupId)).toEqual([
      expect.objectContaining({
        id: record.id,
        group: record,
        collapsed: false,
        tabs: [second, first]
      })
    ])
    expect(workspace.snapshot().tabs).toHaveLength(2)
  })

  it('collapses to the last selected member and preserves its two most recent active icons', () => {
    const { workspace, open, groups } = setup()
    const first = open('first.json')
    const second = open('second.json')
    const third = open('third.json')
    groups.merge(first.id, second.id)
    groups.merge(third.id, second.id)
    const record = groups.groupForTab(first.id)!
    expect(groups.get(record.id)!.recentTabIds).toEqual([third.id, first.id])
    workspace.setActiveTab(workspace.snapshot().focusedGroupId, second.id)
    expect(groups.get(record.id)!.recentTabIds).toEqual([second.id, third.id])
    groups.toggleExpanded(record.id)
    open('notes.json')
    const section = groups
      .renderSections(workspace.snapshot().focusedGroupId)
      .find(entry => entry.group)!
    expect(section).toMatchObject({ collapsed: true, tabs: [second] })
    expect(groups.get(record.id)!.recentTabIds).toEqual([second.id, third.id])
    groups.toggleExpanded(record.id)
    expect(groups.renderSections(workspace.snapshot().focusedGroupId)[0]?.tabs).toHaveLength(3)
  })

  it('closes an expanded member individually and a collapsed group as a whole', () => {
    const { open, groups, workspace } = setup()
    const first = open('first.json')
    const second = open('second.json')
    groups.merge(first.id, second.id)
    const record = groups.groupForTab(first.id)!
    expect(groups.closeTabIds(first.id)).toEqual([first.id])
    groups.toggleExpanded(record.id)
    expect(groups.closeTabIds(first.id)).toEqual([second.id, first.id])
    workspace.closeTab(first.id)
    expect(groups.groupForTab(second.id)).toBeNull()
    expect(groups.get(record.id)).toBeNull()
    expect(second.groupMemberPath).toBeUndefined()
    workspace.closeTab(second.id)
    expect(groups.list()).toEqual([])
  })

  it('merges every member of a collapsed source and converts a feature group into a custom group', () => {
    const { workspace, open, groups } = setup()
    const a = open('a.json')
    const b = open('b.json')
    groups.merge(a.id, b.id)
    const source = groups.groupForTab(a.id)!
    groups.toggleExpanded(source.id)
    const c = open('c.json')
    groups.selectGroup(c.id, 'feature:c', 'demo:c')
    expect(groups.groupForTab(c.id)).toBeNull()
    expect(groups.merge(a.id, c.id)).toBe(true)
    const target = groups.groupForTab(c.id)!
    expect(groups.get(source.id)).toBeNull()
    expect(target).toMatchObject({
      label: 'Tab Group',
      featureKey: null,
      tabIds: [c.id, b.id, a.id]
    })
    expect(workspace.snapshot().tabs).toHaveLength(3)
    expect(groups.get(target.id)!.recentTabIds[0]).toBe(a.id)
  })

  it('moves an expanded member separately and a collapsed group with every retained source', () => {
    const { workspace, open, groups } = setup()
    const a = open('a.json')
    const b = open('b.json')
    const c = open('c.json')
    groups.merge(a.id, b.id)
    groups.merge(c.id, b.id)
    const home = workspace.snapshot().focusedGroupId
    const record = groups.groupForTab(a.id)!
    const other = workspace.createGroupBeside(home, 'after')!
    workspace.moveTab(a.id, other)
    expect(groups.groupForTab(a.id)).toBeNull()
    expect(record.tabIds).toEqual([b.id, c.id])
    groups.toggleExpanded(record.id)
    workspace.moveTab(b.id, other, 0)
    expect(record.paneId).toBe(other)
    expect(groups.groupForTab(b.id)).toBe(record)
    expect(workspace.snapshot().groups).toHaveLength(1)
    expect(workspace.getResource('a.json')).toBeDefined()
    expect(workspace.getResource('b.json')).toBeDefined()
  })

  it('reorders members inside an expanded group while retaining membership', () => {
    const { workspace, open, groups } = setup()
    const a = open('a.json')
    const b = open('b.json')
    const c = open('c.json')
    groups.merge(a.id, b.id)
    groups.merge(c.id, b.id)
    const record = groups.groupForTab(a.id)!
    workspace.moveTab(c.id, workspace.snapshot().focusedGroupId, 0)
    expect(groups.groupForTab(c.id)).toBe(record)
    expect(
      groups.renderSections(workspace.snapshot().focusedGroupId)[0]?.tabs.map(tab => tab.id)
    ).toEqual([c.id, b.id, a.id])
    workspace.moveTab(c.id, workspace.snapshot().focusedGroupId, 3)
    expect(groups.groupForTab(c.id)).toBe(record)
    expect(
      groups.renderSections(workspace.snapshot().focusedGroupId)[0]?.tabs.map(tab => tab.id)
    ).toEqual([b.id, a.id, c.id])
  })

  it('reopens a grouped source in its original pane without replacing its dirty canonical resource', async () => {
    const { workspace, open, groups } = setup()
    const a = open('a.json')
    const b = open('b.json')
    groups.merge(a.id, b.id)
    const home = workspace.snapshot().focusedGroupId
    const resource = workspace.getResource(a.path)!
    await resource.commit('{"unsaved":true}')
    const other = workspace.createGroupBeside(home, 'after')!
    const again = workspace.open({ path: a.path, content: 'old disk source', preview: false })
    expect(again.tab.id).toBe(a.id)
    expect(workspace.snapshot().focusedGroupId).toBe(home)
    expect(workspace.getResource(a.path)).toBe(resource)
    expect(resource.source.value).toBe('{"unsaved":true}')
    expect(workspace.snapshot().tabs).toHaveLength(2)
    workspace.focusGroup(other)
    const independent = workspace.open({
      path: a.path,
      content: 'old disk source',
      preview: false,
      reuseAcrossGroups: false
    })
    expect(independent.tab.id).not.toBe(a.id)
    expect(workspace.snapshot().focusedGroupId).toBe(other)
    expect(workspace.getResource(a.path)).toBe(resource)
  })

  it.each(['activatePath', 'open'] as const)(
    'keeps a shared file in the current tab group through %s',
    async method => {
      const { workspace, open, groups } = setup()
      const sharedA = open('shared.json')
      const a = open('a.json')
      const b = open('b.json')
      const sharedB = createFileTab({
        path: sharedA.path,
        preview: false
      })
      const paneId = workspace.snapshot().focusedGroupId
      workspace.groupStore.restoreLayout(
        [{ id: paneId, tabIds: [sharedA.id, a.id, sharedB.id, b.id], activeTabId: b.id }],
        [sharedA, a, sharedB, b],
        paneId,
        [
          {
            id: 'group-a',
            paneId,
            label: 'A',
            featureKey: null,
            tabIds: [sharedA.id, a.id],
            expanded: false,
            recentTabIds: [a.id, sharedA.id]
          },
          {
            id: 'group-b',
            paneId,
            label: 'B',
            featureKey: null,
            tabIds: [sharedB.id, b.id],
            expanded: false,
            recentTabIds: [b.id, sharedB.id]
          }
        ]
      )
      const resource = workspace.getResource(sharedA.path)!
      await resource.commit('{"unsaved":true}', { allowInvalid: true })
      const activate = () =>
        method === 'activatePath'
          ? groups.activatePath(sharedA.path, 'file')
          : workspace.open({ path: sharedA.path, content: 'stale disk source', preview: false }).tab
              .id

      for (const [active, expected] of [
        [b, sharedB],
        [a, sharedA],
        [sharedB, sharedB]
      ]) {
        workspace.setActiveTab(paneId, active!.id)
        expect(activate()).toBe(expected!.id)
        expect((workspace.groupStore.getActiveTab() ?? null)?.id).toBe(expected!.id)
      }
      expect(groups.get('group-a')?.tabIds).toEqual([sharedA.id, a.id])
      expect(groups.get('group-b')?.tabIds).toEqual([sharedB.id, b.id])
      expect(workspace.snapshot().tabs).toHaveLength(4)
      expect(workspace.resources.forPath(sharedA.path)).toEqual([resource])
      expect(resource.source.value).toBe('{"unsaved":true}')
    }
  )

  it('honors the requested view kind before the active view for a shared source', () => {
    const { workspace, open, groups } = setup()
    const file = open('shared.json')
    const other = open('other.json')
    const audio = createMediaTab({ path: file.path, preview: false })
    const paneId = workspace.snapshot().focusedGroupId
    workspace.groupStore.restoreLayout(
      [{ id: paneId, tabIds: [file.id, other.id, audio.id], activeTabId: audio.id }],
      [file, other, audio],
      paneId,
      [
        {
          id: 'mixed',
          paneId,
          label: 'Mixed views',
          featureKey: null,
          tabIds: [file.id, other.id, audio.id],
          expanded: false,
          recentTabIds: [audio.id, file.id]
        }
      ]
    )
    expect(groups.activatePath(file.path, 'file')).toBe(file.id)
    expect(workspace.open({ path: file.path, content: '{}', preview: false }).tab.id).toBe(file.id)
    expect(groups.activatePath(file.path, 'audio')).toBe(audio.id)
    expect(groups.activatePath(file.path)).toBe(audio.id)
    expect(workspace.snapshot().tabs).toHaveLength(3)
  })

  it('activates the exact requested retained view in its owning group and pane', () => {
    const { workspace, open, groups } = setup()
    const a = open('a.json')
    const b = open('b.json')
    groups.merge(a.id, b.id)
    const home = workspace.snapshot().focusedGroupId
    const other = workspace.createGroupBeside(home, 'after')!
    const c = open('c.json')
    expect(groups.activateMember(c.id, a.id)).toBe(true)
    expect(workspace.snapshot().focusedGroupId).toBe(home)
    expect((workspace.groupStore.getActiveTab() ?? null)?.id).toBe(a.id)
    expect(groups.activatePath(b.path)).toBe(b.id)
    expect((workspace.groupStore.getActiveTab() ?? null)?.id).toBe(b.id)
    expect(workspace.groupStore.getGroup(other)?.tabIds).toEqual([c.id])
  })

  it('restores explicit group names, expansion and recent members without acquiring editor panes', () => {
    const { workspace, open, groups } = setup()
    const a = open('a.json')
    const b = open('b.json')
    groups.merge(a.id, b.id)
    const record = groups.groupForTab(a.id)!
    groups.rename(record.id, 'My Files')
    workspace.setActiveTab(workspace.snapshot().focusedGroupId, b.id)
    groups.toggleExpanded(record.id)
    const saved = JSON.parse(JSON.stringify(groups.snapshot()))
    const tabs = workspace.snapshot().tabs
    workspace.groupStore.restoreLayout(
      workspace.snapshot().groups,
      tabs,
      workspace.snapshot().focusedGroupId,
      saved
    )
    expect(groups.groupForTab(a.id)).toMatchObject({
      label: 'My Files',
      expanded: false,
      recentTabIds: [b.id, a.id]
    })
    expect(groups.snapshot()).toEqual(saved)
    expect(workspace.tabHost.get(a.id)).toBeUndefined()
  })

  it('ignores invalid or duplicate persisted membership without hiding canonical tabs', () => {
    const { workspace, groups } = setup()
    const a = createFileTab({ id: 'a', path: 'a.json' })
    const b = createFileTab({ id: 'b', path: 'b.json' })
    workspace.groupStore.restoreLayout(
      [{ id: 'pane', tabIds: ['a', 'b'], activeTabId: 'a' }],
      [a, b],
      'pane',
      [
        {
          id: 'valid',
          paneId: 'pane',
          label: 'Files',
          featureKey: null,
          tabIds: ['a', 'missing'],
          expanded: true,
          recentTabIds: ['missing', 'a']
        },
        {
          id: 'duplicate',
          paneId: 'pane',
          label: 'Other',
          featureKey: null,
          tabIds: ['a'],
          expanded: false,
          recentTabIds: ['a']
        }
      ]
    )
    expect(groups.list()).toHaveLength(0)
    expect(groups.get('valid')).toBeNull()
    expect(
      groups
        .renderSections('pane')
        .flatMap(section => section.tabs)
        .map(tab => tab.id)
    ).toEqual(['a', 'b'])
  })

  it('removes group records when clean preview members are replaced', () => {
    const { workspace, open, groups } = setup()
    const a = open('a.json')
    const b = open('b.json')
    groups.merge(a.id, b.id)
    const record = groups.groupForTab(a.id)!
    workspace.unpinTab(a.id)
    workspace.open({ path: 'preview.json', content: '{}', preview: true })
    expect(groups.get(record.id)).toBeNull()
    expect(groups.list()).toEqual([])
    expect(workspace.snapshot().tabs.map(tab => tab.path)).toEqual(['preview.json'])
  })
  it('renames custom groups while preserving feature-defined names', async () => {
    const { workspace, open, groups } = setup()
    const a = open('a.json')
    groups.selectGroup(a.id, 'feature:a', 'demo:a')
    await groups.switchMember(a.id, () => open('b.json').id)
    const record = groups.groupForTab(a.id)!
    expect(groups.rename(record.id, 'Changed feature')).toBe(false)
    expect(record.label).toBe('demo:a')
    const c = open('c.json')
    groups.merge(c.id, a.id)
    expect(groups.rename(record.id, ' Custom Work ')).toBe(true)
    expect(record.label).toBe('Custom Work')
    expect(groups.rename(record.id, ' ')).toBe(false)
    expect(workspace.snapshot().tabs).toHaveLength(3)
  })

  it('adopts an edge-dropped file into an expanded group at the visible member position', () => {
    const { workspace, open, groups } = setup()
    const a = open('a.json')
    const b = open('b.json')
    groups.merge(a.id, b.id)
    const record = groups.groupForTab(a.id)!
    const c = open('c.json')
    workspace.moveTab(c.id, record.paneId, 1, record.id)
    expect(record.tabIds).toEqual([b.id, c.id, a.id])
    expect(groups.renderSections(record.paneId)[0]?.tabs.map(tab => tab.id)).toEqual(record.tabIds)
    workspace.moveTab(c.id, record.paneId, 3, record.id)
    expect(record.tabIds).toEqual([b.id, a.id, c.id])
    expect(workspace.snapshot().tabs).toHaveLength(3)
  })

  it.each(['same', 'other'] as const)(
    'detaches an expanded member dropped on the %s pane background',
    placement => {
      const { workspace, open, groups } = setup()
      const a = open('a.json')
      const b = open('b.json')
      groups.merge(a.id, b.id)
      const record = groups.groupForTab(a.id)!
      const paneId =
        placement === 'same' ? record.paneId : workspace.createGroupBeside(record.paneId, 'after')!
      workspace.moveTab(a.id, paneId, undefined, null)
      expect(groups.list()).toEqual([])
      expect(groups.groupForTab(a.id)).toBeNull()
      expect(groups.groupForTab(b.id)).toBeNull()
      expect(workspace.groupStore.getGroup(paneId)?.tabIds).toContain(a.id)
      expect(workspace.getResource(a.path)).toBeDefined()
      expect(workspace.getResource(b.path)).toBeDefined()
    }
  )

  it('moves a collapsed group into an expanded group across panes without losing canonical sources', async () => {
    const { workspace, open, groups } = setup()
    const a = open('a.json')
    const b = open('b.json')
    groups.merge(a.id, b.id)
    const source = groups.groupForTab(a.id)!
    groups.toggleExpanded(source.id)
    const resource = workspace.getResource(a.path)!
    await resource.commit('retained edit', { allowInvalid: true })
    const other = workspace.createGroupBeside(source.paneId, 'after')!
    const c = open('c.json')
    const d = open('d.json')
    groups.merge(c.id, d.id)
    const target = groups.groupForTab(c.id)!
    workspace.moveTab(a.id, other, 1, target.id)
    expect(groups.get(source.id)).toBeNull()
    expect(target.tabIds).toEqual([d.id, b.id, a.id, c.id])
    expect(groups.list()).toHaveLength(1)
    expect(workspace.snapshot().groups).toHaveLength(1)
    expect(workspace.getResource(a.path)).toBe(resource)
    expect(resource.source.value).toBe('retained edit')
    await resource.undo()
    expect(resource.source.value).toBe('{}')
  })
})

it('keeps the surviving layout and its active view when a recovered member closes', () => {
  const { workspace, open, groups } = setup()
  const tabs = ['one', 'two', 'three'].map(name => open(name + '.json'))
  const [a, b, c] = tabs.map(tab => tab.id) as [string, string, string]
  const pane = workspace.groupStore.getFocusedGroupId()
  groups.assemble([a, b, c], {
    label: 'Collection',
    featureKey: null,
    expanded: true,
    activeTabId: b
  })
  const group = groups.groupForTab(a)!
  groups.linkSaved(group.id, 'saved')
  const layout = workspace.snapshot()
  workspace.groupStore.restoreLayout(layout.groups, layout.tabs, pane, groups.snapshot())
  const changes: string[][] = []
  const stop = groups.onMembershipChange(change => changes.push(change.group.tabIds))
  workspace.closeTab(b)
  expect(changes).toEqual([[a, c]])
  expect(groups.groupForTab(c)).toMatchObject({ savedGroupId: 'saved', recentTabIds: [c] })
  expect(workspace.groupStore.getActiveTab()?.id).toBe(c)
  const finish = groups.beginClose([a, c])
  workspace.closeTab(a)
  workspace.closeTab(c)
  finish()
  stop()
  expect(changes).toEqual([[a, c]])
})

it('keeps the old group when its original anchor starts another group', async () => {
  const { open, groups } = setup()
  const a = open('a.json')
  await groups.switchMember(a.id, () => open('b.json').id)
  await groups.switchMember(a.id, () => open('c.json').id)
  const original = groups.groupForTab(a.id)!
  groups.detach(a.id)
  const remaining = [...original.tabIds]
  const sections = groups.renderSections(original.paneId)
  expect(new Set(sections.map(section => section.id)).size).toBe(2)
  await groups.switchMember(a.id, () => open('d.json').id)
  expect(groups.get(original.id)).toBe(original)
  expect(groups.groupForTab(a.id)).not.toBe(original)
  expect(original.tabIds).toEqual(remaining)
  for (const id of remaining) expect(groups.groupForTab(id)).toBe(original)
})
