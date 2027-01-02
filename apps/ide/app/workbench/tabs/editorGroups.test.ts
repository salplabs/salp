import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { editorCatalog } from '../../../test/editors'
import { describe, expect, it, vi } from 'vitest'
import { EditorGroupStore, MAX_EDITOR_GROUPS } from './editorGroups'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { createAgentTab, createAgentReviewTab } from '~/workbench/agent/agentContracts'
import { createFileTab, createMediaTab, createDiffTab } from './editorTabs'
import { createEffect, createMemo } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import { whenSettled as settledTick } from '~/shared/settled'

describe('EditorGroupStore', () => {
  it.each(['file', 'audio', 'diff', 'editor'] as const)(
    'pins a dirty preview at %s admission without reactive settlement',
    kind => {
      const dirty = new Set<string>()
      const groups = new EditorGroupStore(editorCatalog().tabs, { isDirtyNow: id => dirty.has(id) })
      const original = groups.openTab(createFileTab({ path: 'edited.ts' })).tab
      dirty.add(original.id)
      const next =
        kind === 'file'
          ? groups.openTab(createFileTab({ path: 'next.ts' }))
          : kind === 'audio'
            ? groups.openTab(createMediaTab({ path: 'next.ogg' }))
            : kind === 'diff'
              ? groups.openTab(createDiffTab({ path: 'next.ts', patch: 'diff', staged: false }))
              : groups.openTab(createFileTab({ path: 'next.ts' }))
      expect(next.replaced).toEqual([])
      expect(groups.getTab(original.id)?.preview).toBe(false)
      expect(groups.listTabs().map(tab => tab.id)).toContain(original.id)
    }
  )

  it.each(['file', 'media', 'editor'] as const)(
    'opens and reuses background %s previews without selecting or replacing the active preview',
    async kind => {
      const groups = new EditorGroupStore(editorCatalog().tabs)
      const visible = groups.openTab(createFileTab({ path: 'visible.ts' })).tab
      const changed = vi.fn()
      const owner = createLifetime()
      const active = owner.run(() =>
        createMemo(() => {
          const state = groups.read(),
            pane = state.groups.find(group => group.id === state.focusedGroupId)
          return [state.focusedGroupId, pane?.activeTabId].join('\0')
        })
      )
      owner.run(() => createEffect(active, changed))
      await settledTick()
      changed.mockClear()
      const activated = vi.spyOn(groups.tabGroups, 'recordActivation')
      const open = (path: string, preview = true, activate = false) =>
        kind === 'file'
          ? groups.openTab(createFileTab({ path, preview }), undefined, { activate })
          : kind === 'media'
            ? groups.openTab(createMediaTab({ path, preview }), undefined, { activate })
            : groups.openTab(createFileTab({ path, preview }), undefined, { activate })
      try {
        const first = open('background-one')
        const second = open('background-two')
        expect(second.replaced.map(tab => tab.id)).toEqual([first.tab.id])
        expect(groups.getTab(visible.id)).toBeDefined()
        expect(open('background-two', false).tab.id).toBe(second.tab.id)
        await settledTick()
        expect(groups.getActiveTab()?.id).toBe(visible.id)
        expect(groups.getTab(second.tab.id)?.preview).toBe(false)
        expect(changed).not.toHaveBeenCalled()
        expect(activated).not.toHaveBeenCalled()
        open('background-two', false, true)
        expect(groups.getActiveTab()?.id).toBe(second.tab.id)
        expect(activated).toHaveBeenCalledOnce()
      } finally {
        owner.dispose()
      }
    }
  )

  it('reuses source editors across panes in the background without changing focus or recent member order', async () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const left = groups.getFocusedGroupId()
    const first = groups.openTab(createFileTab({ path: 'one', preview: false }), undefined, {
      source: 'workspace'
    }).tab
    groups.setActive(left, first.id)
    const right = groups.createGroupBeside(left, 'after')!
    const second = groups.openTab(createFileTab({ path: 'two', preview: false }), undefined, {
      source: 'workspace'
    }).tab
    groups.setActive(left, first.id)
    const changed = vi.fn()
    const owner = createLifetime()
    const active = owner.run(() =>
      createMemo(() => {
        const state = groups.read()
        return [state.focusedGroupId, ...state.groups.map(group => group.activeTabId)].join('\0')
      })
    )
    owner.run(() => createEffect(active, changed))
    await settledTick()
    changed.mockClear()
    const activated = vi.spyOn(groups.tabGroups, 'recordActivation')
    try {
      const reused = groups.openTab(createFileTab({ path: 'two' }), undefined, {
        source: 'workspace',
        activate: false
      })
      expect(reused.tab.id).toBe(second.id)
      expect(reused.groupId).toBe(right)
      groups.openTab(createFileTab({ path: 'three' }), undefined, {
        source: 'workspace',
        activate: false
      })
      await settledTick()
      expect(groups.getActiveTab()?.id).toBe(first.id)
      expect(changed).not.toHaveBeenCalled()
      expect(activated).not.toHaveBeenCalled()
    } finally {
      owner.dispose()
    }
  })

  it('reuses an agent thread tab and keeps its title in step', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const first = groups.openTab(createAgentTab({ threadId: 'thread-1', title: 'New thread' })).tab
    const again = groups.openTab(
      createAgentTab({ threadId: 'thread-1', title: 'Where do cows spawn?' })
    ).tab

    expect(again.id).toBe(first.id)
    expect(again.kind).toBe('agent')
    expect(again.title).toBe('Where do cows spawn?')
    expect(again.preview).toBe(false)
    expect(groups.listTabs()).toHaveLength(1)
    groups.retitleAgent('thread-1', 'Cows')
    expect(groups.listTabs()[0]?.title).toBe('Cows')
  })

  it('opens agent reviews as one preview tab per thread that switches file in place', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const preview = groups.openTab(createFileTab({ path: 'preview.ts' })).tab
    const first = groups.openTab(
      createAgentReviewTab({ threadId: 'thread-1', file: 'BP/entities/cow.json' })
    )
    expect(first.replaced.map(tab => tab.id)).toEqual([preview.id])
    expect(first.tab).toMatchObject({
      kind: 'agent-review',
      file: 'BP/entities/cow.json',
      title: 'Review · cow.json',
      preview: true,
      path: ''
    })
    const next = groups.openTab(
      createAgentReviewTab({ threadId: 'thread-1', file: 'RP/textures/cow.png' })
    )
    expect(next.tab.id).toBe(first.tab.id)
    expect(next.tab).toMatchObject({ file: 'RP/textures/cow.png', title: 'Review · cow.png' })
    // A later preview replaces the review like any other preview tab.
    const file = groups.openTab(createFileTab({ path: 'next.ts' }))
    expect(file.replaced.map(tab => tab.id)).toEqual([first.tab.id])
  })

  it('opens file tabs in the focused group with per-group preview replacement', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'a.ts' }
    const b = { path: 'b.ts' }

    groups.openTab(createFileTab({ path: a.path, preview: true }))
    const second = groups.openTab(createFileTab({ path: b.path, preview: true }))

    expect(groups.listTabs().map(tab => tab.kind === 'file' && tab.path)).toEqual(['b.ts'])
    expect(second.replaced).toHaveLength(1)
    expect(second.replaced[0]?.kind === 'file' && second.replaced[0].path).toBe('a.ts')
  })

  it.each(['file', 'audio', 'diff', 'editor'] as const)(
    'removes temporary tab-group membership when a %s preview replaces its members',
    kind => {
      const groups = new EditorGroupStore(editorCatalog().tabs)
      const first = groups.openTab(createFileTab({ path: 'a.ts', preview: false })).tab
      const second = groups.openTab(createFileTab({ path: 'b.ts', preview: false })).tab
      groups.tabGroups.merge(first.id, second.id)
      const record = groups.tabGroups.groupForTab(first.id)!
      expect(groups.unpinTab(first.id)).toBe(true)

      const result =
        kind === 'file'
          ? groups.openTab(createFileTab({ path: 'next.ts' }))
          : kind === 'audio'
            ? groups.openTab(createMediaTab({ path: 'next.ogg' }))
            : kind === 'diff'
              ? groups.openTab(createDiffTab({ path: 'next.ts', patch: '', staged: false }))
              : groups.openTab(createFileTab({ path: 'next.ts', preview: true }))

      expect(result.replaced.map(tab => tab.id)).toEqual(
        expect.arrayContaining([first.id, second.id])
      )
      expect(groups.listTabs()).toEqual([result.tab])
      expect(groups.tabGroups.get(record.id)).toBeNull()
      expect(groups.tabGroups.groupForTab(first.id)).toBeNull()
      expect(groups.tabGroups.groupForTab(second.id)).toBeNull()
      expect(groups.tabGroups.snapshot()).toEqual([])
    }
  )

  it('keeps pinned tabs when opening a new preview', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'a.ts' }
    const b = { path: 'b.ts' }

    groups.openTab(createFileTab({ path: a.path, preview: false }))
    groups.openTab(createFileTab({ path: b.path, preview: true }))

    expect(
      groups
        .listTabs()
        .filter(tab => tab.kind === 'file')
        .map(tab => tab.path)
        .sort()
    ).toEqual(['a.ts', 'b.ts'])
  })

  it('pins and unpins an individual tab without replacing it', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const file = { path: 'a.ts' }
    const tab = groups.openTab(createFileTab({ path: file.path, preview: true })).tab

    expect(groups.pinTab(tab.id)).toBe(true)
    expect(groups.getTab(tab.id)?.preview).toBe(false)
    expect(groups.unpinTab(tab.id)).toBe(true)
    expect(groups.getTab(tab.id)?.preview).toBe(true)
    expect(groups.listTabs()).toHaveLength(1)
  })

  it('opens temporary diff previews and refreshes the active preview', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const first = groups.openTab(
      createDiffTab({
        path: 'BP/entities/cow.json',
        patch: '@@ -1 +1 @@',
        staged: false,
        original: '{"health": 10}',
        modified: '{"health": 20}',
        texture: {
          mime: 'image/png',
          before: new Uint8Array([1, 2, 3]),
          after: new Uint8Array([4, 5, 6])
        }
      })
    ).tab
    const refreshed = groups.openTab(
      createDiffTab({
        path: 'BP/entities/cow.json',
        patch: '@@ -1 +1 @@\n+20',
        staged: false,
        original: '{"health": 10}',
        modified: '{"health": 20}',
        texture: {
          mime: 'image/png',
          before: new Uint8Array([1, 2, 3]),
          after: new Uint8Array([4, 5, 6])
        }
      })
    ).tab
    const other = groups.openTab(
      createDiffTab({
        path: 'BP/entities/pig.json',
        patch: '@@ -1 +1 @@',
        staged: false,
        original: '{"health": 10}',
        modified: '{"health": 20}'
      })
    ).tab

    expect(refreshed.id).toBe(first.id)
    expect(refreshed.patch).toContain('+20')
    expect(refreshed.texture?.after).toEqual(new Uint8Array([4, 5, 6]))
    expect(first.preview).toBe(true)
    expect(other.id).not.toBe(first.id)
    expect(groups.listTabs()).toHaveLength(1)
  })

  it('does not split when the focused group has only one tab', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'a.ts' }
    groups.openTab(createFileTab({ path: a.path, preview: false }))

    expect(groups.canSplitRight()).toBe(false)
    expect(groups.splitRight()).toBe(false)
    expect(groups.listGroups()).toHaveLength(1)
  })

  it('splits by moving the active tab into a new group', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'a.ts' }
    const b = { path: 'b.ts' }
    groups.openTab(createFileTab({ path: a.path, preview: false }))
    const tabB = groups.openTab(createFileTab({ path: b.path, preview: false })).tab

    expect(groups.canSplitRight()).toBe(true)
    expect(groups.splitRight()).toBe(true)
    expect(groups.listGroups()).toHaveLength(2)
    expect(groups.listTabs().filter(tab => tab.kind === 'file')).toHaveLength(2)
    expect(groups.getFocusedGroup().activeTabId).toBe(tabB.id)
    expect(groups.getFocusedGroup().tabIds).toEqual([tabB.id])
  })

  it('splits right up to the max group count', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const paths = ['a.ts', 'b.ts', 'c.ts', 'd.ts']
    for (const path of paths) {
      const doc = { path }
      groups.openTab(createFileTab({ path: doc.path, preview: false }))
    }

    expect(groups.splitRight()).toBe(true)
    expect(groups.listGroups()).toHaveLength(2)
    // Focused group now has the moved tab only — open more tabs there to split again.
    const left = groups.listGroups()[0]!
    groups.focusGroup(left.id)
    expect(groups.getFocusedGroup().tabIds.length).toBeGreaterThanOrEqual(2)
    expect(groups.splitRight()).toBe(true)
    expect(groups.listGroups()).toHaveLength(MAX_EDITOR_GROUPS)
    expect(groups.splitRight()).toBe(false)
  })

  it('moves tabs between groups and collapses empty groups', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'a.ts' }
    const b = { path: 'b.ts' }
    groups.openTab(createFileTab({ path: a.path, preview: false }))
    const tabB = groups.openTab(createFileTab({ path: b.path, preview: false })).tab
    groups.splitRight()
    const rightId = groups.getFocusedGroupId()
    expect(groups.listGroups()).toHaveLength(2)
    expect(groups.getFocusedGroup().tabIds).toEqual([tabB.id])

    const left = groups.listGroups().find(group => group.id !== rightId)!
    const tabA = groups.getTab(left.tabIds[0]!)!
    groups.moveTab(tabA.id, rightId)
    expect(groups.listGroups()).toHaveLength(1)
    expect(groups.listTabs().filter(tab => tab.kind === 'file')).toHaveLength(2)
  })

  it('knows no tab of a file once its only tab closes', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'a.ts' }
    const b = { path: 'b.ts' }
    groups.openTab(createFileTab({ path: a.path, preview: false }))
    groups.openTab(createFileTab({ path: b.path, preview: false }))
    groups.splitRight()

    const tabB = groups.listTabs().find(tab => tab.kind === 'file' && tab.path === 'b.ts')!
    expect(groups.closeTab(tabB.id)).toBe(tabB)
    expect(groups.referencesPath(b.path)).toBe(false)
    expect(groups.referencesPath(a.path)).toBe(true)
  })

  it('activates an existing tab in the focused group instead of duplicating', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'a.ts' }
    const b = { path: 'b.ts' }
    const tabA = groups.openTab(createFileTab({ path: a.path, preview: false })).tab
    groups.openTab(createFileTab({ path: b.path, preview: false }))

    const again = groups.openTab(createFileTab({ path: a.path, preview: true }))
    expect(again.tab.id).toBe(tabA.id)
    expect(groups.getFocusedGroup().activeTabId).toBe(tabA.id)
    expect(groups.listTabs()).toHaveLength(2)
  })

  it('keeps case-distinct authored files separate', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const upper = groups.openTab(createFileTab({ path: 'BP/A.json', preview: false })).tab
    const lower = groups.openTab(createFileTab({ path: 'BP/a.json', preview: false })).tab
    expect(upper.id).not.toBe(lower.id)
    expect(groups.findTabByPath('BP/A.json')?.tab.id).toBe(upper.id)
    expect(groups.findTabByPath('BP/a.json')?.tab.id).toBe(lower.id)
  })

  it('finds and reuses file tabs through equivalent paths', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const first = groups.openTab(
      createFileTab({ path: 'BP\\entities\\Cow.json', preview: false })
    ).tab
    const second = groups.openTab(createFileTab({ path: './BP/entities/Cow.json', preview: true }))

    expect(second.tab.id).toBe(first.id)
    expect(groups.findTabByPath('BP/entities/Cow.json')?.tab.id).toBe(first.id)
    expect(groups.listTabs().filter(tab => tab.kind === 'file')).toHaveLength(1)

    groups.remapPath(new WorkspaceMove('./BP/entities', 'RP/entities'))
    expect(
      groups
        .listTabs()
        .filter(tab => tab.kind === 'file' && sameDocumentPath(tab.path, 'RP/entities/Cow.json'))
    ).toHaveLength(1)
  })

  it('reorders tabs within a group by index', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'a.ts' }
    const b = { path: 'b.ts' }
    const c = { path: 'c.ts' }
    const tabA = groups.openTab(createFileTab({ path: a.path, preview: false })).tab
    const tabB = groups.openTab(createFileTab({ path: b.path, preview: false })).tab
    const tabC = groups.openTab(createFileTab({ path: c.path, preview: false })).tab
    const groupId = groups.getFocusedGroupId()

    groups.moveTab(tabC.id, groupId, 0)
    expect(groups.getFocusedGroup().tabIds).toEqual([tabC.id, tabA.id, tabB.id])

    // Index is relative to the pre-removal list; 3 = after the last tab.
    groups.moveTab(tabA.id, groupId, 3)
    expect(groups.getFocusedGroup().tabIds).toEqual([tabC.id, tabB.id, tabA.id])
  })

  it('moves a tab into another group at a specific index', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'a.ts' }
    const b = { path: 'b.ts' }
    const c = { path: 'c.ts' }
    const tabA = groups.openTab(createFileTab({ path: a.path, preview: false })).tab
    const tabB = groups.openTab(createFileTab({ path: b.path, preview: false })).tab
    const tabC = groups.openTab(createFileTab({ path: c.path, preview: false })).tab
    // splitRight moves the active tab (C) into a new group.
    groups.splitRight()
    const rightId = groups.getFocusedGroupId()
    const left = groups.listGroups().find(group => group.id !== rightId)!

    expect(left.tabIds).toEqual([tabA.id, tabB.id])
    expect(groups.getGroup(rightId)?.tabIds).toEqual([tabC.id])

    groups.moveTab(tabA.id, rightId, 0)
    expect(groups.getGroup(rightId)?.tabIds).toEqual([tabA.id, tabC.id])
    expect(groups.getGroup(left.id)?.tabIds).toEqual([tabB.id])
  })

  it('splits a tab beside a group and rejects sole-tab same-group no-ops', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'a.ts' }
    const b = { path: 'b.ts' }
    const tabA = groups.openTab(createFileTab({ path: a.path, preview: false })).tab
    const tabB = groups.openTab(createFileTab({ path: b.path, preview: false })).tab
    const groupId = groups.getFocusedGroupId()

    expect(groups.canSplitTabBeside(tabA.id, groupId)).toBe(true)
    expect(groups.splitTabBeside(tabA.id, groupId, 'after')).toBe(true)
    expect(groups.listGroups()).toHaveLength(2)
    const left = groups.listGroups()[0]!
    const right = groups.listGroups()[1]!
    expect(left.tabIds).toEqual([tabB.id])
    expect(right.tabIds).toEqual([tabA.id])

    expect(groups.canSplitTabBeside(tabA.id, right.id)).toBe(false)
    expect(groups.splitTabBeside(tabA.id, right.id, 'before')).toBe(false)
  })

  it('creates an empty focused group beside another for explorer splits', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'a.ts' }
    groups.openTab(createFileTab({ path: a.path, preview: false }))
    const leftId = groups.getFocusedGroupId()

    expect(groups.canCreateGroupBeside()).toBe(true)
    const rightId = groups.createGroupBeside(leftId, 'after')
    expect(rightId).toBeTruthy()
    expect(groups.listGroups()).toHaveLength(2)
    expect(groups.getFocusedGroupId()).toBe(rightId)
    expect(groups.getFocusedGroup().tabIds).toEqual([])

    const b = { path: 'b.ts' }
    groups.openTab(createFileTab({ path: b.path, preview: false }))
    expect(groups.getFocusedGroup().tabIds).toHaveLength(1)
    expect(groups.listGroups()[0]!.tabIds).toEqual(expect.arrayContaining([expect.any(String)]))
  })

  it('remaps tab paths for file and folder renames', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const a = { path: 'src/a.ts' }
    const b = { path: 'src/nested/b.ts' }
    groups.openTab(createFileTab({ path: a.path, preview: false }))
    groups.openTab(createFileTab({ path: b.path, preview: false }))

    groups.remapPath(new WorkspaceMove('src', 'lib'))
    expect(
      groups.listTabs().filter(tab => tab.kind === 'file' && tab.path === 'lib/a.ts')
    ).toHaveLength(1)
    expect(
      groups.listTabs().filter(tab => tab.kind === 'file' && tab.path === 'lib/nested/b.ts')
    ).toHaveLength(1)
    expect(
      groups.listTabs().filter(tab => tab.kind === 'file' && tab.path === 'src/a.ts')
    ).toHaveLength(0)
  })
})

it('admits immediate command queries while native publication replaces the focused group', async () => {
  const groups = new EditorGroupStore(editorCatalog().tabs)
  const tab = groups.openTab(createFileTab({ path: 'one.json' })).tab
  const retiredId = groups.getFocusedGroupId()
  const observed: Array<string | undefined> = []
  const owner = createLifetime()
  owner.run(() =>
    createEffect(groups.read, () => {
      observed.push(groups.getActiveTab(retiredId)?.id)
      observed.push(groups.getActiveTab()?.id)
    })
  )
  try {
    expect(() =>
      groups.restoreLayout(
        [{ id: 'restored-pane', tabIds: [tab.id], activeTabId: tab.id }],
        [tab],
        'restored-pane',
        []
      )
    ).not.toThrow()
    await settledTick()
    expect(observed).toContain(undefined)
    expect(groups.getActiveTab(retiredId)).toBeUndefined()
    expect(groups.getActiveTab()?.id).toBe(tab.id)
    expect(() => groups.focusGroup(retiredId)).toThrow('No editor group')
  } finally {
    owner.dispose()
  }
})

it('defers only new tabs in the target pane and keeps canonical queries and other panes live', async () => {
  const store = new EditorGroupStore(editorCatalog().tabs)
  const original = store.openTab(createFileTab({ path: 'original.txt', preview: false })).tab
  const pane = store.getFocusedGroupId()
  const other = store.createGroupBeside(pane, 'after')!
  let current = true
  const reveal = store.deferNewTabPresentation(pane, () => current)
  store.focusGroup(pane)
  const pending = store.openTab(createFileTab({ path: 'pending.txt', preview: false }), undefined, {
    activate: false
  }).tab
  await settledTick()
  expect(store.getTab(pending.id)).toBeTruthy()
  expect(store.read().tabs.map(tab => tab.id)).toEqual([original.id])
  store.focusGroup(other)
  const sibling = store.openTab(createFileTab({ path: 'other.txt' })).tab
  await settledTick()
  expect(store.read().tabs.map(tab => tab.id)).toEqual([original.id, sibling.id])
  current = false
  store.focusGroup(pane)
  await settledTick()
  expect(store.read().tabs.map(tab => tab.id)).toContain(pending.id)
  reveal()
  reveal()
  await settledTick()
  expect(store.read().tabs).toHaveLength(3)
})

it('publishes only when the focused pane or a pin changes', async () => {
  const groups = new EditorGroupStore(editorCatalog().tabs)
  const { tab, groupId } = groups.openTab(createFileTab({ path: 'a.ts' }))
  await settledTick()
  const before = groups.read()
  groups.focusGroup(groupId)
  await settledTick()
  expect(groups.read()).toBe(before)
  expect(groups.pinTab(tab.id)).toBe(true)
  await settledTick()
  const pinned = groups.read()
  expect(pinned).not.toBe(before)
  expect(groups.pinTab(tab.id)).toBe(false)
  await settledTick()
  expect(groups.read()).toBe(pinned)
})

it('publishes the same tabs and groups again until they change', async () => {
  const groups = new EditorGroupStore(editorCatalog().tabs)
  const { tab: first, groupId } = groups.openTab(createFileTab({ path: 'a.ts', preview: false }))
  const { tab: second } = groups.openTab(createFileTab({ path: 'b.ts', preview: false }))
  await settledTick()
  const before = groups.read()
  groups.setActive(groupId, first.id)
  await settledTick()
  const selected = groups.read()
  expect(selected.groups[0]!.activeTabId).toBe(first.id)
  expect(selected.tabs).toBe(before.tabs)
  expect(selected.tabGroups).toBe(before.tabGroups)
  groups.unpinTab(second.id)
  await settledTick()
  const [same, changed] = groups.read().tabs
  expect(same).toBe(before.tabs[0])
  expect(changed).not.toBe(before.tabs[1])
  expect(changed!.preview).toBe(true)
})

it('pins the entire preview group when its last member has an unpublished edit', () => {
  const dirty = new Set<string>()
  const groups = new EditorGroupStore(editorCatalog().tabs, { isDirtyNow: id => dirty.has(id) })
  const a = groups.openTab(createFileTab({ path: 'a.ts', preview: false })).tab
  const b = groups.openTab(createFileTab({ path: 'b.ts', preview: false })).tab
  groups.tabGroups.merge(b.id, a.id)
  groups.unpinTab(a.id)
  dirty.add(b.id)
  expect(groups.openTab(createFileTab({ path: 'next.ts' })).replaced).toEqual([])
  expect(groups.tabGroups.groupForTab(a.id)?.tabIds).toEqual([a.id, b.id])
  expect([a.preview, b.preview]).toEqual([false, false])
})
