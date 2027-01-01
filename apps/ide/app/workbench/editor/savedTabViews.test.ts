import { whenSettled } from '~/runtime/settled'
import { createEffect, createRoot } from '@solidjs/signals'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { useIdeWorkspace } from './useIdeWorkspace'
import { TabHost } from './tabHost'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { workbenchEditorDefinitions } from './builtinEditorDefinitions'
import {
  createFeatureCompositeProbe,
  featureCompositeProbeDefinition
} from './featureTabTestFixtures'
import { openTabGroupView } from './savedTabViews'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.restoreAllMocks()
})
function setup() {
  const documents = useIdeWorkspace([], {
    tabHost: new TabHost({
      registry: createEditorDefinitionRegistry([
        ...workbenchEditorDefinitions,
        featureCompositeProbeDefinition
      ])
    })
  })
  const readText = vi.fn(async () => 'disk source')
  const project = {
    locationKey: '/project',
    fs: { readText, readBytes: async () => new Uint8Array([1]) }
  } as unknown as OpenedProject
  const left = documents.focusedGroupId()
  const anchor = documents.open({ path: 'anchor.ts', content: 'anchor', preview: false }).tab
  const right = documents.createGroupBeside(left, 'after')!
  const open = (path: string) =>
    documents.open({ path, content: 'disk source', preview: false, reuseAcrossGroups: false }).tab
  const host = { documents, project, paneId: left, anchorTabId: anchor.id, isCurrent: () => true }
  cleanups.push(() => documents.clear())
  return { documents, anchor, left, right, open, host, readText }
}

describe('group-local editor views', () => {
  it.each([false, true])(
    'retains a foreign group while sharing a source and undo history (same pane: %s)',
    async samePane => {
      const test = setup()
      if (samePane) test.documents.focusGroup(test.left)
      const source = test.open('shared.ts')
      const sibling = test.open('other.ts')
      test.documents.tabGroups.merge(source.id, sibling.id)
      const foreign = test.documents.tabGroups.groupForTab(source.id)!
      const originalIds = [...foreign.tabIds]
      const resource = test.documents.getResource(source.path)!
      await resource.commitSource('unsaved shared source')
      test.readText.mockClear()
      expect(
        await test.documents.tabGroups.switchMember(
          test.anchor.id,
          current => openTabGroupView({ ...test.host, isCurrent: current }, source.id),
          () => true,
          source.path
        )
      ).toBe(true)
      const local = test.documents.tabGroups.groupForTab(test.anchor.id)!
      const copy = test.documents
        .tabs()
        .find(tab => local.tabIds.includes(tab.id) && tab.id !== test.anchor.id)!
      expect(copy.id).not.toBe(source.id)
      expect(copy.kind).toBe('file')
      if (copy.kind !== 'file') throw new Error('Expected a source view')
      expect(copy.documentId).toBe(source.documentId)
      expect(test.documents.tabGroups.get(foreign.id)?.tabIds).toEqual(originalIds)
      expect(test.documents.focusedGroupId()).toBe(test.left)
      expect(test.documents.activeTab()?.id).toBe(copy.id)
      expect(test.readText).not.toHaveBeenCalled()
      test.documents.closeTab(copy.id)
      expect(test.documents.getResource(source.path)).toBe(resource)
      expect(resource.source.value).toBe('unsaved shared source')
      expect(resource.dirty.value).toBe(true)
      await resource.undo()
      expect(resource.source.value).toBe('disk source')
      await resource.redo()
      expect(resource.source.value).toBe('unsaved shared source')
    }
  )

  it('adds several cold views while preserving the active document, group representative and recent icons', async () => {
    const test = setup()
    const first = test.open('one.ts')
    const second = test.open('two.ts')
    test.documents.focusGroup(test.left)
    const rendered: Array<string | null> = []
    const stop = createRoot(dispose => {
      let initialized = false
      createEffect(
        () => (() => test.documents.groupStore.getGroup(test.left)?.activeTabId ?? null)(),
        (_nativeNext, _nativePrevious) => {
          if (!initialized) {
            initialized = true
            return
          }
          ;(() => {
            const id = _nativeNext
            rendered.push(id)
          })()
        }
      )
      return dispose
    })
    try {
      for (const source of [first, second]) {
        expect(
          await test.documents.tabGroups.switchMember(
            test.anchor.id,
            current =>
              openTabGroupView({ ...test.host, isCurrent: current, activate: false }, source.id),
            () => true,
            source.path,
            { activate: false }
          )
        ).toBe(true)
        await whenSettled()
        expect(test.documents.groupStore.getGroup(test.left)?.activeTabId).toBe(test.anchor.id)
        const record = test.documents.tabGroups.groupForTab(test.anchor.id)!
        expect(record.recentTabIds).toEqual([test.anchor.id])
        expect(test.documents.tabGroups.visibleTabs(test.left).map(tab => tab.id)).toEqual([
          test.anchor.id
        ])
      }
      expect(test.documents.tabGroups.memberTabIds(test.anchor.id)).toHaveLength(3)
      expect(rendered).toEqual([])
    } finally {
      stop()
    }
  })

  it('reuses the exact view already retained by the target group without opening a duplicate', async () => {
    const test = setup()
    test.documents.focusGroup(test.left)
    const source = test.open('shared.ts')
    test.documents.tabGroups.merge(source.id, test.anchor.id)
    const before = test.documents.groupStore.listTabs().map(tab => tab.id)
    expect(await openTabGroupView(test.host, source.id)).toBe(source.id)
    expect(test.documents.groupStore.listTabs().map(tab => tab.id)).toEqual(before)
    expect(test.documents.activeTab()?.id).toBe(source.id)
  })

  it('creates a local view of an ungrouped file in another pane instead of moving it', async () => {
    const test = setup()
    const source = test.open('shared.ts')
    const opened = await openTabGroupView(test.host, source.id)
    expect(opened).not.toBe(source.id)
    expect(test.documents.groups().find(pane => pane.id === test.right)?.tabIds).toContain(
      source.id
    )
    expect(test.documents.groups().find(pane => pane.id === test.left)?.tabIds).toContain(opened)
  })

  it('preserves an ungrouped tab in the same pane when adding an independent group-owned view', async () => {
    const test = setup()
    test.documents.focusGroup(test.left)
    const standalone = test.open('shared.ts')
    test.documents.setActiveTab(test.left, test.anchor.id)
    const resource = test.documents.getResource(standalone.path)!
    await resource.commitSource('shared draft')
    const rendered: Array<string | null> = []
    const stop = createRoot(dispose => {
      let initialized = false
      createEffect(
        () => (() => test.documents.groupStore.getGroup(test.left)?.activeTabId ?? null)(),
        (_nativeNext, _nativePrevious) => {
          if (!initialized) {
            initialized = true
            return
          }
          ;(() => {
            const id = _nativeNext
            rendered.push(id)
          })()
        }
      )
      return dispose
    })
    try {
      expect(
        await test.documents.tabGroups.switchMember(
          test.anchor.id,
          current =>
            openTabGroupView({ ...test.host, isCurrent: current, activate: false }, standalone.id),
          () => true,
          standalone.path,
          { activate: false }
        )
      ).toBe(true)
      await whenSettled()
      const group = test.documents.tabGroups.groupForTab(test.anchor.id)!
      expect(group.tabIds).toHaveLength(2)
      expect(group.tabIds).not.toContain(standalone.id)
      expect(test.documents.tabGroups.groupForTab(standalone.id)).toBeNull()
      expect(test.documents.groupStore.getGroup(test.left)?.tabIds).toContain(standalone.id)
      const copies = test.documents
        .tabs()
        .filter(tab => tab.kind === 'file' && tab.path === standalone.path)
      expect(copies).toHaveLength(2)
      expect(
        copies.every(tab => tab.kind === 'file' && tab.documentId === standalone.documentId)
      ).toBe(true)
      expect(test.documents.tabGroups.visibleTabs(test.left).map(tab => tab.id)).toEqual([
        test.anchor.id,
        standalone.id
      ])
      expect(group.recentTabIds).toEqual([test.anchor.id])
      expect(test.documents.groupStore.getGroup(test.left)?.activeTabId).toBe(test.anchor.id)
      expect(rendered).toEqual([])
      expect(test.documents.getResource(standalone.path)).toBe(resource)
      expect(resource.source.value).toBe('shared draft')
    } finally {
      stop()
    }
  })

  it('retains a composite view’s selected member and exact identity through its feature factory', async () => {
    const test = setup()
    const source = createFeatureCompositeProbe({
      path: 'model.json',
      memberSource: 'animation.json'
    })
    test.documents.openEditorTab(source, undefined, { preserveViewIdentity: true })
    const sibling = test.open('other.ts')
    test.documents.tabGroups.merge(source.id, sibling.id)
    const opened = await openTabGroupView(test.host, source.id, 'animation.json')
    const copy = test.documents.tabs().find(tab => tab.id === opened)!
    expect(copy).toMatchObject({
      kind: 'feature-composite-probe',
      path: 'model.json',
      memberSource: 'animation.json'
    })
    expect(copy.id).not.toBe(source.id)
    expect(test.documents.tabHost.identity(copy)).toBe(test.documents.tabHost.identity(source))
    expect(copy.featureSlot?.memberPath).toBe('animation.json')
    expect(test.documents.focusedGroupId()).toBe(test.left)
  })

  it('clones a foreign composite secondary source without stealing newer foreground focus', async () => {
    const test = setup()
    const source = createFeatureCompositeProbe({
      path: 'model.json',
      memberSource: 'animation.json'
    })
    test.documents.openEditorTab(source, undefined, { preserveViewIdentity: true })
    const sibling = test.open('other.ts')
    test.documents.tabGroups.merge(source.id, sibling.id)
    const foreign = test.documents.tabGroups.groupForTab(source.id)!
    const foreignIds = [...foreign.tabIds]
    const gate = Promise.withResolvers<void>()
    const serialize = test.documents.tabHost.serializeTabMetadata.bind(test.documents.tabHost)
    const metadata = vi
      .spyOn(test.documents.tabHost, 'serializeTabMetadata')
      .mockImplementation(async tab => {
        await gate.promise
        return serialize(tab)
      })
    test.documents.focusGroup(test.left)
    const pending = test.documents.tabGroups.switchMember(
      test.anchor.id,
      current =>
        openTabGroupView(
          { ...test.host, isCurrent: current, activate: false },
          source.id,
          'model.json'
        ),
      () => true,
      'model.json',
      { activate: false }
    )
    await vi.waitFor(() => expect(metadata).toHaveBeenCalledWith(source))
    test.documents.focusGroup(test.right)
    test.documents.setActiveTab(test.right, sibling.id)
    gate.resolve()
    expect(await pending).toBe(true)
    const local = test.documents.tabGroups.groupForTab(test.anchor.id)!
    const copy = local.tabIds
      .flatMap(id => test.documents.groupStore.getTab(id) ?? [])
      .find(tab => tab.id !== test.anchor.id)!
    expect(copy).toMatchObject({
      kind: 'feature-composite-probe',
      path: 'model.json',
      memberSource: 'animation.json',
      featureSlot: { memberPath: 'model.json' }
    })
    expect(test.documents.tabHost.identity(copy)).toBe(test.documents.tabHost.identity(source))
    expect(copy.id).not.toBe(source.id)
    expect(test.documents.tabGroups.get(foreign.id)?.tabIds).toEqual(foreignIds)
    expect(test.documents.groupStore.getGroup(test.left)?.activeTabId).toBe(test.anchor.id)
    expect(test.documents.groupStore.getGroup(test.right)?.activeTabId).toBe(sibling.id)
    expect(test.documents.focusedGroupId()).toBe(test.right)
  })

  it.each(['owner', 'anchor', 'group'] as const)(
    'abandons an independent view when its %s changes during serialization',
    async changed => {
      const test = setup()
      const source = test.open('shared.ts')
      const gate = Promise.withResolvers<void>()
      const serialize = test.documents.tabHost.serializeTabMetadata.bind(test.documents.tabHost)
      const metadata = vi
        .spyOn(test.documents.tabHost, 'serializeTabMetadata')
        .mockImplementation(async tab => {
          await gate.promise
          return serialize(tab)
        })
      let current = true
      const pending = openTabGroupView({ ...test.host, isCurrent: () => current }, source.id)
      // Attach the rejection handler before the ownership mutation invalidates the operation.
      const result = pending.catch(() => null)
      await vi.waitFor(() => expect(metadata).toHaveBeenCalledWith(source))
      if (changed === 'owner') current = false
      if (changed === 'anchor') test.documents.closeTab(test.anchor.id)
      if (changed === 'group') {
        test.documents.focusGroup(test.left)
        const extra = test.open('extra.ts')
        test.documents.tabGroups.merge(extra.id, test.anchor.id)
      }
      const ids = test.documents.groupStore.listTabs().map(tab => tab.id)
      gate.resolve()
      expect(await result).toBeNull()
      expect(test.documents.groupStore.listTabs().map(tab => tab.id)).toEqual(ids)
      expect(test.documents.groups().find(pane => pane.id === test.right)?.tabIds).toContain(
        source.id
      )
    }
  )
})
