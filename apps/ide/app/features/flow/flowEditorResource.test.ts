import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import { describe, expect, it } from 'vitest'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { createProjectDocumentResource } from '~/workbench/resources/editorResources'
import { acquireFlowResource, type FlowResource } from './flowEditorResource'
import { createFlowSession } from './ui/parts'
import { createFlowTab } from './flowContracts'
import { FLOW_LAYOUT_FILE } from '@salplabs/editor-flow'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

describe('flowEditorResource', () => {
  it('unifies dirty/close across entity source and layout sidecar', async () => {
    const store = new EditorResourceRegistry()
    const sources = new Map<string, string>([
      ['BP/entities/Cow.json', '{"minecraft:entity":{}}'],
      [FLOW_LAYOUT_FILE, '{"version":3,"layouts":{}}']
    ])
    const acquireDocument = (path: string) =>
      store.acquire(`document:json:${normalizeDocumentPath(path)}`, () =>
        createProjectDocumentResource({
          identity: `document:json:${normalizeDocumentPath(path)}`,
          file: { path },
          services: editorServices({
            saveText: savesText((path, content) => sources.set(path, content)),
            async readExternalText(nextPath) {
              return sources.get(nextPath)!
            }
          })
        })
      )

    const handle = acquireFlowResource('BP/entities/Cow.json', store, acquireDocument)
    const flow = handle.resource
    await flow.flush()
    const source = flow.sourceDocuments.value.source!
    const layout = flow.sourceDocuments.value.layout!

    expect(flow.identity).toBe(`flow:${source.identity}`)

    await source.commit('{"minecraft:entity":{"edited":true}}', { allowInvalid: true })
    expect(flow.dirty.value).toBe(true)
    await layout.commit('{"version":3,"layouts":{"bp/entities/cow.json":{"cards":{}}}}', {
      allowInvalid: true
    })
    expect(flow.dirty.value).toBe(true)

    await expect(flow.save()).resolves.toBe(true)
    expect(flow.dirty.value).toBe(false)
    expect(source.dirty.value).toBe(false)
    expect(layout.dirty.value).toBe(false)

    const baseline = store.list().length
    await flow.close!()
    handle.release()
    expect(store.list().length).toBeLessThan(baseline)
    expect(store.list().some(resource => resource.identity.startsWith('flow:'))).toBe(false)
    store.clear()
  })

  it('reverts a renamed canonical source through its current path', async () => {
    const original = 'BP/entities/cow.json'
    const renamed = 'BP/entities/renamed.json'
    const savedSource = '{"minecraft:entity":{}}'
    const sources = new Map([[original, savedSource]])
    const services = { readExternalText: async (path: string) => sources.get(path)! }
    const store = new EditorResourceRegistry(editorServices(services))
    store.bindServices(editorServices(services))
    const setup = createFlowSession({
      tab: createFlowTab({ path: original }),
      resources: store
    })
    const flow = setup.resources[0]!.resource as FlowResource
    try {
      await flow.flush()
      const source = flow.sourceDocuments.value.source!
      sources.set(renamed, savedSource)
      sources.delete(original)
      store.moveFiles(new WorkspaceMove(original, renamed))
      await source.commit('{"minecraft:entity":{"edited":true}}', { allowInvalid: true })

      expect(await source.revert()).toBe(true)
      expect(source.source.value).toBe(savedSource)
      expect(source.dirty.value).toBe(false)
    } finally {
      store.clear()
    }
  })

  it('opens a new file at the path of a renamed one as its own flow', async () => {
    const path = 'BP/entities/a.json'
    const renamed = 'BP/entities/b.json'
    const sources = new Map([[path, '{"from":"a"}']])
    const store = new EditorResourceRegistry(
      editorServices({
        readExternalText: async path => sources.get(path) ?? '{}'
      })
    )
    const open = (path: string) =>
      createFlowSession({ tab: createFlowTab({ path }), resources: store }).resources[0]!
        .resource as FlowResource
    try {
      const first = open(path)
      await first.flush()
      const document = first.sourceDocuments.value.source!
      store.moveFiles(new WorkspaceMove(path, renamed))
      expect(first.sourcePaths).toEqual([renamed, FLOW_LAYOUT_FILE])
      expect(store.forPath(path)).toEqual([])
      sources.set(path, '{"from":"new"}')

      const second = open(path)
      await second.flush()
      expect(second).not.toBe(first)
      expect(second.sourceDocuments.value.source!.snapshot().source).toBe('{"from":"new"}')
      const again = open(renamed)
      expect(again).toBe(first)
      expect(again.sourceDocuments.value.source).toBe(document)
    } finally {
      store.clear()
    }
  })

  it('returns resource counts to baseline after repeated open/close', async () => {
    const store = new EditorResourceRegistry()
    const acquireDocument = (path: string) =>
      store.acquire(`document:json:${normalizeDocumentPath(path)}`, () =>
        createProjectDocumentResource({
          identity: `document:json:${normalizeDocumentPath(path)}`,
          file: { path },
          initialSource: path === FLOW_LAYOUT_FILE ? '{"version":3,"layouts":{}}\n' : '{}',
          services: editorServices({})
        })
      )
    const baseline = store.list().length
    for (let index = 0; index < 3; index++) {
      const handle = acquireFlowResource(`BP/entities/e${index}.json`, store, acquireDocument)
      await handle.resource.flush()
      await handle.resource.close!()
      handle.release()
    }
    expect(store.list().length).toBe(baseline)
    store.clear()
  })
})
