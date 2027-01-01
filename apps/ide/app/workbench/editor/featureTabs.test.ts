import { afterEach, describe, expect, it, vi } from 'vitest'
import { tabGroupMemberPath, recoveryFeatureSlot } from './tabGroups'
import { useIdeWorkspace } from './useIdeWorkspace'
import { EditorGroupStore } from './ideGroups'
import { createFileTab } from './ideTabs'
import { createFeatureCompositeProbe, reuseFeatureCompositeProbe } from './featureTabTestFixtures'

const workspaces: ReturnType<typeof useIdeWorkspace>[] = []
afterEach(async () => {
  for (const workspace of workspaces.splice(0)) await workspace.clear()
  vi.restoreAllMocks()
})
function setup() {
  const workspace = useIdeWorkspace()
  workspaces.push(workspace)
  const first = workspace.open({ path: 'BP/entities/cow.json', content: '{}', preview: false }).tab
  const open = (path: string) => workspace.open({ path, content: '{}', preview: false }).tab.id
  return { workspace, first, open, slots: workspace.tabGroups }
}

describe('feature tab slots', () => {
  it('switches a single visible slot without releasing canonical drafts, history or view state', async () => {
    const { workspace, slots, first, open } = setup()
    const source = workspace.getResource(first.path)!
    await source.flush()
    await source.commit('{"edited":true}')
    workspace.tabState.set(first.id, { cursor: 23, scroll: 100 })
    slots.selectGroup(first.id, 'cow', 'demo:cow')
    const release = vi.spyOn(workspace.tabHost, 'release')
    expect(await slots.switchMember(first.id, () => open('RP/entity/cow.json'))).toBe(true)
    const child = (workspace.groupStore.getActiveTab() ?? null)!
    expect(child.id).not.toBe(first.id)
    expect(slots.memberTabIds(child.id)).toEqual([first.id, child.id])
    expect(slots.visibleTabs(workspace.snapshot().focusedGroupId).map(tab => tab.id)).toEqual([
      child.id
    ])
    expect(slots.groupKey(child.id)).toBe('cow')
    expect(child.featureSlot?.groupLabel).toBe('demo:cow')
    expect(slots.isDirty(child.id)).toBe(true)
    expect(workspace.getResource(first.path)).toBe(source)
    expect(workspace.tabState.get(first.id)).toEqual({ cursor: 23, scroll: 100 })
    expect(release).not.toHaveBeenCalled()
    expect(await slots.switchMember(child.id, () => first.id)).toBe(true)
    expect((workspace.groupStore.getActiveTab() ?? null)?.id).toBe(first.id)
    expect(source.source.value).toBe('{"edited":true}')
    await source.undo()
    expect(source.source.value).toBe('{}')
  })

  it('keeps the slot position and last representative while other tabs activate', async () => {
    const { workspace, slots, first, open } = setup()
    const separate = open('notes.json')
    workspace.setActiveTab(workspace.snapshot().focusedGroupId, first.id)
    await slots.switchMember(first.id, () => open('RP/models/cow.json'))
    const selected = (workspace.groupStore.getActiveTab() ?? null)!.id
    workspace.setActiveTab(workspace.snapshot().focusedGroupId, separate)
    expect(slots.visibleTabs(workspace.snapshot().focusedGroupId).map(tab => tab.id)).toEqual([
      selected,
      separate
    ])
    expect(workspace.groupStore.listTabs()).toHaveLength(3)
    workspace.moveTab(selected, workspace.snapshot().focusedGroupId, 2)
    expect(slots.visibleTabs(workspace.snapshot().focusedGroupId).map(tab => tab.id)).toEqual([
      separate,
      selected
    ])
  })

  it('keeps a directly reopened retained file as the representative after another tab activates', async () => {
    const { workspace, slots, first, open } = setup()
    await slots.switchMember(first.id, () => open('RP/entity/cow.json'))
    open(first.path)
    const separate = open('notes.json')
    expect(slots.visibleTabs(workspace.snapshot().focusedGroupId).map(tab => tab.id)).toEqual([
      first.id,
      separate
    ])
  })

  it('retains composite source views with one primary path as distinct selected members', async () => {
    const { workspace, slots, first } = setup()
    slots.selectGroup(first.id, 'cow', 'demo:cow')
    const primary = 'RP/entity/cow.json'
    const openAnimation = (path: string) =>
      workspace.openEditorTab(
        createFeatureCompositeProbe({ path: primary, memberSource: path, preview: false }),
        tab => reuseFeatureCompositeProbe(tab, { path: primary, memberSource: path }),
        { preserveViewIdentity: true }
      ).tab.id
    await slots.switchMember(
      first.id,
      () => openAnimation('RP/animations/walk.json'),
      undefined,
      'RP/animations/walk.json'
    )
    const walking = (workspace.groupStore.getActiveTab() ?? null)!
    expect(tabGroupMemberPath(walking)).toBe('RP/animations/walk.json')
    await slots.switchMember(
      walking.id,
      () => openAnimation('RP/animations/idle.json'),
      undefined,
      'RP/animations/idle.json'
    )
    const idle = (workspace.groupStore.getActiveTab() ?? null)!
    expect(idle.id).not.toBe(walking.id)
    expect(slots.memberPath(idle.id)).toBe('RP/animations/idle.json')
    expect(slots.memberPath(walking.id)).toBe('RP/animations/walk.json')
    expect(slots.visibleTabs(workspace.snapshot().focusedGroupId)).toHaveLength(1)
    await slots.switchMember(
      idle.id,
      () => openAnimation('RP/animations/walk.json'),
      undefined,
      'RP/animations/walk.json'
    )
    expect((workspace.groupStore.getActiveTab() ?? null)?.id).toBe(walking.id)
    expect(workspace.snapshot().tabs).toHaveLength(3)
    workspace.remapPath('RP/animations', 'RP/motion')
    expect(slots.memberPath(walking.id)).toBe('RP/motion/walk.json')
    expect(workspace.groupStore.getTab(idle.id)).toMatchObject({
      memberSource: 'RP/motion/idle.json'
    })
  })

  it('adopts an already open media view without duplicating its lease', async () => {
    const { workspace, slots, first } = setup()
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const original = workspace.openMedia({
      path: 'RP/sounds/cow.ogg',
      kind: 'audio',
      objectUrl: 'blob:shared-audio',
      mime: 'audio/ogg',
      preview: false
    }).tab
    await slots.switchMember(first.id, () => original.id)
    const child = (workspace.groupStore.getActiveTab() ?? null)!
    expect(child.id).toBe(original.id)
    expect(workspace.snapshot().tabs).toHaveLength(2)
    workspace.closeTab(child.id)
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:shared-audio')
  })

  it('activates a shared member in its existing group without duplicating or retargeting it', async () => {
    const { workspace, slots, first, open } = setup()
    slots.selectGroup(first.id, 'cow')
    const sharedId = open('shared.json')
    slots.selectGroup(sharedId, 'pig')
    await slots.switchMember(sharedId, () => open('pig-client.json'))
    workspace.tabState.set(sharedId, { cursor: 9 })
    await slots.switchMember(first.id, () => sharedId)
    const child = (workspace.groupStore.getActiveTab() ?? null)!
    expect(child.id).toBe(sharedId)
    expect(child.path).toBe('shared.json')
    expect(slots.groupKey(first.id)).toBe('cow')
    expect(slots.groupKey(sharedId)).toBe('pig')
    expect(workspace.tabState.get(sharedId)).toEqual({ cursor: 9 })
    expect(slots.visibleTabs(workspace.snapshot().focusedGroupId)).toHaveLength(2)
    expect(workspace.snapshot().documents.filter(file => file.path === 'shared.json')).toHaveLength(
      1
    )
    await slots.switchMember(first.id, () => sharedId)
    expect((workspace.groupStore.getActiveTab() ?? null)?.id).toBe(child.id)
    expect(workspace.snapshot().tabs).toHaveLength(3)
  })

  it('moves and splits all retained members while preserving selected context', async () => {
    const { workspace, slots, first, open } = setup()
    slots.selectGroup(first.id, 'cow')
    await slots.switchMember(first.id, () => open('RP/entity/cow.json'))
    const child = (workspace.groupStore.getActiveTab() ?? null)!
    expect(workspace.groupStore.canSplitRight()).toBe(false)
    expect(workspace.canSplitTabBeside(child.id, workspace.snapshot().focusedGroupId)).toBe(false)
    const other = open('notes.json')
    workspace.setActiveTab(workspace.snapshot().focusedGroupId, child.id)
    expect(workspace.splitRight()).toBe(true)
    const [left, right] = workspace.snapshot().groups
    expect(left!.tabIds).toEqual([other])
    expect(right!.tabIds).toEqual([first.id, child.id])
    expect(right!.activeTabId).toBe(child.id)
    expect(slots.groupKey(child.id)).toBe('cow')
    workspace.moveTab(child.id, left!.id, 0)
    expect(workspace.snapshot().groups).toHaveLength(1)
    expect(slots.memberTabIds(first.id)).toEqual([first.id, child.id])
    expect(slots.visibleTabs(left!.id).map(tab => tab.id)).toEqual([child.id, other])
  })

  it('pins every retained member when a hidden source becomes dirty', async () => {
    const { workspace, slots, first, open } = setup()
    await slots.switchMember(first.id, () => open('RP/entity/cow.json'))
    const child = (workspace.groupStore.getActiveTab() ?? null)!
    workspace.unpinTab(child.id)
    expect(workspace.snapshot().tabs.every(tab => tab.preview)).toBe(true)
    const editing = workspace.getResource(first.path)!.commit('{"edited":true}')
    // Semantic admission pins the complete retained group before parsing settles.
    expect(workspace.snapshot().tabs.every(tab => !tab.preview)).toBe(true)
    await editing
    workspace.unpinTab(child.id)
    expect(workspace.snapshot().tabs.every(tab => !tab.preview)).toBe(true)
    open('notes.json')
    expect(slots.memberTabIds(child.id)).toHaveLength(2)
  })

  it('closes canonical members individually without dropping retained siblings', async () => {
    const { workspace, slots, first, open } = setup()
    await slots.switchMember(first.id, () => open('RP/entity/cow.json'))
    const child = (workspace.groupStore.getActiveTab() ?? null)!
    const retained = slots.memberTabIds(child.id)
    expect(retained).toEqual([first.id, child.id])
    workspace.closeTab(child.id)
    expect(workspace.snapshot().tabs.map(tab => tab.id)).toEqual([first.id])
    expect(slots.visibleTabs(workspace.snapshot().focusedGroupId).map(tab => tab.id)).toEqual([
      first.id
    ])
    expect(workspace.getResource(first.path)).toBeDefined()
    workspace.closeTab(first.id)
    expect(workspace.snapshot().tabs).toHaveLength(0)
    expect(workspace.resources.list()).toHaveLength(0)
  })

  it('retains slot identity through rename and separates a member on explicit detach', async () => {
    const { workspace, slots, first, open } = setup()
    slots.selectGroup(first.id, 'cow')
    await slots.switchMember(first.id, () => open('RP/entity/cow.json'))
    const child = (workspace.groupStore.getActiveTab() ?? null)!
    const slotId = slots.slotId(child.id)
    workspace.remapPath('RP/entity', 'RP/entities')
    expect(child.path).toBe('RP/entities/cow.json')
    expect(slots.slotId(child.id)).toBe(slotId)
    slots.detach(first.id)
    expect(slots.visibleTabs(workspace.snapshot().focusedGroupId)).toHaveLength(2)
    expect(slots.memberTabIds(first.id)).toEqual([first.id])
    expect(slots.memberTabIds(child.id)).toEqual([child.id])
    expect(workspace.getResource(child.path)).toBeDefined()
  })

  it('rejects stale switches after close, move, context change or workspace reset', async () => {
    for (const mutation of ['close', 'move', 'move-back', 'context', 'reset'] as const) {
      const { workspace, slots, first, open } = setup()
      let finish!: (id: string) => void
      const pending = slots.switchMember(
        first.id,
        () =>
          new Promise<string>(resolve => {
            finish = resolve
          })
      )
      const child = open('RP/entity/cow.json')
      if (mutation === 'close') workspace.closeTab(first.id)
      if (mutation === 'move' || mutation === 'move-back') {
        const home = workspace.snapshot().focusedGroupId
        workspace.moveTab(first.id, workspace.createGroupBeside(home, 'after')!)
        if (mutation === 'move-back') workspace.moveTab(first.id, home)
      }
      if (mutation === 'context') slots.selectGroup(first.id, 'another-feature')
      if (mutation === 'reset') await workspace.clear()
      finish(child)
      expect(await pending).toBe(false)
      expect(slots.memberTabIds(first.id)).not.toContain(child)
    }
  })

  it('only accepts the latest overlapping member switch', async () => {
    const { workspace, slots, first, open } = setup()
    let finish!: (id: string) => void
    const earlier = slots.switchMember(
      first.id,
      () =>
        new Promise<string>(resolve => {
          finish = resolve
        })
    )
    const later = await slots.switchMember(first.id, () => open('second.json'))
    const selected = (workspace.groupStore.getActiveTab() ?? null)!.id
    const stale = open('first.json')
    finish(stale)
    expect(later).toBe(true)
    expect(await earlier).toBe(false)
    expect(slots.memberTabIds(first.id)).toEqual([first.id, selected])
    expect(slots.memberTabIds(first.id)).not.toContain(stale)
  })

  it('restores one selected representative and isolates cross-group recovery records', () => {
    const store = new EditorGroupStore()
    const first = createFileTab({ id: 'first', path: 'a.json', documentId: 'a' })
    const child = createFileTab({ id: 'child', path: 'b.json', documentId: 'b' })
    const foreign = createFileTab({ id: 'foreign', path: 'c.json', documentId: 'c' })
    for (const tab of [first, child, foreign])
      tab.featureSlot = { id: 'slot', groupKey: 'cow', selected: true }
    store.restoreLayout(
      [
        { id: 'left', tabIds: ['first', 'child'], activeTabId: 'child' },
        { id: 'right', tabIds: ['foreign'], activeTabId: 'foreign' }
      ],
      [first, child, foreign],
      'left',
      [
        {
          id: 'slot',
          paneId: 'left',
          label: 'Cow',
          featureKey: 'cow',
          tabIds: ['first', 'child', 'foreign'],
          recentTabIds: [],
          expanded: false
        }
      ]
    )
    expect(store.tabGroups.visibleTabs('left').map(tab => tab.id)).toEqual(['child'])
    expect(store.getTab('first')?.featureSlot?.selected).toBe(false)
    expect(store.getTab('foreign')?.featureSlot).toBeUndefined()
    expect(store.tabGroups.visibleTabs('right').map(tab => tab.id)).toEqual(['foreign'])
  })

  it('accepts only bounded serializable slot records from recovery', () => {
    expect(
      recoveryFeatureSlot({ id: 'slot', groupKey: 'cow', selected: true, injected: 'ignored' })
    ).toEqual({ id: 'slot', groupKey: 'cow', selected: true })
    for (const invalid of [
      null,
      {},
      { id: '', groupKey: null, selected: true },
      { id: 'slot', selected: true },
      { id: 'slot', groupKey: {}, selected: true }
    ]) {
      expect(recoveryFeatureSlot(invalid)).toBeUndefined()
    }
  })
})
