import { editorServices } from '../../../test/editorServices'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { savesText } from '../../../test/savedFiles'
import { createEditorDefinitionRegistry, fileEditorStub } from '../../../test/editorRegistry'
import { createJsonFormTab } from '~/features/json-form/jsonFormContracts'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'
import { TabHost } from './tabHost'
import { useIdeWorkspace } from '../../../test/workspace'
import {
  createFeatureCompositeProbe,
  type FeatureCompositeProbeTab
} from './featureTabTestFixtures'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** A workspace whose studio holds the documents of its two files, as visual editors do. */
function setup() {
  const files: Record<string, string> = { 'scene.json': '{}', 'walk.json': '{}', 'a.json': '{}' }
  const registry = createEditorDefinitionRegistry()
  registry.register({
    ...fileEditorStub(),
    kind: 'feature-composite-probe' as never,
    createSession: ({ tab, resources }) => ({
      resources: [tab.path, (tab as FeatureCompositeProbeTab).memberSource].map(path =>
        resources.acquireDocument(path)
      )
    })
  })
  const host = new TabHost(registry)
  const workspace = useIdeWorkspace([], { tabHost: host })
  const saveText = vi.fn(async (path: string, source: string) => {
    files[path] = source
  })
  workspace.resources.bindServices(
    editorServices({
      readText: async path => files[path]!,
      readExternalText: async path => files[path]!,
      saveText: savesText(saveText)
    })
  )
  cleanups.push(() => workspace.disposeActivation())
  const openStudio = () =>
    workspace.openEditorTab(
      createFeatureCompositeProbe({
        path: 'scene.json',
        memberSource: 'walk.json',
        preview: false
      }),
      () => false
    ).tab
  async function close(tabId: string) {
    workspace.closeTab(tabId)
    await host.close(tabId)
  }
  return { workspace, host, registry, files, saveText, openStudio, close }
}

describe('closing a tab', () => {
  it('keeps unsaved changes that a tab without a session still shows', async () => {
    const { workspace, host, openStudio, close } = setup()
    const shown = openStudio()
    const waiting = openStudio()
    host.acquire(shown)
    const walk = workspace.getResource('walk.json')!
    await walk.flush()
    await walk.commit('{"walk":1}')

    expect(host.unsavedWork.lostPathsNow([shown.id])).toEqual([])
    await close(shown.id)
    expect(workspace.getResource('walk.json')).toBe(walk)
    expect(walk.snapshot()).toMatchObject({ source: '{"walk":1}', dirty: true })

    expect(host.unsavedWork.lostPathsNow([waiting.id])).toEqual(['walk.json'])
    workspace.closeTab(waiting.id, new DiscardedEdits([walk]))
    await host.close(waiting.id)
    expect(workspace.resources.list()).toEqual([])
  })

  it('asks about every file that only the closing tabs show, whichever has a session', async () => {
    const { workspace, host, openStudio } = setup()
    const shown = openStudio()
    const waiting = openStudio()
    host.acquire(shown)
    for (const path of ['scene.json', 'walk.json']) {
      const document = workspace.getResource(path)!
      await document.flush()
      await document.commit('{"edited":1}')
    }
    expect(host.unsavedWork.lostPathsNow([shown.id])).toEqual([])
    expect(host.unsavedWork.lostPathsNow([shown.id, waiting.id])).toEqual([
      'scene.json',
      'walk.json'
    ])
  })

  it('asks about edits in the file of a studio that only reads it', async () => {
    const { workspace, host, registry, openStudio } = setup()
    registry.register({
      ...fileEditorStub(),
      kind: 'feature-composite-probe' as never,
      createSession: ({ tab, resources }) => ({
        resources: [
          resources.acquire('studio', () => {
            const walk = resources.acquireDocument((tab as FeatureCompositeProbeTab).memberSource)
            const collection = createResourceCollection<object>(
              'studio',
              () => [walk.resource],
              walk.release
            )
            return { ...collection, sourcePaths: [tab.path, 'walk.json'] }
          })
        ]
      })
    })
    host.acquire(openStudio())
    const text = workspace.open({ path: 'scene.json', content: '{}', preview: false }).tab
    await workspace.getResource('scene.json')!.commit('{"edited":1}')
    await workspace.getResource('walk.json')!.commit('{"walk":1}')
    expect(host.unsavedWork.lostPathsNow([text.id])).toEqual(['scene.json'])
  })

  it('keeps a file that was opened without a tab until its first tab closes', async () => {
    const { workspace, close } = setup()
    workspace.openInBackground({ path: 'a.json', content: '{}' })
    const document = workspace.getResource('a.json')!
    const other = workspace.open({ path: 'other.json', content: '{}', preview: false }).tab
    await close(other.id)
    expect(workspace.getResource('a.json')).toBe(document)
    const { tab } = workspace.open({ path: 'a.json', content: '{}', preview: false })
    expect(workspace.getResource('a.json')).toBe(document)
    await close(tab.id)
    expect(workspace.getResource('a.json')).toBeUndefined()
  })

  it('keeps the text of a tab whose session has not been made yet', async () => {
    const { workspace } = setup()
    const text = workspace.open({ path: 'a.json', content: '{"a":1}', dirty: true }).tab
    const document = workspace.getResource('a.json')!
    const form = workspace.openSourceEditor({ path: 'a.json' }, ({ path }) =>
      createJsonFormTab({ path })
    ).tab
    workspace.closeTab(text.id)
    expect(workspace.getResource('a.json')).toBe(document)
    expect(document.snapshot()).toMatchObject({ source: '{"a":1}', dirty: true })
    workspace.closeTab(form.id, new DiscardedEdits([document]))
    expect(workspace.getResource('a.json')).toBeUndefined()
  })
})

describe('deleting a file', () => {
  it('opens the unsaved document of a deleted studio in a pinned tab', async () => {
    const { workspace, host, openStudio } = setup()
    const studio = openStudio()
    host.acquire(studio)
    const walk = workspace.getResource('walk.json')!
    await walk.flush()
    await walk.commit('{"walk":1}')
    workspace.closeDeleted('scene.json')
    await host.whenClosed(studio.id)
    const [remaining] = workspace.groupStore.listTabs()
    expect(remaining).toMatchObject({ kind: 'file', path: 'walk.json', preview: false })
    expect(workspace.getResource('walk.json')).toBe(walk)
    expect(walk.snapshot()).toMatchObject({ source: '{"walk":1}', dirty: true })

    await workspace.closeTab(remaining!.id, new DiscardedEdits([walk]))
    expect(workspace.groupStore.listTabs()).toEqual([])
    expect(workspace.resources.list()).toEqual([])
  })

  it('keeps edits that are newer than what the user discarded', async () => {
    const { workspace } = setup()
    const { tab } = workspace.open({ path: 'a.json', content: '{}', preview: false })
    const document = workspace.getResource('a.json')!
    await document.commit('{"a":1}')
    const discarded = new DiscardedEdits([document])
    await document.commit('{"a":2}')
    workspace.closeDeleted('a.json', discarded)
    expect(workspace.groupStore.listTabs()).toEqual([tab])
    workspace.closeDeleted('a.json', new DiscardedEdits([document]))
    expect(workspace.groupStore.listTabs()).toEqual([])
    expect(workspace.getResource('a.json')).toBeUndefined()
  })
})

describe('renaming', () => {
  it.each(['at once', 'later'])(
    'leaves the text editable whose tab gets its next session %s',
    async when => {
      const { workspace, host, files } = setup()
      const { tab } = workspace.open({ path: 'a.json', content: '{}', preview: false })
      host.acquire(tab)
      const document = workspace.getResource('a.json')!
      await document.commit('{"a":1}')
      workspace.remapPath('a.json', 'b.json')
      // The pane asks for the session of the renamed file, which closes the one before.
      expect(host.get(tab.id, tab)).toBeUndefined()
      if (when === 'later') await host.close(tab.id)
      expect(host.acquire(tab).resources).toEqual([document])
      await host.close('another tab')
      await new Promise(resolve => setTimeout(resolve))
      expect(workspace.getResource('b.json')).toBe(document)
      expect(await document.commit('{"a":2}')).toBe(true)
      expect(await document.save()).toBe(true)
      expect(files['b.json']).toBe('{"a":2}')
    }
  )

  it('moves the files of a folder that only a studio has open, with their changes', async () => {
    const { workspace, host } = setup()
    const studio = workspace.openEditorTab(
      createFeatureCompositeProbe({
        path: 'old/scene.json',
        memberSource: 'old/walk.json',
        preview: false
      })
    ).tab
    workspace.resources.bindServices(editorServices({ readText: async () => '{}' }))
    host.acquire(studio)
    const walk = workspace.getResource('old/walk.json')!
    await walk.flush()
    await walk.commit('{"walk":1}')
    workspace.remapPath('old', 'new')
    expect(workspace.getResource('new/walk.json')).toBe(walk)
    expect(workspace.getResource('old/walk.json')).toBeUndefined()
    expect(walk.snapshot()).toMatchObject({ source: '{"walk":1}', dirty: true })
    expect(host.isDirty(studio.id)).toBe(true)
  })
})

it('closes a preview replaced before its first publication', async () => {
  const { workspace, host } = setup()
  const { tab } = workspace.open({ path: 'a.json', content: '{}' })
  host.acquire(tab)
  workspace.open({ path: 'other.json', content: '{}' })
  await new Promise(resolve => setTimeout(resolve))
  expect(host.get(tab.id)).toBeUndefined()
  expect(workspace.getResource('a.json')).toBeUndefined()
})

it('keeps a document acquired after admission through rename and reuse of the old path', () => {
  const { workspace, openStudio } = setup()
  const waiting = openStudio()
  const reader = workspace.resources.acquireDocument('walk.json', { initialSource: '{}' })
  reader.release()
  workspace.remapPath('walk.json', 'run.json')
  const other = workspace.open({ path: 'walk.json', content: 'other' })
  expect(workspace.getResource('run.json')).toBe(reader.resource)
  workspace.closeTab(waiting.id)
  expect(workspace.getResource('run.json')).toBeUndefined()
  expect(workspace.getResource('walk.json')).toBe(other.active)
})

it('keeps unsaved text after the last temporary reader leaves', async () => {
  const { workspace } = setup()
  const reader = workspace.resources.acquireDocument('a.json', { initialSource: '{}' })
  await reader.resource.commit('{"late":1}')
  reader.release()
  expect(workspace.getResource('a.json')).toBe(reader.resource)
  await workspace.resources.saveAll()
  expect(workspace.getResource('a.json')).toBeUndefined()
})

it('checks the discarded revision again when the last reader leaves', async () => {
  const { workspace } = setup()
  const { tab, active } = workspace.open({ path: 'a.json', content: '{}' })
  const reader = workspace.resources.acquireDocument(tab.path)
  await active.commit('{"first":1}')
  workspace.closeDeleted(tab.path, new DiscardedEdits([active]))
  await active.commit('{"second":2}')
  reader.release()
  expect(workspace.getResource('a.json')).toBe(active)
  expect(active.snapshot().source).toBe('{"second":2}')
})

it('releases a collection after its last approved child closes', async () => {
  const { workspace, host, registry, openStudio } = setup()
  registry.register({
    ...fileEditorStub(),
    kind: 'feature-composite-probe' as never,
    createSession: ({ resources }) => ({
      resources: [
        resources.acquire('studio', () => {
          const child = resources.acquireDocument('walk.json')
          return createResourceCollection('studio', () => [child.resource], child.release)
        })
      ]
    })
  })
  const tab = openStudio()
  host.acquire(tab)
  const child = workspace.getResource('walk.json')!
  await child.flush()
  await child.commit('{"changed":1}')
  workspace.closeDeleted(tab.path, new DiscardedEdits([child]))
  await host.whenClosed(tab.id)
  expect(workspace.resources.list()).toEqual([])
})

it('invalidates clean bytes only when the last lease on the moved file ends', async () => {
  const { workspace } = setup()
  const { tab } = workspace.open({ path: 'a.json', content: '{}' })
  const reader = workspace.resources.acquireDocument(tab.path)
  const { sources } = workspace.controller
  sources.setDocument('a.json', new Uint8Array([1]), false)
  workspace.remapPath('a.json', 'b.json')
  await workspace.closeTab(tab.id)
  expect(sources.getBytes('b.json')).toEqual(new Uint8Array([1]))
  reader.release()
  expect(sources.getBytes('b.json')).toBeNull()
})

it('keeps an edit admitted after approval that is still in the queue at release', async () => {
  const { workspace } = setup()
  const { tab, active } = workspace.open({ path: 'a.json', content: '{}' })
  const reader = workspace.resources.acquireDocument(tab.path)
  await active.commit('{"first":1}')
  workspace.closeDeleted(tab.path, new DiscardedEdits([active]))
  const gate = active.reserveTransaction()
  await gate.ready
  const pending = active.commit('{"second":2}')
  reader.release()
  gate.release()
  expect(await pending).toBe(true)
  expect(workspace.getResource('a.json')).toBe(active)
  expect(active.snapshot().source).toBe('{"second":2}')
})
