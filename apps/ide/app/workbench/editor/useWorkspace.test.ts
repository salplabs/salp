import { editorCatalog } from '../../../test/editors'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import { Tape } from '@salplabs/json-source/tape'
import { Text } from '@salplabs/pegea/document'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'
import { describe, expect, it, vi } from 'vitest'
import { createEffect, createMemo } from '@solidjs/signals'
import { whenSettled as settledTick } from '~/shared/settled'
import { createLifetime } from '~/shared/owner'
import { useWorkspace } from '../../../test/workspace'
import { createDocumentResource } from '~/workbench/resources/editorResources'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { TabHost } from './tabHost'
import { createFlowTab } from '~/features/flow/flowContracts'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { hasRunningWorkNow, trackResourceWork } from '~/workbench/resources/resourcePendingWork'
import { createDiffTab, createFileTab, createMediaTab } from '~/workbench/tabs/editorTabs'
import {
  createFeatureCompositeProbe,
  reuseFeatureCompositeProbe,
  type FeatureCompositeProbeTab
} from './featureTabTestFixtures'

describe('useWorkspace', () => {
  it('publishes the start and end of a save', async () => {
    const workspace = useWorkspace()
    const disk = Promise.withResolvers<void>()
    workspace.resources.bindServices(editorServices({ saveText: savesText(() => disk.promise) }))
    const document = workspace.open({ path: 'slow.ts', content: 'draft' }).active
    await document.commit('edited')
    const owner = createLifetime()
    const states: boolean[] = []
    try {
      owner.run(() =>
        createEffect(
          () => !!workspace.resources.savingPaths['slow.ts'],
          saving => {
            states.push(saving)
          }
        )
      )
      await settledTick()
      const saving = document.save()
      await vi.waitFor(() => expect(states).toEqual([false, true]))
      disk.resolve()
      expect(await saving).toBe(true)
      await settledTick()
      expect(states).toEqual([false, true, false])
    } finally {
      owner.dispose()
      await workspace.disposeActivation()
    }
  })

  it('reads a renamed file as what its new name says', async () => {
    const workspace = useWorkspace()
    workspace.open({ path: 'a.json', content: '{}', preview: false })
    await workspace.getResource('a.json')!.flush()
    workspace.remapPath('a.json', 'a.txt')
    await workspace.getResource('a.txt')!.commit('hello world {')
    expect(workspace.getResource('a.txt')!.snapshot().source).toBe('hello world {')
    expect(workspace.getResource('a.txt')!.sourceError.value).toBeNull()
    workspace.remapPath('a.txt', 'b.json')
    expect(await workspace.getResource('b.json')!.commit('hello {')).toBe(false)
    await workspace.disposeActivation()
  })

  it('revokes the old activation and notifies service owners before asynchronous clear settles', async () => {
    const workspace = useWorkspace()
    workspace.open({ path: 'retiring.ts', content: 'old', preview: false })
    await workspace.getResource('retiring.ts')!.flush()
    const operation = workspace.controller.captureOperation()
    const changed = vi.fn(() => expect(operation.isCurrent()).toBe(false))
    const stop = workspace.subscribeActivation(changed)
    const clearing = workspace.disposeActivation()
    expect(changed).toHaveBeenCalledOnce()
    expect(operation.isCurrent()).toBe(false)
    await clearing
    stop()
  })

  it('opens new and reused background tabs without changing canonical or native selection', async () => {
    const workspace = useWorkspace()
    const visible = workspace.open({ path: 'visible.ts', content: 'visible' })
    const state = createMemo(() =>
      JSON.stringify([workspace.focusedGroupId(), workspace.activeTab()?.id])
    )
    const changed = vi.fn(),
      owner = createLifetime()
    owner.run(() => createEffect(state, changed, { defer: true }))
    await settledTick()
    changed.mockClear()
    try {
      const first = workspace.open({ path: 'background-one.ts', content: 'one', activate: false })
      const second = workspace.open({ path: 'background-two.ts', content: 'two', activate: false })
      const reused = workspace.open({
        path: 'background-two.ts',
        content: 'two',
        activate: false,
        preview: false
      })
      expect(reused.tab.id).toBe(second.tab.id)
      expect(workspace.groupStore.getTab(first.tab.id)).toBeUndefined()
      await settledTick()
      expect((workspace.groupStore.getActiveTab() ?? null)?.id).toBe(visible.tab.id)
      expect(workspace.getResource('visible.ts')!.source.value).toBe('visible')
      expect(changed).not.toHaveBeenCalled()
    } finally {
      owner.dispose()
      await workspace.disposeActivation()
    }
  })

  it('does not activate a grouped view in another pane when opening its source in the background', async () => {
    const workspace = useWorkspace()
    const visible = workspace.open({ path: 'visible.ts', content: 'visible', preview: false })
    const left = workspace.snapshot().focusedGroupId
    workspace.createGroupBeside(left, 'after')
    const remote = workspace.open({ path: 'remote.ts', content: 'remote', preview: false })
    const neighbor = workspace.open({ path: 'neighbor.ts', content: 'neighbor', preview: false })
    workspace.tabGroups.merge(remote.tab.id, neighbor.tab.id)
    workspace.setActiveTab(left, visible.tab.id)
    const previous = workspace.tabGroups.snapshot()
    const changed = vi.fn()
    const selection = createMemo(() =>
      [workspace.focusedGroupId(), ...workspace.groups().map(group => group.activeTabId)].join('\0')
    )
    const owner = createLifetime()
    owner.run(() => createEffect(selection, changed, { defer: true }))
    await settledTick()
    changed.mockClear()
    try {
      const background = workspace.open({
        path: 'remote.ts',
        content: 'remote',
        activate: false,
        preview: false
      })
      await settledTick()
      expect(background.active).toBe(remote.active)
      expect(background.tab.id).not.toBe(remote.tab.id)
      expect(workspace.groupStore.getGroup(left)!.tabIds).toContain(background.tab.id)
      expect(workspace.tabGroups.snapshot()).toEqual(previous)
      expect(changed).not.toHaveBeenCalled()
    } finally {
      owner.dispose()
      await workspace.disposeActivation()
    }
  })

  it('keeps source-document, contributed and media background opens out of the selection', async () => {
    const workspace = useWorkspace()
    const visible = workspace.open({ path: 'visible.ts', content: 'visible', preview: false })
    const changed = vi.fn()
    const selection = createMemo(() =>
      JSON.stringify([workspace.focusedGroupId(), workspace.activeTab()?.id])
    )
    const owner = createLifetime()
    owner.run(() => createEffect(selection, changed, { defer: true }))
    await settledTick()
    changed.mockClear()
    try {
      const source = () =>
        workspace.openSourceEditor(
          { path: 'source.ts', content: 'source', activate: false },
          document => createFileTab({ path: document.path, preview: false })
        )
      const sourceTab = source().tab
      expect(source().tab.id).toBe(sourceTab.id)
      const composite = createFeatureCompositeProbe({
        path: 'scene.json',
        memberSource: 'walk.json'
      })
      workspace.openEditorTab(composite, undefined, { activate: false })
      workspace.openMedia({
        path: 'sound.ogg',
        activate: false,
        preview: false
      })
      await settledTick()
      expect(workspace.snapshot().tabs).toHaveLength(4)
      expect((workspace.groupStore.getActiveTab() ?? null)?.id).toBe(visible.tab.id)
      expect(changed).not.toHaveBeenCalled()
    } finally {
      owner.dispose()
      await workspace.disposeActivation()
    }
  })

  it('creates a background composite member without retargeting the selected canonical view', async () => {
    const workspace = useWorkspace()
    const visible = workspace.openEditorTab(
      createFeatureCompositeProbe({ path: 'scene.json', memberSource: 'walk.json', preview: true })
    ).tab
    const changed = vi.fn()
    const selection = createMemo(() =>
      JSON.stringify([workspace.activeTab()?.id, visible.memberSource])
    )
    const owner = createLifetime()
    owner.run(() => createEffect(selection, changed, { defer: true }))
    await settledTick()
    changed.mockClear()
    const reuse = vi.fn((tab: FeatureCompositeProbeTab) =>
      reuseFeatureCompositeProbe(tab, { path: 'scene.json', memberSource: 'run.json' })
    )
    try {
      const background = workspace.openEditorTab(
        createFeatureCompositeProbe({
          path: 'scene.json',
          memberSource: 'run.json',
          preview: true
        }),
        reuse,
        { activate: false }
      )
      await settledTick()
      expect(background.tab.id).not.toBe(visible.id)
      expect((workspace.groupStore.getActiveTab() ?? null)?.id).toBe(visible.id)
      expect(visible.memberSource).toBe('walk.json')
      expect(reuse).not.toHaveBeenCalled()
      expect(changed).not.toHaveBeenCalled()
    } finally {
      owner.dispose()
      await workspace.disposeActivation()
    }
  })

  it('rejects two planned edits of one resource through aliased paths before staging either', async () => {
    const workspace = useWorkspace()
    try {
      workspace.open({ path: 'a.json', content: 'before', preview: false })
      const resource = workspace.getResource('a.json')!
      await resource.flush()
      const revision = resource.revision.value
      expect(workspace.getResource('./a.json')).toBe(resource)
      await expect(
        workspace.controller.applyPlan(['a.json', './a.json'], documents =>
          documents.map(({ path, source }) => ({
            path,
            before: source,
            after: path,
            replacements: 1
          }))
        )
      ).rejects.toThrow()
      expect(resource.source.value).toBe('before')
      expect(resource.revision.value).toBe(revision)
      expect(workspace.controller.canUndo).toBe(false)
    } finally {
      await workspace.disposeActivation()
    }
  })

  it.each([false, true])(
    'observes pane work queued by the final write before saving (failure: %s)',
    async fail => {
      const workspace = useWorkspace()
      workspace.openInBackground({ path: 'late.ts', content: 'initial' })
      const resource = workspace.getResource('late.ts')!
      await resource.flush()
      const failure = new Error('Rejected input')
      const persist = vi.fn(async () => resource.source.value)
      const write = workspace.controller.write('late.ts', async () => {
        await new Promise<void>(resolve => setImmediate(resolve))
        trackResourceWork(
          resource,
          fail
            ? Promise.reject(failure)
            : new Promise<void>(resolve => setImmediate(resolve)).then(() =>
                resource.commit('late edit')
              )
        )
      })
      const saving = workspace.controller.saveAll({
        persist: async () => {
          await persist()
        }
      })
      try {
        if (fail) {
          await expect(saving).rejects.toMatchObject({ errors: [failure] })
          expect(persist).not.toHaveBeenCalled()
        } else {
          await saving
          expect(await persist.mock.results[0]!.value).toBe('late edit')
        }
      } finally {
        await write
        await workspace.controller.flush().catch(() => undefined)
        await workspace.disposeActivation()
      }
    }
  )

  it('blocks saving when the final write queues a rejected document transform', async () => {
    const workspace = useWorkspace()
    workspace.openInBackground({ path: 'late.ts', content: 'initial' })
    const resource = workspace.getResource('late.ts')!
    await resource.flush()
    const failure = new Error('Rejected transform')
    const persist = vi.fn(async () => {})
    const write = workspace.controller.write('late.ts', async () => {
      await new Promise<void>(resolve => setImmediate(resolve))
      await resource
        .edit(() => {
          throw failure
        })
        .catch(() => undefined)
    })
    try {
      await expect(workspace.controller.saveAll({ persist })).rejects.toMatchObject({
        errors: [failure]
      })
      expect(persist).not.toHaveBeenCalled()
    } finally {
      await write
      await workspace.controller.flush().catch(() => undefined)
      await workspace.disposeActivation()
    }
  })

  it('flushes accepted pane work before capturing project source state', async () => {
    const workspace = useWorkspace()
    workspace.openInBackground({ path: 'late.ts', content: 'initial' })
    const resource = workspace.getResource('late.ts')!
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    trackResourceWork(
      resource,
      gate.then(() => resource.commit('accepted edit'))
    )
    let flushed = false
    const flushing = workspace.controller.flush().then(() => {
      flushed = true
    })
    expect(hasRunningWorkNow(resource)).toBe(true)
    expect(flushed).toBe(false)
    finish()
    await flushing
    expect(resource.source.value).toBe('accepted edit')
    expect(resource.dirty.value).toBe(true)
    expect(hasRunningWorkNow(resource)).toBe(false)
    await workspace.disposeActivation()
  })
  it('uses the injected TabHost resource lifetime instead of creating a document store', () => {
    const resources = new EditorResourceRegistry()
    const workspace = useWorkspace([], { tabHost: new TabHost(editorCatalog(), { resources }) })

    workspace.openInBackground({ path: 'src/a.ts', content: 'a' })

    expect(workspace.resources).toBe(resources)
    expect(resources.forPath('src/a.ts')).toHaveLength(1)
    workspace.closeDeleted('src/a.ts')
    expect(resources.list()).toHaveLength(0)
  })

  it('closes all tabs of a deleted folder, except for its changes', () => {
    const workspace = useWorkspace()
    const diff = createDiffTab({ path: 'RP/sounds/a.ogg', patch: '', staged: false })
    const kept = createMediaTab({ path: 'RP/music/b.ogg', preview: false })
    for (const tab of [createMediaTab({ path: 'RP/sounds/a.ogg', preview: false }), diff, kept])
      workspace.openEditorTab(tab)
    workspace.closeDeleted('RP/sounds')
    expect(workspace.groupStore.listTabs().map(({ id }) => id)).toEqual([diff.id, kept.id])
  })

  it.each(['direct', 'tracked'] as const)(
    'preserves an admitted %s text edit when another preview opens in the same turn',
    async mode => {
      const workspace = useWorkspace()
      const original = workspace.open({ path: 'edited.ts', content: 'old' }).tab
      const resource = workspace.getResource(original.path)!
      await resource.flush()
      let release = () => {}
      const editing =
        mode === 'direct'
          ? resource.commit('new')
          : trackResourceWork(
              resource,
              new Promise<void>(resolve => {
                release = resolve
              }).then(() => resource.commit('new'))
            )
      workspace.open({ path: 'next.ts', content: 'next' })
      // No graph flush or promise settlement occurs between edit admission and open.
      expect(workspace.groupStore.getTab(original.id)?.preview).toBe(false)
      expect(workspace.getResource(original.path)).toBe(resource)
      release()
      await editing
      expect(resource.snapshot().source).toBe('new')
      expect(resource.snapshot().dirty).toBe(true)
      await workspace.disposeActivation()
    }
  )

  it('replaces preview tabs until edited', async () => {
    const workspace = useWorkspace()
    const { open, pinFile } = workspace
    const files = () => workspace.resources.documents()
    const tabs = () => workspace.snapshot().tabs
    open({ path: 'a.ts', content: 'a' })
    open({ path: 'b.ts', content: 'b' })
    expect(files().map(file => file.path)).toEqual(['b.ts'])
    expect(tabs()).toHaveLength(1)
    expect(tabs()[0]?.preview).toBe(true)

    await files()[0]!.commit('edited')
    pinFile('b.ts')
    expect(tabs()[0]?.preview).toBe(false)

    open({ path: 'c.ts', content: 'c' })
    expect(
      files()
        .map(file => file.path)
        .sort()
    ).toEqual(['b.ts', 'c.ts'])
    expect(tabs()).toHaveLength(2)
  })

  it('does not make a dirty tab temporary again', () => {
    const host = new TabHost(editorCatalog())
    const workspace = useWorkspace([], { tabHost: host })
    const opened = workspace.open({ path: 'a.ts', content: 'a', preview: true })
    workspace.pinTab(opened.tab.id)
    vi.spyOn(host, 'isDirtyNow').mockReturnValue(true)

    workspace.unpinTab(opened.tab.id)
    expect(opened.tab.preview).toBe(false)
  })

  it('supports split by moving a tab and keeps shared documents until the last tab closes', () => {
    const workspace = useWorkspace()
    workspace.open({ path: 'a.ts', content: 'a', preview: false })
    workspace.open({ path: 'b.ts', content: 'b', preview: false })
    expect(workspace.groupStore.canSplitRight()).toBe(true)
    expect(workspace.splitRight()).toBe(true)
    expect(workspace.snapshot().groups).toHaveLength(2)
    expect(workspace.resources.documents()).toHaveLength(2)
    expect(workspace.snapshot().tabs).toHaveLength(2)

    const rightTab = workspace
      .snapshot()
      .tabs.find(tab => tab.kind === 'file' && tab.path === 'b.ts')!
    workspace.closeTab(rightTab.id)
    expect(workspace.resources.documents().map(file => file.path)).toEqual(['a.ts'])
    expect(workspace.snapshot().groups).toHaveLength(1)

    const lastTab = workspace.snapshot().tabs[0]!
    workspace.closeTab(lastTab.id)
    expect(workspace.resources.documents()).toHaveLength(0)
  })

  it('keeps the selection when materializing new or existing background sources', async () => {
    const workspace = useWorkspace()
    const visible = workspace.open({ path: 'BP/visible.json', content: '{}', preview: false })
    const changed = vi.fn()
    const selection = createMemo(() => workspace.activeTab()?.id)
    const owner = createLifetime()
    owner.run(() => createEffect(selection, changed, { defer: true }))
    await settledTick()
    changed.mockClear()
    try {
      const hidden = workspace.openInBackground({ path: 'BP/hidden.json', content: '{}' })
      workspace.openInBackground({ path: hidden.path, content: '{}' })
      expect(workspace.groupStore.getActiveTab(workspace.snapshot().focusedGroupId)?.id).toBe(
        visible.tab.id
      )
      expect(changed).not.toHaveBeenCalled()
      expect(workspace.snapshot().tabs).toHaveLength(1)
    } finally {
      owner.dispose()
    }
  })

  it('retains an unsaved source while a text tab is replaced by a visual editor', async () => {
    const workspace = useWorkspace()
    const opened = workspace.open({
      path: 'RP/animations/cow.animation.json',
      content: '{"animations":{}}',
      preview: false
    })
    const resource = workspace.getResource(opened.active.path)!
    await resource.commit('{"animations":{"animation.cow.walk":{}}}')
    const liveSource = await workspace.readResourceSource(opened.active.path)
    const dirty = resource.dirty.value
    // A mounted text session holds the resource until the tab-removal watcher
    // releases it. The replacement background document must acquire it first.
    const mountedSession = workspace.resources.acquire(resource.identity, () => resource)

    workspace.closeTab(opened.tab.id)
    workspace.openInBackground({
      path: opened.active.path,
      content: liveSource!,
      dirty
    })
    mountedSession.release()

    expect(workspace.getResource(opened.active.path)?.source.value).toBe(liveSource)
    expect(workspace.getResource(opened.active.path)?.dirty.value).toBe(true)
  })

  it('publishes a selection once', () => {
    const workspace = useWorkspace()
    const { tab } = workspace.open({ path: 'a.json', content: '{}', preview: false })
    workspace.open({ path: 'b.json', content: '{}', preview: false })
    const publications = vi.spyOn(workspace.groupStore.tabGroups, 'snapshot')
    workspace.setActiveTab(workspace.focusedGroupId(), tab.id)
    expect(publications).toHaveBeenCalledOnce()
  })

  it('derives a document dirty state from the host resource when one exists', async () => {
    const workspace = useWorkspace()
    workspace.open({ path: 'a.json', content: '{}', preview: false })
    await workspace.getResource('a.json')!.flush()
    expect(workspace.isDirtyNow('a.json')).toBe(false)
    expect(workspace.dirtyCount()).toBe(0)

    await workspace.getResource('a.json')!.commit('{"edited":true}')
    expect(workspace.isDirtyNow('a.json')).toBe(true)
    expect(workspace.dirtyCount()).toBe(1)
  })

  it('reacts when a visual resource becomes dirty after dirtyCount was read', async () => {
    const workspace = useWorkspace()
    expect(workspace.dirtyCount()).toBe(0)

    const handle = workspace.resources.acquire('texture:test', () =>
      createDocumentResource({
        identity: 'texture:test',
        file: { path: 'RP/textures/cow.png' }
      })
    )
    await handle.resource.load('0')
    await handle.resource.commit('1')

    expect(workspace.dirtyCount()).toBe(1)
    workspace.resources.discardOnRelease([handle.resource], new DiscardedEdits([handle.resource]))
    handle.release()
    expect(workspace.unsavedWork.filesNow('everything')).toEqual([])
    await vi.waitFor(() => expect(workspace.dirtyCount()).toBe(0))
  })

  describe('what is unsaved', () => {
    async function twoViews() {
      const host = new TabHost(createEditorDefinitionRegistry())
      const workspace = useWorkspace([], { tabHost: host })
      const text = workspace.open({ path: 'BP/a.json', content: '{}', preview: false })
      const visual = workspace.openSourceEditor({ path: 'BP/a.json', content: '{}' }, document =>
        createFlowTab({ path: document.path, preview: false })
      )
      // One view is mounted, and the other is a tab that nobody has looked at yet.
      host.acquire(text.tab)
      const other = workspace.open({ path: 'BP/b.json', content: '{}', preview: false })
      const resource = workspace.getResource('BP/a.json')!
      await resource.flush()
      await settledTick()
      const state = () => ({
        files: Object.keys(workspace.resources.unsavedPaths),
        count: workspace.dirtyCount(),
        tabs: [text, visual, other]
          .filter(({ tab }) => host.isDirty(tab.id))
          .map(({ tab }) => tab.id)
      })
      return { workspace, resource, text: text.tab.id, visual: visual.tab.id, state }
    }

    it('marks every view of a file until it is saved or undone', async () => {
      const { workspace, resource, text, visual, state } = await twoViews()
      workspace.resources.bindServices(editorServices({ saveText: savesText(async () => true) }))
      const clean = { files: [], count: 0, tabs: [] }
      const unsaved = { files: ['BP/a.json'], count: 1, tabs: [text, visual] }
      expect(state()).toEqual(clean)
      await resource.commit('{"a":1}', { allowInvalid: true })
      await settledTick()
      expect(state()).toEqual(unsaved)
      await resource.undo()
      await settledTick()
      expect(state()).toEqual(clean)
      await resource.commit('{"a":2}', { allowInvalid: true })
      await resource.save()
      await settledTick()
      expect(state()).toEqual(clean)
    })

    it('goes along when an unsaved file gets another name', async () => {
      const { workspace, resource, state } = await twoViews()
      await resource.commit('{"a":1}', { allowInvalid: true })
      await settledTick()
      const { tabs } = state()
      workspace.remapPath('BP/a.json', 'BP/moved.json')
      await settledTick()
      expect(state()).toEqual({ files: ['BP/moved.json'], count: 1, tabs })
    })

    it('forgets an unsaved file with its last tab', async () => {
      const { workspace, resource, text, visual, state } = await twoViews()
      await resource.commit('{"a":1}', { allowInvalid: true })
      workspace.closeTab(text)
      await workspace.tabHost.close(text)
      await settledTick()
      expect(state()).toEqual({ files: ['BP/a.json'], count: 1, tabs: [visual] })
      workspace.closeTab(visual, new DiscardedEdits([resource]))
      await settledTick()
      expect(state()).toEqual({ files: [], count: 0, tabs: [] })
    })

    it('knows a file that only a visual editor holds', async () => {
      const { workspace, state } = await twoViews()
      const handle = workspace.resources.acquire('texture:cow', () =>
        createDocumentResource({
          identity: 'texture:cow',
          file: { path: './RP\\textures\\cow.png' }
        })
      )
      await handle.resource.load('0')
      await handle.resource.commit('1')
      await settledTick()
      expect(state()).toEqual({ files: ['RP/textures/cow.png'], count: 1, tabs: [] })
      workspace.resources.discardOnRelease([handle.resource], new DiscardedEdits([handle.resource]))
      handle.release()
      await settledTick()
      expect(state().count).toBe(0)
    })

    it('asks no tab while everything is saved', async () => {
      const { workspace, text } = await twoViews()
      const sources = vi.spyOn(workspace.tabHost, 'sourcePaths')
      const lookups = vi.spyOn(workspace.resources, 'forPath')
      expect(workspace.tabHost.isDirty(text)).toBe(false)
      expect(sources).not.toHaveBeenCalled()
      expect(lookups).not.toHaveBeenCalled()
    })
  })

  it('counts dirty background resources that have no open tab', async () => {
    const workspace = useWorkspace()
    const background = workspace.openInBackground({ path: 'BP/hidden.json', content: '{}' })
    expect(workspace.snapshot().tabs.find(tab => tab.path === background.path)).toBeUndefined()

    await workspace.getResource(background.path)!.commit('{"edited":true}')
    expect(workspace.isDirtyNow(background.path)).toBe(true)
    expect(workspace.dirtyCount()).toBe(1)

    workspace.open({ path: 'BP/visible.json', content: '{}', preview: false })
    const tabbed = workspace.getResource('BP/visible.json')!
    await tabbed.flush()
    await tabbed.commit('{"also":true}')
    expect(workspace.dirtyCount()).toBe(2)
  })

  it('returns binary drafts and notifies remaining listeners when a move listener fails', () => {
    const workspace = useWorkspace()
    const failure = new Error('Listener failed')
    workspace.controller.sources.set('src/a.png', new Uint8Array([1]))
    workspace.subscribeMoves(() => {
      throw failure
    })
    const next = vi.fn()
    workspace.subscribeMoves(next)
    expect(workspace.remapPath('src', 'lib')).toEqual({
      drafts: [['src/a.png', 'lib/a.png']],
      errors: [failure]
    })
    expect(next).toHaveBeenCalledOnce()
  })

  it('keeps the document of a file that moves, with its unsaved changes', async () => {
    const workspace = useWorkspace()
    const document = workspace.openInBackground({ path: 'src/a.ts', content: 'a' })

    await document.commit('edited')
    expect(document.path).toBe('src/a.ts')
    workspace.remapPath('src', 'lib')
    expect(document.path).toBe('lib/a.ts')
    expect(workspace.getResource('src/a.ts')).toBeUndefined()
    expect(workspace.resources.forPath('lib/a.ts')).toEqual([document])
    expect(document.snapshot()).toMatchObject({ source: 'edited', dirty: true })
  })

  it.each([
    ['RP/particles/a.txt', 'RP/particles/a.json'],
    ['RP/particles/a.json', 'RP/particles/a.txt']
  ])('keeps one document when %s becomes %s, and whoever reads it', async (from, to) => {
    const text = '{"b":1}'
    const workspace = useWorkspace()
    workspace.open({ path: from, content: '{}', preview: false })
    const document = workspace.getResource(from)!
    document.readJson()
    await document.flush()
    await document.commit(text)
    workspace.remapPath(from, to)

    const studio = workspace.resources.acquireDocument(to)
    await document.flush()
    expect(studio.resource).toBe(document)
    expect(workspace.resources.forPath(to)).toEqual([document])
    expect(document.snapshot()).toMatchObject({ parsed: { b: 1 }, source: text, dirty: true })
    await document.undo()
    expect(document.snapshot()).toMatchObject({ parsed: {}, source: '{}', dirty: false })
    studio.release()
  })

  describe('the place in a text whose file is renamed', () => {
    const place = {
      textScroll: { line: 40, offset: 3, left: 0 },
      textSelection: { ranges: [{ anchor: 5, head: 9 }], main: 0 }
    }
    const openText = (path: string) => {
      const registry = createEditorDefinitionRegistry()
      const workspace = useWorkspace([], { tabHost: new TabHost(registry) })
      const show = (path: string, content: string) =>
        workspace.open({ path, content, preview: false }).tab
      const tab = show(path, 'some long text')
      workspace.tabHost.acquire(tab).connectViewState!(() => place)
      return { workspace, tab, show }
    }

    it.each([
      ['the file', 'src/a.txt', 'src/b.txt'],
      ['its folder', 'src', 'lib']
    ])('stays when %s gets another name', async (_, from, to) => {
      const { workspace, tab } = openText('src/a.txt')
      workspace.remapPath(from, to)
      expect(workspace.tabHost.acquire(tab).snapshotViewState!()).toMatchObject(place)
      await workspace.disposeActivation()
    })

    it('stays when the tab is looked up before it is shown again', async () => {
      const { workspace, tab } = openText('src/a.txt')
      workspace.remapPath('src/a.txt', 'src/b.txt')
      expect(workspace.tabHost.get(tab.id, tab)).toBeUndefined()
      expect(workspace.tabHost.acquire(tab).snapshotViewState!()).toMatchObject(place)
      await workspace.disposeActivation()
    })

    it('is found again when the file was closed', async () => {
      const { workspace, tab, show } = openText('src/a.txt')
      workspace.closeTab(tab.id)
      await workspace.tabHost.close(tab.id)
      workspace.remapPath('src', 'lib')
      const again = show('lib/a.txt', 'some long text')
      expect(workspace.tabHost.acquire(again).snapshotViewState!()).toMatchObject(place)
      await workspace.disposeActivation()
    })

    it('is not used for a new file with the old name', async () => {
      const { workspace, tab, show } = openText('src/a.txt')
      workspace.remapPath('src/a.txt', 'src/b.txt')
      workspace.tabHost.acquire(tab)
      const other = show('src/a.txt', 'new')
      expect(workspace.tabHost.acquire(other).snapshotViewState!()).not.toHaveProperty('textScroll')
      await workspace.disposeActivation()
    })
  })

  it('does not move an imported file onto one that is open', async () => {
    const workspace = useWorkspace()
    const [from, to] = ['/downloads/a.txt', 'BP/a.txt']
    workspace.open({ path: from, content: 'from', preview: false })
    workspace.open({ path: to, content: 'to', preview: false })
    const documents = [workspace.getResource(from), workspace.getResource(to)]
    expect(() => workspace.adoptExternalPath(from, to)).toThrow(`${to} is still open`)
    expect([workspace.getResource(from), workspace.getResource(to)]).toEqual(documents)
    expect(workspace.groupStore.listTabs().map(tab => tab.path)).toEqual([from, to])
  })

  it('refuses a broken replacement for as long as its path says JSON', async () => {
    const workspace = useWorkspace()
    workspace.open({ path: 'a.txt', content: '{"b":1}', preview: false })
    const document = workspace.getResource('a.txt')!
    await document.flush()
    expect(await document.commit('{"b":')).toBe(true)
    await document.undo()
    workspace.remapPath('a.txt', 'a.json')
    expect(await document.commit('{"b":')).toBe(false)
    expect(document.snapshot()).toMatchObject({ source: '{"b":1}', dirty: false })
  })

  it('parses JSONC comments on a shared resource immediately via the shared tape', async () => {
    const workspace = useWorkspace([
      { path: 'BP/demo.jsonc', content: '{ /* comment */ "value": 1 }' }
    ])
    const resource = workspace.getResource('BP/demo.jsonc')!
    resource.readJson()
    await resource.flush()

    expect(resource.parsed.value).toEqual({ value: 1 })
    expect(resource.dirty.value).toBe(false)
  })

  it('parses a document only while someone needs more than its text', async () => {
    const wholeReads = vi.spyOn(Tape.prototype as never as { readAll(): boolean }, 'readAll')
    const updates = vi.spyOn(Tape.prototype, 'update')
    try {
      const workspace = useWorkspace()
      workspace.openInBackground({ path: 'BP/demo.json', content: '{"value":1}' })
      const resource = workspace.getResource('BP/demo.json')!
      const type = (from: number, to: number, text: string) =>
        resource.document.edit({ changes: [{ from, to, insert: Text.of(text) }] })
      type(9, 10, '2')
      await resource.flush()
      expect(resource.source.value).toBe('{"value":2}')
      expect(wholeReads).not.toHaveBeenCalled()

      // A structured edit still gets the value of the current text.
      await resource.edit((_, value) => {
        expect(value()).toEqual({ value: 2 })
        return null
      })
      expect(wholeReads).toHaveBeenCalledTimes(1)
      type(9, 10, '3')
      await resource.flush()

      const release = resource.readJson()
      await resource.flush()
      expect(resource.snapshot()).toMatchObject({ parsed: { value: 3 }, loading: false })
      expect(wholeReads).toHaveBeenCalledTimes(1)
      type(9, 11, '')
      await resource.flush()
      expect(resource.snapshot().sourceError).toBeTruthy()

      release()
      const updatesBefore = updates.mock.calls.length
      type(9, 9, '4}')
      await resource.flush()
      expect(updates).toHaveBeenCalledTimes(updatesBefore)
      expect(resource.snapshot().sourceError).toBeNull()
    } finally {
      wholeReads.mockRestore()
      updates.mockRestore()
    }
  })

  it('keeps a draft unsaved when a studio has its file already', async () => {
    const workspace = useWorkspace()
    const studio = workspace.resources.acquire('document:json:bp/demo.json', () =>
      createDocumentResource({
        identity: 'document:json:bp/demo.json',
        initialSource: '{"from":"disk"}',
        file: { path: 'BP/demo.json' }
      })
    )
    await studio.resource.flush()

    workspace.openInBackground({
      path: 'BP/demo.json',
      content: '{"from":"draft"}',
      baseline: '{"from":"disk"}',
      dirty: true
    })
    await studio.resource.flush()
    expect(studio.resource.snapshot()).toMatchObject({ source: '{"from":"draft"}', dirty: true })
    await studio.resource.undo()
    expect(studio.resource.snapshot()).toMatchObject({ source: '{"from":"disk"}', dirty: false })
    studio.release()
  })

  it.each([
    ['another version', '{"from":"outside"}', true],
    ['the version of the draft', '{"from":"disk"}', false]
  ])('keeps the version of a draft when a studio reads %s', async (_, onDisk, conflicts) => {
    for (const isRead of [true, false]) {
      const workspace = useWorkspace()
      const read = Promise.withResolvers<string>()
      workspace.resources.bindServices(editorServices({ readExternalText: () => read.promise }))
      const studio = workspace.resources.acquireDocument('BP/demo.json')
      if (isRead) {
        read.resolve(onDisk)
        await studio.resource.flush()
      }
      workspace.openInBackground({
        path: 'BP/demo.json',
        content: '{"from":"draft"}',
        baseline: '{"from":"disk"}',
        dirty: true
      })
      read.resolve(onDisk)
      await studio.resource.flush()

      expect(studio.resource.diskBaseline()).toBe('{"from":"disk"}')
      expect(studio.resource.snapshot()).toMatchObject({
        source: '{"from":"draft"}',
        dirty: true,
        sourceConflict: conflicts,
        externalSourceText: conflicts ? onDisk : null
      })
      studio.release()
      await workspace.disposeActivation()
    }
  })

  it('reports a conflict when the file of a draft is gone', async () => {
    const workspace = useWorkspace()
    workspace.resources.bindServices(
      editorServices({
        readExternalText: async () => {
          throw Object.assign(new Error('Missing'), { code: 'not-found' })
        }
      })
    )
    const studio = workspace.resources.acquireDocument('BP/demo.json')
    await studio.resource.flush()
    workspace.openInBackground({
      path: 'BP/demo.json',
      content: '{"from":"draft"}',
      baseline: '{"from":"disk"}',
      dirty: true
    })
    await studio.resource.flush()
    expect(studio.resource.diskBaseline()).toBe('{"from":"disk"}')
    expect(studio.resource.snapshot()).toMatchObject({
      source: '{"from":"draft"}',
      sourceConflict: true,
      externalSourceText: null
    })
    studio.release()
    await workspace.disposeActivation()
  })

  it('hydrates document metadata from a preview-created source resource', async () => {
    const workspace = useWorkspace()
    const previewResource = workspace.resources.acquire('document:json:bp/demo.json', () =>
      createDocumentResource({
        identity: 'document:json:bp/demo.json',
        initialSource: '',
        file: { path: 'BP/demo.json' }
      })
    )
    await previewResource.resource.flush()

    const document = workspace.openInBackground({
      path: 'BP/demo.json',
      content: '{"from":"file"}'
    })
    await workspace.getResource(document.path)!.flush()

    expect(workspace.getResource(document.path)!.source.value).toBe('{"from":"file"}')
    expect(workspace.getResource(document.path)!.dirty.value).toBe(false)
    previewResource.release()
    workspace.closeDeleted(document.path)
  })

  it('waits for canonical source loading when reading a live resource', async () => {
    const workspace = useWorkspace()
    let releaseRead: ((source: string) => void) | undefined
    workspace.resources.bindServices(
      editorServices({
        readExternalText: () =>
          new Promise<string>(resolve => {
            releaseRead = resolve
          })
      })
    )
    const handle = workspace.resources.acquireDocument('BP/live.json')

    let settled = false
    const source = workspace.readResourceSource('BP/live.json').then(value => {
      settled = true
      return value
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    releaseRead?.('canonical')
    await expect(source).resolves.toBe('canonical')
    expect(handle.resource.source.value).toBe('canonical')
    handle.release()
  })

  it('does not rehydrate a source while a canonical source resource is dirty', async () => {
    const workspace = useWorkspace()
    const document = workspace.resources.acquire('document:json:bp/demo.json', () =>
      createDocumentResource({
        identity: 'document:json:bp/demo.json',
        initialSource: '{"live":true}',
        file: { path: 'BP/demo.json' }
      })
    )
    await document.resource.commit('{"live":true}\n', { allowInvalid: true })

    workspace.openInBackground({
      path: 'BP/demo.json',
      content: '{"disk":true}'
    })

    expect(document.resource.source.value).toBe('{"live":true}\n')
    expect(document.resource.dirty.value).toBe(true)
    document.release()
    workspace.closeDeleted('BP/demo.json')
  })

  it('disposeActivation closes the controller and installs a fresh one', async () => {
    const workspace = useWorkspace()
    const first = workspace.controller
    workspace.openInBackground({ path: 'a.ts', content: 'a' })
    expect(workspace.resources.documents()).toHaveLength(1)
    await workspace.disposeActivation()
    expect(workspace.controller).not.toBe(first)
    expect(workspace.resources.documents()).toHaveLength(0)
    await workspace.controller.write('b.ts', async () => 1)
  })

  it('installs a usable fresh activation even when tab-host cleanup fails', async () => {
    const host = new TabHost(editorCatalog())
    const workspace = useWorkspace([], { tabHost: host })
    const first = workspace.controller
    const failure = new Error('resource cleanup failed')
    vi.spyOn(host, 'clear').mockRejectedValueOnce(failure)
    await expect(workspace.disposeActivation()).rejects.toBe(failure)
    expect(workspace.controller).not.toBe(first)
    await expect(workspace.controller.write('b.ts', async () => 1)).resolves.toBe(1)
  })
})

describe('resource-owned Save All', () => {
  it('reverts a background document after the storage reader is bound later', async () => {
    const workspace = useWorkspace()
    workspace.openInBackground({ path: 'hidden.ts', content: 'original' })
    const resource = workspace.getResource('hidden.ts')!
    await resource.commit('edited')
    const readExternalText = vi.fn(async () => 'canonical')
    workspace.resources.bindServices(editorServices({ readExternalText }))
    await expect(resource.revert()).resolves.toBe(true)
    expect(readExternalText).toHaveBeenCalledExactlyOnceWith('hidden.ts')
    expect(resource.source.value).toBe('canonical')
    expect(resource.dirty.value).toBe(false)
  })

  it('persists background documents opened before persistence was configured', async () => {
    const workspace = useWorkspace()
    workspace.openInBackground({ path: 'hidden.ts', content: 'original' })
    const resource = workspace.getResource('hidden.ts')!
    await resource.commit('edited')
    const saveText = vi.fn(async () => true)
    workspace.resources.bindServices(editorServices({ saveText: savesText(saveText) }))
    await workspace.saveAll()
    expect(saveText).toHaveBeenCalledExactlyOnceWith('hidden.ts', 'edited')
    expect(workspace.dirtyCount()).toBe(0)
    expect(workspace.snapshot().tabs).toHaveLength(0)
  })

  it('continues after failure and leaves only the failed owner dirty', async () => {
    const workspace = useWorkspace()
    workspace.resources.bindServices(
      editorServices({
        saveText: savesText(async path => {
          if (path === 'failed.ts') throw new Error('Permission denied')
          return true
        })
      })
    )
    for (const path of ['first.ts', 'failed.ts', 'last.ts']) {
      workspace.openInBackground({ path, content: 'old' })
      await workspace.getResource(path)!.commit('edited')
    }
    await expect(workspace.saveAll()).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: 'Permission denied' })]
    })
    expect(workspace.getResource('first.ts')!.dirty.value).toBe(false)
    expect(workspace.getResource('failed.ts')!.dirty.value).toBe(true)
    expect(workspace.getResource('last.ts')!.dirty.value).toBe(false)
  })

  it('persists canonical sources once when a collection and background view share them', async () => {
    const workspace = useWorkspace()
    const saveText = vi.fn(async () => true)
    workspace.resources.bindServices(editorServices({ saveText: savesText(saveText) }))
    workspace.openInBackground({ path: 'shared.ts', content: 'old' })
    const source = workspace.getResource('shared.ts')!
    await source.commit('edited')
    workspace.resources.acquire('collection:shared', () =>
      createResourceCollection(
        'collection:shared',
        () => [source],
        () => {}
      )
    )
    await workspace.saveAll()
    expect(saveText).toHaveBeenCalledOnce()
    expect(workspace.dirtyCount()).toBe(0)
  })

  it('does not start another resource write after activation reset', async () => {
    const workspace = useWorkspace()
    const releases: Array<() => void> = []
    const saveText = vi.fn(
      () =>
        new Promise<boolean>(resolve => {
          releases.push(() => resolve(true))
        })
    )
    workspace.resources.bindServices(editorServices({ saveText: savesText(saveText) }))
    // Exceed SAVE_ALL_CONCURRENCY (8) so file-8.ts stays queued behind the active batch.
    for (let index = 0; index < 9; index++) {
      const path = `file-${index}.ts`
      workspace.openInBackground({ path, content: 'old' })
      await workspace.getResource(path)!.commit('edited')
    }
    const pending = workspace.saveAll()
    await vi.waitFor(() => expect(saveText).toHaveBeenCalledTimes(8))
    workspace.startProject(null)
    releases.splice(0).forEach(release => release())
    await expect(pending).rejects.toThrow('Workspace operation is stale')
    expect(saveText).toHaveBeenCalledTimes(8)
    expect(workspace.getResource('file-8.ts')!.dirty.value).toBe(true)
  })

  it('keeps an unavailable background persistence service dirty', async () => {
    const workspace = useWorkspace()
    workspace.openInBackground({ path: 'hidden.ts', content: 'old' })
    await workspace.getResource('hidden.ts')!.commit('edited')
    await expect(workspace.saveAll()).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: 'Saving is not available for hidden.ts.' })]
    })
    expect(workspace.dirtyCount()).toBe(1)
  })
})

it('releases documents and installs fresh services even when clearing groups fails', async () => {
  const workspace = useWorkspace()
  workspace.provideServices(() => editorServices({}))
  const previous = workspace.controller
  const services = workspace.resources.services
  workspace.openInBackground({ path: 'old.ts', content: 'old' })
  const groups = workspace.groupStore
  const clear = groups.clear.bind(groups)
  const failure = new Error('group listener failed')
  vi.spyOn(groups, 'clear').mockImplementationOnce(() => {
    clear()
    throw failure
  })
  await expect(workspace.disposeActivation()).rejects.toBe(failure)
  expect(workspace.controller).not.toBe(previous)
  expect(workspace.resources.services).not.toBe(services)
  expect(workspace.resources.list()).toEqual([])
  await workspace.disposeActivation()
})

it('drains a project once when disposal overlaps a close', async () => {
  const workspace = useWorkspace()
  const gate = Promise.withResolvers<void>()
  const drain = vi.spyOn(workspace.controller, 'flush').mockReturnValue(gate.promise)
  const clear = vi.spyOn(workspace.tabHost, 'clear')
  const first = workspace.disposeActivation()
  const second = workspace.disposeActivation()
  gate.resolve()
  await Promise.all([first, second])
  expect(drain).toHaveBeenCalledOnce()
  expect(clear).toHaveBeenCalledOnce()
})

it('pins a preview on the first edit without scanning tabs on every later key', async () => {
  const workspace = useWorkspace()
  const { tab, active } = workspace.open({ path: 'notes.ts', content: '', preview: true })
  const file = active.document
  const type = () => file.edit({ changes: [{ from: 0, to: 0, insert: file.text.create('a') }] })
  type()
  expect(tab.preview).toBe(false)
  await vi.waitFor(() => expect(workspace.resources.unsaved().has(active)).toBe(true))
  const list = vi.spyOn(workspace.groupStore, 'listTabs')
  type()
  expect(list).not.toHaveBeenCalled()
  await workspace.disposeActivation()
})
