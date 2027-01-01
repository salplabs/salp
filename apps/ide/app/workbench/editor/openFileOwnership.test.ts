import { editorServices } from '../../../test/editorServices'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { savesText } from '../../../test/savedFiles'
import { createEditorDefinitionRegistry, fileEditorStub } from '../../../test/editorRegistry'
import { createJsonFormTab } from '~/features/json-form/jsonFormContracts'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'
import { TabHost } from './tabHost'
import { useIdeWorkspace } from './useIdeWorkspace'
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
  const host = new TabHost({ registry })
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
    await close(waiting.id)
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
    workspace.closeTab(form.id)
    expect(workspace.getResource('a.json')).toBeUndefined()
  })
})

describe('deleting a file', () => {
  it('keeps a studio open that has unsaved changes of another file', async () => {
    const { workspace, host, openStudio } = setup()
    const studio = openStudio()
    host.acquire(studio)
    const walk = workspace.getResource('walk.json')!
    await walk.flush()
    await walk.commit('{"walk":1}')
    workspace.closeDeleted('scene.json')
    expect(workspace.groupStore.listTabs()).toEqual([studio])
    expect(walk.snapshot()).toMatchObject({ source: '{"walk":1}', dirty: true })

    workspace.closeDeleted('scene.json', new DiscardedEdits([walk]))
    await host.close(studio.id)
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
