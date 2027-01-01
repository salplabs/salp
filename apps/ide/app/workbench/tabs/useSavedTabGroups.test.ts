import { whenSettled } from '~/shared/settled'
import { createLifetime } from '~/shared/owner'
import { createEffect, createRoot, createSignal } from '@solidjs/signals'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import type { IdeFileTab } from './ideTabs'
import { TabHost } from '~/workbench/editor/tabHost'
import {
  createEditorDefinitionRegistry,
  workbenchSessionDefinitions
} from '../../../test/editorRegistry'
import { useSavedTabGroups } from './useSavedTabGroups'
import {
  createFeatureCompositeProbe,
  featureCompositeProbeDefinition
} from '~/workbench/editor/featureTabTestFixtures'
import {
  openSavedTabView,
  prepareSavedTabView,
  type PreparedSavedTabView,
  type SavedTabView
} from './savedTabViews'
import { SAVED_TAB_GROUPS_FILE } from './savedTabGroups'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})
function setup(
  disk = new Map<string, string>([
    ['a.ts', 'saved a'],
    ['b.ts', 'saved b']
  ])
) {
  const documents = useIdeWorkspace([], {
    tabHost: new TabHost({
      registry: createEditorDefinitionRegistry([
        ...workbenchSessionDefinitions,
        featureCompositeProbeDefinition
      ])
    })
  })
  let currentOwner: object | null = {}
  let currentKey: string | null = 'native:/project'
  let currentMode: 'live' | 'manual' = 'live'
  const [owner, writeOwner] = createSignal<object | null>(currentOwner)
  const [key, writeKey] = createSignal<string | null>(currentKey)
  const [syncMode, setSyncMode] = createSignal<'live' | 'manual'>(currentMode)
  const ownerListeners = new Set<() => void>()
  const setOwner = (next: object | null) => {
    currentOwner = next
    writeOwner(next)
    for (const listener of ownerListeners) listener()
  }
  const setKey = (next: string | null) => {
    currentKey = next
    writeKey(next)
    for (const listener of ownerListeners) listener()
  }
  const setMode = (next: 'live' | 'manual') => {
    currentMode = next
    setSyncMode(next)
  }
  const readText = vi.fn(async (path: string) => {
    if (!disk.has(path)) throw new DOMException(`Missing ${path}`, 'NotFoundError')
    return disk.get(path)!
  })
  const project = {
    locationKey: '/project',
    fs: { readText, exists: async () => true }
  } as unknown as OpenedProject
  const write = vi.fn(async (source: string) => {
    disk.set(SAVED_TAB_GROUPS_FILE, source)
  })
  const scope = createLifetime()
  const prepareView = vi.fn(
    (
      view: SavedTabView,
      current: () => boolean,
      usedTabIds?: ReadonlySet<string>,
      savedGroupId?: string
    ) =>
      prepareSavedTabView(
        { documents, project, isCurrent: current, usedTabIds, savedGroupId },
        view
      )
  )
  const provider = scope.run(() =>
    useSavedTabGroups({
      documents,
      owner,
      ownerNow: () => currentOwner,
      projectKey: () => currentKey,
      syncMode,
      syncModeNow: () => currentMode,
      subscribeOwnerChange: listener => {
        ownerListeners.add(listener)
        return () => ownerListeners.delete(listener)
      },
      io: () => {
        const acceptedOwner = currentOwner
        return acceptedOwner
          ? {
              read: () => readText(SAVED_TAB_GROUPS_FILE),
              write: async source => {
                if (currentOwner !== acceptedOwner) throw new Error('Stale project')
                await write(source)
              }
            }
          : null
      },
      prepareView
    })
  )!
  const open = (path: string) =>
    documents.open({ path, content: disk.get(path)!, preview: false }).tab
  cleanups.push(async () => {
    scope.dispose()
    await documents.disposeActivation()
  })
  return {
    documents,
    owner,
    key,
    syncMode,
    setOwner,
    setKey,
    setMode,
    readText,
    write,
    disk,
    project,
    provider,
    prepareView,
    open,
    scope
  }
}

function retainedView(id: string, current = () => true): PreparedSavedTabView {
  return { id, current, commit: () => (current() ? id : null) }
}

async function saveFixture(test: ReturnType<typeof setup>) {
  await test.provider.reload()
  const a = test.open('a.ts')
  const b = test.open('b.ts')
  test.documents.tabGroups.merge(a.id, b.id)
  const record = test.documents.tabGroups.groupForTab(a.id)!
  test.documents.tabGroups.rename(record.id, 'My Files')
  test.documents.setActiveTab(test.documents.groupStore.getFocusedGroupId(), a.id)
  test.documents.tabGroups.toggleExpanded(record.id)
  expect(await test.provider.save(record.id)).toBe(record.id)
  return { a, b, record }
}

/** Holds back the next read of a file. `started` waits until something asks for it. */
function delayNextRead(test: ReturnType<typeof setup>) {
  const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
  const read = test.readText.getMockImplementation()!
  const before = test.readText.mock.calls.length
  test.readText.mockImplementationOnce(async path => {
    await gate
    return read(path)
  })
  const started = () =>
    vi.waitFor(() => expect(test.readText.mock.calls.length).toBeGreaterThan(before))
  return { finish, started }
}

describe('saved tab group workflow', () => {
  it('prepares delayed cold members without rendering standalone tabs or selecting them before collapsed admission', async () => {
    const original = setup()
    const { record } = await saveFixture(original)
    const test = setup(new Map(original.disk))
    await test.provider.reload()
    let finish!: (source: string) => void
    const pendingSource = new Promise<string>(resolve => {
      finish = resolve
    })
    const read = test.readText.getMockImplementation()!
    test.readText.mockImplementation(path => (path === 'a.ts' ? pendingSource : read(path)))
    const observed: Array<Array<{ group: string | null; collapsed: boolean; count: number }>> = []
    const stop = createRoot(dispose => {
      createEffect(
        () =>
          test.documents.groups().flatMap(pane =>
            test.documents.tabGroups.renderSections(pane.id).map(section => ({
              group: section.group?.id ?? null,
              collapsed: section.collapsed,
              count: section.tabs.length
            }))
          ),
        sections => {
          observed.push(sections)
        }
      )
      return dispose
    })
    try {
      const pending = test.provider.open(record.id)
      await vi.waitFor(() => expect(test.readText).toHaveBeenCalledWith('a.ts'))
      await whenSettled()
      expect(test.documents.tabs()).toHaveLength(0)
      expect(test.documents.activeTab()).toBeNull()
      expect(observed.length).toBeGreaterThan(0)
      expect(observed.every(sections => sections.length === 0)).toBe(true)
      finish('saved a')
      expect(await pending).toBe(record.id)
      await whenSettled()
      expect(observed.at(-1)).toEqual([{ group: record.id, collapsed: true, count: 1 }])
      expect(
        observed.every(
          sections =>
            sections.length === 0 ||
            (sections.length === 1 && sections[0]!.group === record.id && sections[0]!.collapsed)
        )
      ).toBe(true)
      expect(test.documents.tabGroups.get(record.id)!.tabIds).toHaveLength(2)
    } finally {
      stop()
    }
  })

  it.each(['project', 'dispose'] as const)(
    'opens nothing after %s invalidation while a later member is delayed',
    async reason => {
      const original = setup()
      const { record } = await saveFixture(original)
      const test = setup(new Map(original.disk))
      await test.provider.reload()
      const prepare = test.prepareView.getMockImplementation()!
      let first: PreparedSavedTabView | null = null
      let finish!: () => void
      const gate = new Promise<void>(resolve => {
        finish = resolve
      })
      test.prepareView
        .mockImplementationOnce(async (...args) => {
          first = await prepare(...args)
          return first
        })
        .mockImplementationOnce(async () => {
          await gate
          return null
        })
      const pending = test.provider.open(record.id)
      await vi.waitFor(() => expect(test.prepareView).toHaveBeenCalledTimes(2))
      expect(first).not.toBeNull()
      if (reason === 'project') test.setOwner({})
      else test.provider.dispose()
      finish()
      expect(await pending).toBeNull()
      expect(test.documents.tabs()).toHaveLength(0)
      expect(test.documents.tabGroups.list()).toEqual([])
    }
  )

  it('opens no tab of a group when a later member fails', async () => {
    const original = setup()
    const { record } = await saveFixture(original)
    const test = setup(new Map(original.disk))
    await test.provider.reload()
    const prepare = test.prepareView.getMockImplementation()!
    test.prepareView.mockImplementationOnce(prepare).mockResolvedValueOnce(null)
    expect(await test.provider.open(record.id)).toBeNull()
    expect(test.documents.tabs()).toHaveLength(0)
    expect(test.documents.tabGroups.list()).toEqual([])
    expect(test.provider.error()).toContain('preserved')
  })
  it.each(['live', 'manual'] as const)(
    'updates renamed source paths through %s synchronization',
    async mode => {
      const test = setup()
      const { record } = await saveFixture(test)
      test.setMode(mode)
      await whenSettled()
      test.documents.remapPath('a.ts', 'renamed.ts')
      await test.provider.flushSync()
      if (mode === 'manual') {
        expect(test.provider.hasPending(record.id)).toBe(true)
        expect(test.provider.list()[0]?.members.map(member => member.memberPath)).toEqual([
          'b.ts',
          'a.ts'
        ])
        expect(await test.provider.syncSaved(record.id)).toBe(true)
      }
      expect(test.provider.list()[0]?.members).toEqual([
        { memberPath: 'b.ts', descriptor: { kind: 'file', path: 'b.ts', sourceDocument: true } },
        {
          memberPath: 'renamed.ts',
          descriptor: { kind: 'file', path: 'renamed.ts', sourceDocument: true }
        }
      ])
    }
  )

  it('updates a renamed secondary composite source without rewriting unrelated bookmarks', async () => {
    const test = setup()
    const { record: unrelated } = await saveFixture(test)
    const composite = createFeatureCompositeProbe({
      path: 'model.json',
      memberSource: 'animations/walk.json'
    })
    test.documents.openEditorTab(composite, undefined, { preserveViewIdentity: true })
    test.disk.set('notes.ts', 'notes')
    const notes = test.open('notes.ts')
    test.documents.tabGroups.merge(composite.id, notes.id)
    const record = test.documents.tabGroups.groupForTab(composite.id)!
    expect(await test.provider.save(record.id)).toBe(record.id)
    const original = test.provider.list().find(saved => saved.id === unrelated.id)
    test.write.mockClear()
    test.documents.remapPath('animations', 'moved')
    await test.provider.flushSync()
    expect(test.provider.list().find(saved => saved.id === record.id)?.members[1]).toEqual({
      memberPath: 'moved/walk.json',
      descriptor: {
        kind: 'feature-composite-probe',
        path: 'model.json',
        memberSource: 'moved/walk.json'
      }
    })
    expect(test.provider.list().find(saved => saved.id === unrelated.id)).toEqual(original)
    expect(test.write).toHaveBeenCalledOnce()
  })

  it('retains manual edits until an explicit sync and keeps the existing open group when reopened', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    test.setMode('manual')
    await whenSettled()
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    const source = test.disk.get(SAVED_TAB_GROUPS_FILE)
    test.write.mockClear()
    test.documents.tabGroups.merge(c.id, a.id)
    await test.provider.flushSync()
    expect(test.provider.hasPending(record.id)).toBe(true)
    expect(test.write).not.toHaveBeenCalled()
    expect(test.disk.get(SAVED_TAB_GROUPS_FILE)).toBe(source)
    expect(await test.provider.open(record.id)).toBe(record.id)
    expect(record.tabIds).toHaveLength(3)
    expect(test.provider.hasPending(record.id)).toBe(true)
    expect(await test.provider.syncOpenGroup(record.id)).toBe(true)
    expect(test.provider.hasPending(record.id)).toBe(false)
    expect(test.provider.list()[0]?.members.map(member => member.memberPath)).toEqual([
      'b.ts',
      'a.ts',
      'c.ts'
    ])
    expect(test.write).toHaveBeenCalledOnce()
  })

  it('can sync a manual edit after one-tab dissolution and whole-group closure', async () => {
    const test = setup()
    const { a, b, record } = await saveFixture(test)
    test.setMode('manual')
    await whenSettled()
    test.documents.closeTab(b.id)
    await test.provider.flushSync()
    expect(test.documents.tabGroups.list()).toHaveLength(0)
    expect(test.provider.hasPending(record.id)).toBe(true)
    expect(test.provider.list()[0]?.members).toHaveLength(2)
    test.documents.closeTab(a.id)
    expect(await test.provider.syncSaved(record.id)).toBe(true)
    expect(test.provider.list()[0]?.members.map(member => member.memberPath)).toEqual(['a.ts'])
    expect(test.provider.hasPending(record.id)).toBe(false)
  })

  it('clears a manual pending marker when reloaded saved metadata already matches the working layout', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    test.setMode('manual')
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    test.documents.tabGroups.merge(c.id, a.id)
    await test.provider.flushSync()
    expect(test.provider.hasPending(record.id)).toBe(true)
    const saved = test.provider.list()[0]!
    test.disk.set(
      SAVED_TAB_GROUPS_FILE,
      JSON.stringify({
        version: 1,
        groups: [
          {
            ...saved,
            members: [
              ...saved.members,
              {
                memberPath: 'c.ts',
                descriptor: { kind: 'file', path: 'c.ts', sourceDocument: true }
              }
            ]
          }
        ]
      })
    )
    test.write.mockClear()
    await test.provider.reload()
    expect(test.provider.hasPending(record.id)).toBe(false)
    expect(test.write).not.toHaveBeenCalled()
  })

  it('flushes manual changes when the IDE setting switches to Live', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    test.setMode('manual')
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    test.documents.tabGroups.merge(c.id, a.id)
    await test.provider.flushSync()
    expect(test.provider.hasPending(record.id)).toBe(true)
    test.setMode('live')
    await test.provider.flushSync()
    expect(test.provider.hasPending(record.id)).toBe(false)
    expect(test.provider.list()[0]?.members).toHaveLength(3)
  })

  it('keeps a failed sync pending so the same layout can be retried', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    test.setMode('manual')
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    test.documents.tabGroups.merge(c.id, a.id)
    await test.provider.flushSync()
    test.write.mockRejectedValueOnce(new Error('Permission denied'))
    expect(await test.provider.syncSaved(record.id)).toBe(false)
    expect(test.provider.hasPending(record.id)).toBe(true)
    expect(test.provider.error()).toBe('Permission denied')
    expect(await test.provider.syncSaved(record.id)).toBe(true)
    expect(test.provider.hasPending(record.id)).toBe(false)
    expect(test.provider.error()).toBeNull()
    expect(test.provider.list()[0]?.members).toHaveLength(3)
  })

  it('detects unsynced manual membership restored after a restart', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    test.setMode('manual')
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    test.documents.tabGroups.merge(c.id, a.id)
    await test.provider.flushSync()
    const snapshot = test.documents.tabGroups.snapshot()
    test.documents.groupStore.restoreLayout(
      test.documents.groups(),
      test.documents.tabs(),
      test.documents.focusedGroupId(),
      snapshot
    )
    await whenSettled()
    await test.provider.reload()
    await whenSettled()
    await test.provider.flushSync()
    expect(test.provider.hasPending(record.id)).toBe(true)
    expect(test.provider.list()[0]?.members).toHaveLength(2)
    const restored = test.documents.tabGroups.get(record.id)!
    const end = test.documents.tabGroups.beginClose(restored.tabIds)
    try {
      for (const id of [...restored.tabIds]) test.documents.closeTab(id)
    } finally {
      end()
    }
    expect(test.provider.hasPending(record.id)).toBe(true)
    expect(await test.provider.syncSaved(record.id)).toBe(true)
    expect(test.provider.list()[0]?.members).toHaveLength(3)
  })

  it('automatically persists added, reordered and individually closed members', async () => {
    const test = setup()
    const { a, b, record } = await saveFixture(test)
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    test.documents.tabGroups.toggleExpanded(record.id)
    test.documents.tabGroups.merge(c.id, a.id)
    await test.provider.flushSync()
    expect(test.provider.list()[0]?.members.map(member => member.memberPath)).toEqual([
      'b.ts',
      'a.ts',
      'c.ts'
    ])
    test.documents.moveTab(c.id, record.paneId, 0, record.id)
    await test.provider.flushSync()
    expect(test.provider.list()[0]?.members.map(member => member.memberPath)).toEqual([
      'c.ts',
      'b.ts',
      'a.ts'
    ])
    test.documents.closeTab(b.id)
    await test.provider.flushSync()
    expect(test.provider.list()[0]?.members.map(member => member.memberPath)).toEqual([
      'c.ts',
      'a.ts'
    ])
    expect(test.provider.list()[0]?.name).toBe('My Files')
    expect(JSON.parse(test.disk.get(SAVED_TAB_GROUPS_FILE)!).groups).toHaveLength(1)
  })

  it('keeps the remaining view saved after dissolution and reopens it as a normal tab', async () => {
    const test = setup()
    const { a, b, record } = await saveFixture(test)
    test.documents.closeTab(b.id)
    await test.provider.flushSync()
    expect(test.documents.tabGroups.list()).toEqual([])
    expect(test.provider.list()[0]?.members.map(member => member.memberPath)).toEqual(['a.ts'])
    test.documents.closeTab(a.id)
    const reopened = await test.provider.open(record.id)
    expect(reopened).toBe(test.documents.activeTab()?.id)
    expect(test.documents.activeTab()?.path).toBe('a.ts')
    expect(test.documents.tabGroups.list()).toEqual([])
    expect(test.provider.list()[0]?.name).toBe('My Files')
  })

  it('preserves the complete bookmark when its whole group is closed', async () => {
    const test = setup()
    const { record } = await saveFixture(test)
    const expected = test.disk.get(SAVED_TAB_GROUPS_FILE)
    test.write.mockClear()
    const ids = [...record.tabIds]
    const end = test.documents.tabGroups.beginClose(ids)
    try {
      for (const id of ids) test.documents.closeTab(id)
    } finally {
      end()
    }
    await test.provider.flushSync()
    expect(test.write).not.toHaveBeenCalled()
    expect(test.disk.get(SAVED_TAB_GROUPS_FILE)).toBe(expected)
    expect(await test.provider.open(record.id)).toBe(record.id)
    expect(test.documents.tabGroups.get(record.id)?.tabIds).toHaveLength(2)
  })

  it('preserves the complete bookmark when another preview replaces its temporary group', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    const expected = test.disk.get(SAVED_TAB_GROUPS_FILE)
    test.documents.unpinTab(a.id)
    test.write.mockClear()
    test.documents.open({ path: 'preview.ts', content: 'preview', preview: true })
    await test.provider.flushSync()
    expect(test.documents.tabGroups.list()).toEqual([])
    expect(test.write).not.toHaveBeenCalled()
    expect(test.disk.get(SAVED_TAB_GROUPS_FILE)).toBe(expected)
    expect(await test.provider.open(record.id)).toBe(record.id)
    expect(test.documents.tabGroups.get(record.id)?.tabIds).toHaveLength(2)
  })

  it('coalesces superseded membership edits without resurrecting removed bookmarks', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    test.write.mockClear()
    test.documents.tabGroups.merge(c.id, a.id)
    test.documents.tabGroups.detach(c.id)
    await test.provider.flushSync()
    expect(test.write).not.toHaveBeenCalled()
    expect(test.provider.list()[0]?.members.map(member => member.memberPath)).toEqual([
      'b.ts',
      'a.ts'
    ])
    test.documents.tabGroups.merge(c.id, a.id)
    expect(await test.provider.remove(record.id)).toBe(true)
    await test.provider.flushSync()
    expect(test.provider.list()).toEqual([])
    expect(JSON.parse(test.disk.get(SAVED_TAB_GROUPS_FILE)!).groups).toEqual([])
  })

  it('preserves a newer return to the saved layout while an older write is already in flight', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    test.write.mockClear()
    test.write.mockImplementationOnce(async source => {
      await gate
      test.disk.set(SAVED_TAB_GROUPS_FILE, source)
    })
    test.documents.tabGroups.merge(c.id, a.id)
    await vi.waitFor(() => expect(test.write).toHaveBeenCalledOnce())
    test.documents.tabGroups.detach(c.id)
    finish()
    await test.provider.flushSync()
    expect(test.provider.hasPending(record.id)).toBe(false)
    expect(test.provider.list()[0]?.members.map(member => member.memberPath)).toEqual([
      'b.ts',
      'a.ts'
    ])
    expect(
      JSON.parse(test.disk.get(SAVED_TAB_GROUPS_FILE)!).groups[0].members.map(
        (member: SavedTabView) => member.memberPath
      )
    ).toEqual(['b.ts', 'a.ts'])
  })

  it('does not publish a queued Live edit after the setting changes to Manual', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    const { finish, started } = delayNextRead(test)
    test.write.mockClear()
    test.documents.tabGroups.merge(c.id, a.id)
    await started()
    test.setMode('manual')
    finish()
    await test.provider.flushSync()
    expect(test.write).not.toHaveBeenCalled()
    expect(test.provider.hasPending(record.id)).toBe(true)
    expect(await test.provider.syncSaved(record.id)).toBe(true)
    expect(test.provider.list()[0]?.members).toHaveLength(3)
  })

  it('preserves a concurrent bookmark rename while syncing membership', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    const { finish, started } = delayNextRead(test)
    test.documents.tabGroups.merge(c.id, a.id)
    await started()
    const renamed = test.provider.rename(record.id, 'Renamed Bookmark')
    finish()
    expect(await renamed).toBe(true)
    await test.provider.flushSync()
    expect(test.provider.list()[0]).toMatchObject({
      name: 'Renamed Bookmark',
      label: 'Renamed Bookmark'
    })
    expect(test.provider.list()[0]?.members).toHaveLength(3)
  })

  it('keeps failed membership writes visible and recovers on the next edit', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    const source = test.disk.get(SAVED_TAB_GROUPS_FILE)
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    test.write.mockRejectedValueOnce(new Error('Permission denied'))
    test.documents.tabGroups.merge(c.id, a.id)
    await test.provider.flushSync()
    expect(test.provider.error()).toBe('Permission denied')
    expect(test.disk.get(SAVED_TAB_GROUPS_FILE)).toBe(source)
    expect(record.tabIds).toHaveLength(3)
    test.documents.tabGroups.detach(c.id)
    await test.provider.flushSync()
    expect(test.provider.error()).toBeNull()
    expect(test.provider.list()[0]?.members).toHaveLength(2)
  })

  it.each(['project', 'recovery'] as const)(
    'writes no membership after %s replacement',
    async replacement => {
      const test = setup()
      const { a } = await saveFixture(test)
      test.disk.set('c.ts', 'saved c')
      const c = test.open('c.ts')
      const { finish, started } = delayNextRead(test)
      test.write.mockClear()
      test.documents.tabGroups.merge(c.id, a.id)
      await started()
      if (replacement === 'project') {
        test.setOwner({})
        test.setKey('native:/other')
      } else {
        test.documents.groupStore.restoreLayout(
          test.documents.groups(),
          test.documents.tabs(),
          test.documents.focusedGroupId(),
          test.documents.tabGroups.snapshot()
        )
      }
      finish()
      await test.provider.flushSync()
      expect(test.write).not.toHaveBeenCalled()
      expect(test.provider.error()).toBeNull()
    }
  )

  it('does not wait for a stale project sync before reopening in the current project', async () => {
    const test = setup()
    const { a, b, record } = await saveFixture(test)
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    const { finish, started } = delayNextRead(test)
    test.documents.tabGroups.merge(c.id, a.id)
    await started()
    test.setOwner({})
    test.setKey('native:/other')
    test.prepareView
      .mockResolvedValueOnce(retainedView(b.id))
      .mockResolvedValueOnce(retainedView(a.id))
    let result: string | null | undefined
    const opening = test.provider.open(record.id).then(id => {
      result = id
    })
    await vi.waitFor(() => expect(result).toBe(record.id))
    finish()
    await opening
    await test.provider.flushSync()
    expect(test.provider.list()[0]?.members).toHaveLength(2)
  })

  it('clears a missing recovered bookmark association after reloading project metadata', async () => {
    const test = setup()
    const { record } = await saveFixture(test)
    test.disk.set(SAVED_TAB_GROUPS_FILE, JSON.stringify({ version: 1, groups: [] }))
    await test.provider.reload()
    expect(record.savedGroupId).toBeUndefined()
    expect(test.provider.list()).toEqual([])
  })

  it.each([
    { reverse: false, identical: false },
    { reverse: true, identical: false },
    { reverse: false, identical: true }
  ])(
    'keeps overlapping saved groups independent while sharing source history (reverse: $reverse, identical: $identical)',
    async ({ reverse, identical }) => {
      const test = setup()
      const { record } = await saveFixture(test)
      test.disk.set('c.ts', 'saved c')
      const saved = test.provider.list()[0]!
      const overlapping = {
        ...saved,
        id: 'overlapping',
        name: 'Other Files',
        label: 'Other Files',
        members: identical
          ? saved.members
          : [
              saved.members.find(member => member.memberPath === 'a.ts')!,
              {
                memberPath: 'c.ts',
                descriptor: { kind: 'file', path: 'c.ts', sourceDocument: true }
              }
            ],
        activeMember: 0,
        recentMembers: [0]
      }
      test.disk.set(
        SAVED_TAB_GROUPS_FILE,
        JSON.stringify({ version: 1, groups: [saved, overlapping] })
      )
      await test.provider.reload()
      if (reverse) {
        const end = test.documents.tabGroups.beginClose(record.tabIds)
        try {
          for (const id of [...record.tabIds]) test.documents.closeTab(id)
        } finally {
          end()
        }
        expect(await test.provider.open('overlapping')).toBe('overlapping')
      }
      const firstId = reverse ? 'overlapping' : record.id
      const secondId = reverse ? record.id : 'overlapping'
      const first = test.documents.tabGroups.get(firstId)!
      const firstIds = [...first.tabIds]
      const resource = test.documents.getResource('a.ts')!
      await resource.commit('shared unsaved source', { allowInvalid: true })
      const bookmarkSource = test.disk.get(SAVED_TAB_GROUPS_FILE)
      test.write.mockClear()
      expect(await test.provider.open(secondId)).toBe(secondId)
      const second = test.documents.tabGroups.get(secondId)!
      expect(first.tabIds).toEqual(firstIds)
      expect(second.tabIds.every(id => !firstIds.includes(id))).toBe(true)
      expect(
        test.documents.tabGroups
          .get(record.id)
          ?.tabIds.map(id => test.documents.tabGroups.memberPath(id))
      ).toEqual(['b.ts', 'a.ts'])
      expect(
        test.documents.tabGroups
          .get('overlapping')
          ?.tabIds.map(id => test.documents.tabGroups.memberPath(id))
      ).toEqual(identical ? ['b.ts', 'a.ts'] : ['a.ts', 'c.ts'])
      const shared = test.documents
        .tabs()
        .filter((tab): tab is IdeFileTab => tab.kind === 'file' && tab.path === 'a.ts')
      expect(shared).toHaveLength(2)
      expect(new Set(shared.map(tab => tab.id)).size).toBe(2)
      expect(test.documents.resources.forPath('a.ts')).toEqual([resource])
      expect(test.documents.getResource('a.ts')).toBe(resource)
      expect(resource.source.value).toBe('shared unsaved source')
      expect(resource.dirty.value).toBe(true)
      const secondIds = [...second.tabIds]
      expect(await test.provider.open(firstId)).toBe(firstId)
      expect(await test.provider.open(secondId)).toBe(secondId)
      expect(test.documents.tabGroups.get(firstId)?.tabIds).toEqual(firstIds)
      expect(test.documents.tabGroups.get(secondId)?.tabIds).toEqual(secondIds)
      expect(test.documents.tabs()).toHaveLength(4)
      await test.provider.flushSync()
      expect(test.write).not.toHaveBeenCalled()
      expect(test.disk.get(SAVED_TAB_GROUPS_FILE)).toBe(bookmarkSource)
      const end = test.documents.tabGroups.beginClose(second.tabIds)
      try {
        for (const id of [...second.tabIds]) test.documents.closeTab(id)
      } finally {
        end()
      }
      await test.provider.flushSync()
      expect(test.documents.tabGroups.get(firstId)?.tabIds).toEqual(firstIds)
      expect(test.documents.getResource('a.ts')).toBe(resource)
      expect(resource.source.value).toBe('shared unsaved source')
      expect(resource.dirty.value).toBe(true)
      await resource.undo()
      expect(resource.source.value).toBe('saved a')
      await resource.redo()
      expect(resource.source.value).toBe('shared unsaved source')
      expect(test.disk.get(SAVED_TAB_GROUPS_FILE)).toBe(bookmarkSource)
    }
  )

  it('does not adopt a candidate whose bookmark membership changes before it opens', async () => {
    const test = setup()
    const a = test.open('a.ts')
    const b = test.open('b.ts')
    test.documents.tabGroups.merge(a.id, b.id)
    const custom = test.documents.tabGroups.groupForTab(a.id)!
    test.documents.tabGroups.linkSaved(custom.id, 'saved-target')
    const prepared = await prepareSavedTabView(
      {
        documents: test.documents,
        project: test.project,
        isCurrent: () => true,
        savedGroupId: 'saved-target'
      },
      {
        memberPath: a.path,
        descriptor: { kind: 'file', path: a.path, sourceDocument: true }
      }
    )
    expect(prepared?.id).toBe(a.id)
    test.documents.tabGroups.linkSaved(custom.id, 'different-bookmark')
    const members = [...custom.tabIds]
    expect(prepared?.commit()).toBeNull()
    expect(test.documents.tabGroups.get(custom.id)?.tabIds).toEqual(members)
    expect(test.documents.tabs()).toHaveLength(2)
  })

  it('opens another view when the one it found is renamed before it opens', async () => {
    const test = setup()
    const a = test.open('a.ts')
    const pending = openSavedTabView(
      { documents: test.documents, project: test.project, isCurrent: () => true },
      { memberPath: a.path, descriptor: { kind: 'file', path: a.path, sourceDocument: true } }
    )
    test.documents.remapPath('a.ts', 'renamed.ts')
    const opened = await pending
    expect(opened).not.toBe(a.id)
    expect(test.documents.groupStore.getTab(opened!)?.path).toBe('a.ts')
    expect(a.path).toBe('renamed.ts')
  })

  it('opens a saved group when one of its views is renamed while another one loads', async () => {
    const test = setup()
    const { b, record } = await saveFixture(test)
    const { promise: gate, resolve: finish } = Promise.withResolvers<void>()
    const prepare = test.prepareView.getMockImplementation()!
    test.prepareView.mockImplementation(async (...args) => {
      const view = await prepare(...args)
      if (args[0].memberPath === 'a.ts') await gate
      return view
    })
    const pending = test.provider.open(record.id)
    await vi.waitFor(() => expect(test.prepareView).toHaveBeenCalledTimes(2))
    test.documents.remapPath('b.ts', 'renamed.ts')
    finish()
    expect(await pending).toBe(record.id)
    expect(test.provider.error()).toBeNull()
    const group = test.documents.tabGroups.get(record.id)!
    expect(group.tabIds.map(id => test.documents.groupStore.getTab(id)?.path).sort()).toEqual([
      'a.ts',
      'b.ts'
    ])
    expect(b.path).toBe('renamed.ts')
  })

  it('preserves a manually created group when an earlier view joins it while another saved member loads', async () => {
    const test = setup()
    const { a, b, record } = await saveFixture(test)
    test.documents.tabGroups.clear()
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    test.prepareView
      .mockResolvedValueOnce(retainedView(b.id))
      .mockImplementationOnce(async (_view, current) => {
        await gate
        return current() ? retainedView(a.id, current) : null
      })
    const bookmarkSource = test.disk.get(SAVED_TAB_GROUPS_FILE)
    test.write.mockClear()
    const pending = test.provider.open(record.id)
    await vi.waitFor(() => expect(test.prepareView).toHaveBeenCalledTimes(2))
    test.documents.tabGroups.merge(b.id, c.id)
    const custom = test.documents.tabGroups.groupForTab(b.id)!
    const members = [...custom.tabIds]
    finish()
    expect(await pending).toBeNull()
    expect(test.documents.tabGroups.get(custom.id)?.tabIds).toEqual(members)
    expect(test.documents.tabGroups.groupForTab(b.id)).toBe(custom)
    expect(test.documents.tabGroups.groupForTab(a.id)).toBeNull()
    expect(test.documents.tabGroups.get(record.id)).toBeNull()
    expect(test.provider.error()).toContain('joined another tab group')
    await test.provider.flushSync()
    expect(test.write).not.toHaveBeenCalled()
    expect(test.disk.get(SAVED_TAB_GROUPS_FILE)).toBe(bookmarkSource)
    expect(test.provider.list()[0]?.members.map(member => member.memberPath)).toEqual([
      'b.ts',
      'a.ts'
    ])
  })

  it('does not rewrite a bookmark while reassembling or recovering its views', async () => {
    const test = setup()
    const { record } = await saveFixture(test)
    test.documents.tabGroups.clear()
    test.write.mockClear()
    expect(await test.provider.open(record.id)).toBe(record.id)
    await test.provider.flushSync()
    const snapshot = test.documents.tabGroups.snapshot()
    test.documents.groupStore.restoreLayout(
      test.documents.groups(),
      test.documents.tabs(),
      test.documents.focusedGroupId(),
      snapshot
    )
    await test.provider.flushSync()
    expect(test.write).not.toHaveBeenCalled()
  })

  it('persists only portable project metadata and reopens saved storage after a fresh app activation', async () => {
    const first = setup()
    const a = first.open('a.ts')
    const b = first.open('b.ts')
    first.documents.tabGroups.merge(a.id, b.id)
    const record = first.documents.tabGroups.groupForTab(a.id)!
    first.documents.tabGroups.rename(record.id, 'Working Set')
    await first.documents
      .getResource('a.ts')!
      .commit('unsaved secret content', { allowInvalid: true })
    await first.provider.save(record.id)
    const source = first.disk.get(SAVED_TAB_GROUPS_FILE)!
    expect(source).not.toContain('unsaved secret content')
    expect(source).not.toContain('documentId')
    expect(source).not.toContain(a.id)
    const restarted = setup(first.disk)
    await restarted.provider.reload()
    expect(restarted.provider.list().map(item => item.name)).toEqual(['Working Set'])
    const openedId = await restarted.provider.open(record.id)
    expect(openedId).toBe(record.id)
    expect(restarted.documents.tabGroups.get(openedId!)).toMatchObject({
      label: 'Working Set',
      expanded: true
    })
    expect(restarted.documents.getResource('a.ts')?.source.value).toBe('saved a')
    expect(restarted.documents.getResource('a.ts')?.dirty.value).toBe(false)
  })

  it('reuses exact canonical views and preserves dirty history, order, active member and recents', async () => {
    const test = setup()
    const { a, b, record } = await saveFixture(test)
    const resource = test.documents.getResource(a.path)!
    await resource.commit('unsaved a', { allowInvalid: true })
    test.readText.mockClear()
    expect(await test.provider.open(record.id)).toBe(record.id)
    expect(test.documents.tabs()).toHaveLength(2)
    expect(test.documents.getResource(a.path)).toBe(resource)
    expect(resource.source.value).toBe('unsaved a')
    expect(test.documents.activeTab()?.id).toBe(a.id)
    expect(record.tabIds).toEqual([b.id, a.id])
    expect(record.recentTabIds).toEqual([a.id, b.id])
    expect(record.expanded).toBe(false)
    expect(test.readText.mock.calls.map(([path]) => path)).toEqual([SAVED_TAB_GROUPS_FILE])
    await resource.undo()
    expect(resource.source.value).toBe('saved a')
  })

  it('keeps matching standalone tabs and restores independent bookmark views over their dirty resources', async () => {
    const test = setup()
    const { a, b, record } = await saveFixture(test)
    test.documents.tabGroups.clear()
    const pane = test.documents.focusedGroupId()
    const resource = test.documents.getResource(a.path)!
    await resource.commit('retained standalone draft', { allowInvalid: true })
    test.readText.mockClear()
    expect(await test.provider.open(record.id)).toBe(record.id)
    const restored = test.documents.tabGroups.get(record.id)!
    const restoredIds = [...restored.tabIds]
    expect(restoredIds).toHaveLength(2)
    expect(restoredIds.every(id => id !== a.id && id !== b.id)).toBe(true)
    expect(test.documents.groupStore.getGroup(pane)!.tabIds).toEqual(
      expect.arrayContaining([a.id, b.id, ...restoredIds])
    )
    for (const original of [a, b]) {
      expect(test.documents.tabGroups.groupForTab(original.id)).toBeNull()
      const copy = restoredIds
        .map(id => test.documents.groupStore.getTab(id)!)
        .find(tab => tab.path === original.path) as IdeFileTab
      expect(copy.id).not.toBe(original.id)
      expect(copy.sourceDocument).toBe(true)
    }
    const sections = test.documents.tabGroups.renderSections(pane)
    expect(
      sections
        .filter(section => !section.group)
        .map(section => section.tabs[0]!.id)
        .sort()
    ).toEqual([a.id, b.id].sort())
    expect(sections.find(section => section.group?.id === record.id)?.collapsed).toBe(true)
    expect(test.documents.tabs()).toHaveLength(4)
    expect(test.documents.resources.documents()).toHaveLength(2)
    expect(test.documents.getResource(a.path)).toBe(resource)
    expect(resource.source.value).toBe('retained standalone draft')
    expect(resource.dirty.value).toBe(true)
    expect(test.readText.mock.calls.map(([path]) => path)).toEqual([SAVED_TAB_GROUPS_FILE])
    expect(await test.provider.open(record.id)).toBe(record.id)
    expect(test.documents.tabGroups.get(record.id)!.tabIds).toEqual(restoredIds)
    expect(test.documents.tabs()).toHaveLength(4)
    expect(test.documents.tabGroups.groupForTab(a.id)).toBeNull()
    expect(test.documents.tabGroups.groupForTab(b.id)).toBeNull()
    await resource.undo()
    expect(resource.source.value).toBe('saved a')
    await resource.redo()
    expect(resource.source.value).toBe('retained standalone draft')
    expect(test.documents.getResource(a.path)).toBe(resource)
  })

  it('preserves unrelated custom groups in other panes while restoring independent views over shared resources', async () => {
    const test = setup()
    const { a, b, record } = await saveFixture(test)
    test.documents.tabGroups.clear()
    const firstPane = test.documents.focusedGroupId()
    const secondPane = test.documents.createGroupBeside(firstPane, 'after')!
    test.documents.moveTab(a.id, secondPane)
    test.disk.set('notes.ts', 'notes')
    const notes = test.open('notes.ts')
    test.documents.tabGroups.merge(a.id, notes.id)
    const custom = test.documents.tabGroups.groupForTab(a.id)!
    const customIds = [...custom.tabIds]
    const resource = test.documents.getResource(a.path)!
    await resource.commit('retained draft', { allowInvalid: true })
    expect(await test.provider.open(record.id)).toBe(record.id)
    const restored = test.documents.tabGroups.get(record.id)!
    expect(restored.tabIds[0]).not.toBe(b.id)
    expect(test.documents.tabGroups.groupForTab(b.id)).toBeNull()
    expect(restored.tabIds[1]).not.toBe(a.id)
    expect(restored.tabIds.map(id => test.documents.tabGroups.memberPath(id))).toEqual([
      'b.ts',
      'a.ts'
    ])
    expect(test.documents.tabGroups.get(custom.id)?.tabIds).toEqual(customIds)
    expect(test.documents.tabGroups.groupForTab(notes.id)).toBe(custom)
    expect(test.documents.tabGroups.groupForTab(a.id)).toBe(custom)
    expect(test.documents.getResource(a.path)).toBe(resource)
    expect(resource.source.value).toBe('retained draft')
    expect(test.documents.tabs()).toHaveLength(5)
  })

  it('renames and removes bookmarks without closing their open group or writing source files', async () => {
    const test = setup()
    const { record } = await saveFixture(test)
    expect(await test.provider.rename(record.id, 'Pinned Work')).toBe(true)
    expect(test.provider.list()[0]?.name).toBe('Pinned Work')
    expect(record.label).toBe('My Files')
    expect(await test.provider.open(record.id)).toBe(record.id)
    expect(record.label).toBe('Pinned Work')
    expect(await test.provider.remove(record.id)).toBe(true)
    expect(test.provider.list()).toEqual([])
    expect(test.documents.tabGroups.get(record.id)).toBe(record)
    expect([...test.disk.keys()].sort()).toEqual([SAVED_TAB_GROUPS_FILE, 'a.ts', 'b.ts'].sort())
  })

  it('does not publish partial membership when a saved member cannot open', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    test.documents.tabGroups.clear()
    test.prepareView.mockResolvedValueOnce(retainedView(a.id)).mockResolvedValueOnce(null)
    expect(await test.provider.open(record.id)).toBeNull()
    expect(test.documents.tabGroups.list()).toEqual([])
    expect(test.provider.list()).toHaveLength(1)
    expect(test.provider.error()).toContain('preserved')
  })

  it('rejects a pending bookmark save after project ownership changes', async () => {
    const test = setup()
    const a = test.open('a.ts')
    const b = test.open('b.ts')
    test.documents.tabGroups.merge(a.id, b.id)
    const { finish, started } = delayNextRead(test)
    const pending = test.provider.save(test.documents.tabGroups.groupForTab(a.id)!.id)
    await started()
    test.setOwner({})
    test.setKey('native:/replacement')
    finish()
    expect(await pending).toBeNull()
    expect(test.write).not.toHaveBeenCalled()
    expect(test.provider.list()).toEqual([])
  })
  it('saves and reopens distinct composite member identities without persisting live source data', async () => {
    const first = setup()
    const walk = createFeatureCompositeProbe({ path: 'model.json', memberSource: 'walk.json' })
    const run = createFeatureCompositeProbe({ path: 'model.json', memberSource: 'run.json' })
    first.documents.openEditorTab(walk, undefined, { preserveViewIdentity: true })
    first.documents.openEditorTab(run, undefined, { preserveViewIdentity: true })
    first.documents.tabGroups.merge(walk.id, run.id)
    const record = first.documents.tabGroups.groupForTab(walk.id)!
    first.documents.setActiveTab(record.paneId, run.id)
    expect(await first.provider.save(record.id)).toBe(record.id)
    const restarted = setup(first.disk)
    await restarted.provider.reload()
    expect(await restarted.provider.open(record.id)).toBe(record.id)
    const restored = restarted.documents.tabGroups.get(record.id)!
    expect(restored.tabIds.map(id => restarted.documents.tabGroups.memberPath(id))).toEqual([
      'run.json',
      'walk.json'
    ])
    expect(restarted.documents.tabGroups.memberPath(restarted.documents.activeTab()!.id)).toBe(
      'run.json'
    )
    expect(
      new Set(restarted.documents.tabs().map(tab => restarted.documents.tabHost.identity(tab))).size
    ).toBe(2)
    expect(restarted.documents.resources.list()).toEqual([])
    expect(
      restarted.readText.mock.calls
        .map(([path]) => path)
        .every(path => path === SAVED_TAB_GROUPS_FILE)
    ).toBe(true)
  })

  it('keeps a newer project list and errors independent from an old delayed reload', async () => {
    const test = setup()
    await test.provider.reload()
    let reject!: (cause: Error) => void
    const pendingRead = new Promise<string>((_resolve, fail) => {
      reject = fail
    })
    test.readText.mockImplementationOnce(() => pendingRead)
    const pending = test.provider.reload()
    test.setOwner({})
    test.setKey('native:/other')
    await test.provider.reload()
    reject(new Error('Old project permission error'))
    await pending
    expect(test.provider.list()).toEqual([])
    expect(test.provider.error()).toBeNull()
  })

  it('abandons delayed reopening after project ownership changes without publishing membership', async () => {
    const test = setup()
    const { a, record } = await saveFixture(test)
    test.documents.tabGroups.clear()
    let finish!: (id: string) => void
    const gate = new Promise<string>(resolve => {
      finish = resolve
    })
    test.prepareView.mockImplementationOnce(async (_view, current) => {
      const id = await gate
      return current() ? retainedView(id, current) : null
    })
    const pending = test.provider.open(record.id)
    await vi.waitFor(() => expect(test.prepareView).toHaveBeenCalled())
    test.setOwner({})
    test.setKey('native:/other')
    finish(a.id)
    expect(await pending).toBeNull()
    expect(test.documents.tabGroups.list()).toEqual([])
    expect(test.provider.loading()).toBe(false)
    expect(test.provider.error()).toBeNull()
  })
  it('restores two explicitly saved views of the same source after restart and reuses each existing view once', async () => {
    const first = setup()
    const a = first.open('a.ts')
    const resource = first.documents.getResource(a.path)!
    first.documents.createGroupBeside(first.documents.focusedGroupId(), 'after')
    const duplicate = first.documents.open({
      path: a.path,
      content: 'saved a',
      preview: false,
      reuseAcrossGroups: false
    }).tab
    expect(duplicate.id).not.toBe(a.id)
    first.documents.tabGroups.merge(a.id, duplicate.id)
    const record = first.documents.tabGroups.groupForTab(a.id)!
    await resource.commit('unsaved canonical copy', { allowInvalid: true })
    expect(await first.provider.save(record.id)).toBe(record.id)
    expect(await first.provider.open(record.id)).toBe(record.id)
    expect(
      first.documents
        .tabs()
        .map(tab => tab.id)
        .sort()
    ).toEqual([a.id, duplicate.id].sort())
    expect(first.documents.resources.documents()).toHaveLength(1)
    expect(first.documents.getResource(a.path)).toBe(resource)
    expect(resource.source.value).toBe('unsaved canonical copy')
    const restarted = setup(first.disk)
    await restarted.provider.reload()
    expect(await restarted.provider.open(record.id)).toBe(record.id)
    const restored = restarted.documents.tabGroups.get(record.id)!
    expect(restored.tabIds).toHaveLength(2)
    expect(new Set(restored.tabIds).size).toBe(2)
    expect(restarted.documents.tabs().map(tab => tab.path)).toEqual([a.path, a.path])
    expect(restarted.documents.resources.documents()).toHaveLength(1)
    expect(restarted.documents.getResource(a.path)?.source.value).toBe('saved a')
    expect(restarted.documents.getResource(a.path)?.dirty.value).toBe(false)
    const reopenedIds = [...restored.tabIds]
    expect(await restarted.provider.open(record.id)).toBe(record.id)
    expect(
      restarted.documents
        .tabs()
        .map(tab => tab.id)
        .sort()
    ).toEqual(reopenedIds.sort())
    expect(restarted.documents.resources.documents()).toHaveLength(1)
  })
  it('renames a newly saved custom group and its project bookmark together from the tab bar', async () => {
    const test = setup()
    const { record } = await saveFixture(test)
    expect(record.savedGroupId).toBe(record.id)
    expect(await test.provider.renameOpenGroup(record.id, 'Renamed Work')).toBe(true)
    expect(record.label).toBe('Renamed Work')
    expect(test.provider.list()).toEqual([
      expect.objectContaining({ id: record.id, name: 'Renamed Work', label: 'Renamed Work' })
    ])
    expect(JSON.parse(test.disk.get(SAVED_TAB_GROUPS_FILE)!).groups[0].name).toBe('Renamed Work')
  })

  it('reuses a linked group with a different record identity across automatic recovery', async () => {
    const test = setup()
    const { a, b, record: saved } = await saveFixture(test)
    test.documents.tabGroups.clear()
    test.documents.tabGroups.merge(a.id, b.id)
    const actual = test.documents.tabGroups.groupForTab(a.id)!
    expect(actual.id).not.toBe(saved.id)
    test.documents.tabGroups.linkSaved(actual.id, saved.id)
    expect(await test.provider.open(saved.id)).toBe(actual.id)
    expect(actual.savedGroupId).toBe(saved.id)
    const recovered = JSON.parse(JSON.stringify(test.documents.tabGroups.snapshot()))
    test.documents.groupStore.restoreLayout(
      test.documents.groups(),
      test.documents.tabs(),
      test.documents.focusedGroupId(),
      recovered
    )
    expect(test.documents.tabGroups.get(actual.id)?.savedGroupId).toBe(saved.id)
    expect(await test.provider.renameOpenGroup(actual.id, 'Recovered Work')).toBe(true)
    expect(test.documents.tabGroups.get(actual.id)?.label).toBe('Recovered Work')
    expect(test.provider.list()).toEqual([
      expect.objectContaining({ id: saved.id, name: 'Recovered Work', label: 'Recovered Work' })
    ])
    expect(await test.provider.save(actual.id)).toBe(saved.id)
    expect(test.provider.list()).toHaveLength(1)
  })

  it('keeps the saved and current name unchanged when a tab-bar bookmark rename fails', async () => {
    const test = setup()
    const { record } = await saveFixture(test)
    test.write.mockRejectedValueOnce(new Error('The project is read-only'))
    expect(await test.provider.renameOpenGroup(record.id, 'Cannot Persist')).toBe(false)
    expect(record.label).toBe('My Files')
    expect(test.provider.list()[0]?.name).toBe('My Files')
    expect(JSON.parse(test.disk.get(SAVED_TAB_GROUPS_FILE)!).groups[0].name).toBe('My Files')
    expect(test.provider.error()).toBe('The project is read-only')
  })

  it('renames an unsaved custom group and clears associations after removing a bookmark', async () => {
    const test = setup()
    const { record } = await saveFixture(test)
    await test.provider.remove(record.id)
    expect(record.savedGroupId).toBeUndefined()
    test.write.mockClear()
    expect(await test.provider.renameOpenGroup(record.id, 'Local Work')).toBe(true)
    expect(record.label).toBe('Local Work')
    expect(test.write).not.toHaveBeenCalled()
    expect(test.provider.list()).toEqual([])
  })
})

async function pendingFileLookup() {
  const original = setup()
  const { record } = await saveFixture(original)
  const test = setup(new Map(original.disk))
  await test.provider.reload()
  const source = test.disk.get(SAVED_TAB_GROUPS_FILE)!
  const { promise: gate, resolve: finish } = Promise.withResolvers<string>()
  test.readText.mockClear()
  test.readText.mockImplementationOnce(() => gate)
  const pending = test.provider.openForFile('b.ts')
  await vi.waitFor(() => expect(test.readText).toHaveBeenCalledWith(SAVED_TAB_GROUPS_FILE))
  return { test, record, source, finish, pending }
}
describe('saved group file-open routing', () => {
  it('answers without a read for a file that is in no saved group', async () => {
    const test = setup()
    await saveFixture(test)
    const { promise: reading } = Promise.withResolvers<string>()
    test.readText.mockImplementation(() => reading)
    expect(await test.provider.openForFile('unmatched.ts')).toBeNull()
  })

  it('notices a group that something else has saved, with the next file', async () => {
    const original = setup()
    await saveFixture(original)
    const test = setup(
      new Map([...original.disk].filter(([path]) => path !== SAVED_TAB_GROUPS_FILE))
    )
    await test.provider.reload()
    test.disk.set(SAVED_TAB_GROUPS_FILE, original.disk.get(SAVED_TAB_GROUPS_FILE)!)
    expect(await test.provider.openForFile('unmatched.ts')).toBeNull()
    await vi.waitFor(() => expect(test.provider.list()).toHaveLength(1))
    expect(await test.provider.openForFile('b.ts')).toBeTruthy()
  })

  it('selects the clicked member in a collapsed bookmark and retains matching standalone views and dirty history', async () => {
    const test = setup()
    const { a, b, record } = await saveFixture(test)
    test.documents.tabGroups.clear()
    const resource = test.documents.getResource(b.path)!
    await resource.commit('dirty shared b', { allowInvalid: true })
    const id = await test.provider.openForFile(b.path)
    expect(id).toBeTruthy()
    expect(id).not.toBe(b.id)
    expect(test.documents.activeTab()?.id).toBe(id)
    const restored = test.documents.tabGroups.groupForTab(id!)!
    expect(restored.savedGroupId).toBe(record.id)
    expect(restored.expanded).toBe(false)
    expect(test.documents.tabGroups.memberPath(id!)).toBe(b.path)
    expect(test.documents.tabGroups.groupForTab(a.id)).toBeNull()
    expect(test.documents.tabGroups.groupForTab(b.id)).toBeNull()
    expect(test.documents.getResource(b.path)).toBe(resource)
    expect(resource.source.value).toBe('dirty shared b')
    expect(test.documents.groupStore.getTab(id!)).toMatchObject({
      path: b.path,
      sourceDocument: true
    })
    expect(await test.provider.openForFile(a.path)).toBe(
      restored.tabIds.find(member => test.documents.tabGroups.memberPath(member) === a.path)
    )
    expect(test.documents.tabs()).toHaveLength(4)
    await resource.undo()
    expect(resource.source.value).toBe('saved b')
  })

  it('uses an already open matching bookmark before a newer one, then chooses newest after its group closes', async () => {
    const test = setup()
    const { record } = await saveFixture(test)
    const saved = test.provider.list()[0]!
    const newer = {
      ...saved,
      id: 'newer-bookmark',
      name: 'Newer',
      updatedAt: saved.updatedAt + 1000
    }
    test.disk.set(SAVED_TAB_GROUPS_FILE, JSON.stringify({ version: 1, groups: [saved, newer] }))
    await test.provider.reload()
    const existing = await test.provider.openForFile('b.ts')
    expect(test.documents.tabGroups.groupForTab(existing!)?.savedGroupId).toBe(record.id)
    const originalPane = test.documents.focusedGroupId()
    const newerPane = test.documents.createGroupBeside(originalPane, 'after')!
    expect(await test.provider.open(newer.id)).toBe(newer.id)
    test.documents.focusGroup(originalPane)
    const focusedOriginal = await test.provider.openForFile('b.ts')
    expect(test.documents.tabGroups.groupForTab(focusedOriginal!)?.savedGroupId).toBe(record.id)
    test.documents.focusGroup(newerPane)
    const focusedNewer = await test.provider.openForFile('b.ts')
    expect(test.documents.tabGroups.groupForTab(focusedNewer!)?.savedGroupId).toBe(newer.id)
    test.documents.tabGroups.clear()
    const restored = await test.provider.openForFile('b.ts')
    expect(test.documents.tabGroups.groupForTab(restored!)?.savedGroupId).toBe(newer.id)
  })

  it('keeps an unsynced manual layout when its saved file is no longer a current group member', async () => {
    const test = setup()
    const { a, b, record } = await saveFixture(test)
    test.setMode('manual')
    test.disk.set('c.ts', 'saved c')
    const c = test.open('c.ts')
    test.documents.tabGroups.merge(c.id, a.id)
    test.documents.tabGroups.detach(b.id)
    await test.provider.flushSync()
    expect(test.provider.hasPending(record.id)).toBe(true)
    const members = [...record.tabIds]
    const active = test.documents.activeTab()!.id
    test.prepareView.mockClear()
    expect(await test.provider.openForFile(b.path)).toBeNull()
    expect(record.tabIds).toEqual(members)
    expect(test.documents.activeTab()!.id).toBe(active)
    expect(test.prepareView).not.toHaveBeenCalled()
  })

  it('revalidates the requested member after metadata changes between candidate lookup and restoration', async () => {
    const original = setup()
    await saveFixture(original)
    const test = setup(new Map(original.disk))
    await test.provider.reload()
    const before = test.disk.get(SAVED_TAB_GROUPS_FILE)!
    const changed = JSON.parse(before)
    changed.groups[0].members = changed.groups[0].members.filter(
      (member: SavedTabView) => member.memberPath !== 'b.ts'
    )
    changed.groups[0].activeMember = 0
    changed.groups[0].recentMembers = [0]
    const read = test.readText.getMockImplementation()!
    let reads = 0
    test.readText.mockImplementation(path =>
      path === SAVED_TAB_GROUPS_FILE
        ? Promise.resolve(++reads === 1 ? before : JSON.stringify(changed))
        : read(path)
    )
    expect(await test.provider.openForFile('b.ts')).toBeNull()
    expect(test.prepareView).not.toHaveBeenCalled()
    expect(test.documents.tabs()).toHaveLength(0)
  })

  it.each(['bookmark', 'unmatched-file'] as const)(
    'retires an earlier file lookup when a newer %s navigation begins',
    async later => {
      const { test, record, source, finish, pending } = await pendingFileLookup()
      if (later === 'bookmark') {
        expect(await test.provider.open(record.id)).toBe(record.id)
        expect(test.documents.activeTab()?.path).toBe('a.ts')
      } else expect(await test.provider.openForFile('unmatched.ts')).toBeNull()
      const active = test.documents.activeTab()?.id
      finish(source)
      expect(await pending).toBeNull()
      expect(test.documents.activeTab()?.id).toBe(active)
      expect(test.provider.loading()).toBe(false)
      expect(test.provider.error()).toBeNull()
    }
  )

  it.each(['project', 'dispose'] as const)(
    'ignores a delayed matching lookup after %s invalidates its owner',
    async reason => {
      const { test, source, finish, pending } = await pendingFileLookup()
      if (reason === 'project') test.setOwner({})
      else test.provider.dispose()
      finish(source)
      expect(await pending).toBeNull()
      expect(test.prepareView).not.toHaveBeenCalled()
      expect(test.documents.tabs()).toHaveLength(0)
      expect(test.provider.loading()).toBe(false)
      expect(test.provider.error()).toBeNull()
    }
  )

  it('opens nothing when the setting is disabled during a delayed member restore', async () => {
    const original = setup()
    await saveFixture(original)
    const test = setup(new Map(original.disk))
    await test.provider.reload()
    let enabled = true
    let finish!: (source: string) => void
    const gate = new Promise<string>(resolve => {
      finish = resolve
    })
    const read = test.readText.getMockImplementation()!
    test.readText.mockImplementation(path => (path === 'a.ts' ? gate : read(path)))
    const pending = test.provider.openForFile('b.ts', () => enabled)
    await vi.waitFor(() => expect(test.readText).toHaveBeenCalledWith('a.ts'))
    enabled = false
    finish('saved a')
    expect(await pending).toBeNull()
    expect(test.documents.tabs()).toHaveLength(0)
    expect(test.documents.tabGroups.list()).toEqual([])
    expect(test.provider.loading()).toBe(false)
  })

  it('reuses one-member bookmarks without replacing an existing standalone view or its dirty resource', async () => {
    const original = setup()
    const { record } = await saveFixture(original)
    const metadata = JSON.parse(original.disk.get(SAVED_TAB_GROUPS_FILE)!)
    const bookmark = metadata.groups[0]
    bookmark.members = bookmark.members.filter(
      (member: SavedTabView) => member.memberPath === 'a.ts'
    )
    bookmark.activeMember = 0
    bookmark.recentMembers = [0]
    original.disk.set(SAVED_TAB_GROUPS_FILE, JSON.stringify(metadata))
    const test = setup(new Map(original.disk))
    await test.provider.reload()
    const standalone = test.open('a.ts')
    const resource = test.documents.getResource('a.ts')!
    await resource.commit('retained singleton draft', { allowInvalid: true })
    expect(await test.provider.open(record.id)).toBe(standalone.id)
    expect(await test.provider.openForFile('a.ts')).toBe(standalone.id)
    expect(await test.provider.open(record.id)).toBe(standalone.id)
    expect(test.documents.tabs()).toHaveLength(1)
    expect(test.documents.tabGroups.groupForTab(standalone.id)).toBeNull()
    expect(test.documents.getResource('a.ts')).toBe(resource)
    expect(resource.source.value).toBe('retained singleton draft')
    await resource.undo()
    expect(resource.source.value).toBe('saved a')
  })
})

it('reopens the requested file of a composite view even when the editor defaults to another file', async () => {
  const first = setup()
  const anchor = first.open('a.ts')
  const view = createFeatureCompositeProbe({ path: 'model.json', memberSource: 'walk.json' })
  first.documents.openEditorTab(view)
  const groups = first.documents.tabGroups
  await groups.switchMember(anchor.id, () => view.id, undefined, 'model.json')
  const group = groups.groupForTab(anchor.id)!
  expect(await first.provider.save(group.id)).toBe(group.id)
  const restarted = setup(first.disk)
  await restarted.provider.reload()
  expect(await restarted.provider.openForFile('model.json')).toBeTruthy()
  expect(
    restarted.documents.tabGroups.memberPath(restarted.documents.groupStore.getActiveTab()!.id)
  ).toBe('model.json')
})

it('restores the saved order, active member and expansion after a fresh start without rewriting the bookmark', async () => {
  const initial = setup()
  const { record, a } = await saveFixture(initial)
  const paths = record.tabIds.map(id => initial.documents.tabGroups.memberPath(id))
  const fresh = setup(new Map(initial.disk))
  await fresh.provider.reload()
  expect(await fresh.provider.open(record.id)).toBe(record.id)
  const restored = fresh.documents.tabGroups.get(record.id)!
  expect(restored.tabIds.map(id => fresh.documents.tabGroups.memberPath(id))).toEqual(paths)
  expect(restored.expanded).toBe(record.expanded)
  expect(fresh.documents.groupStore.getActiveTab()?.path).toBe(a.path)
  await fresh.provider.flushSync()
  expect(fresh.write).not.toHaveBeenCalled()
})
