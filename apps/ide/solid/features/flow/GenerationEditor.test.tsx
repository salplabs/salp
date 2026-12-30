import { fireEvent, render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { it, expect, vi, afterEach } from 'vitest'
import { EditorResourceRegistry } from '../../../app/workbench/resources/editorResourceStore'
import { createFlowSession } from '../../../app/features/flow/flowEditorDefinition'
import { createFlowTab } from '../../../app/features/flow/flowContracts'
import type { FlowResource } from '../../../app/features/flow/flowEditorResource'
import { flowFileOpeners } from '../../../app/features/flow/flowFileOpeners'
import { GenerationPane } from '../../../app/features/flow/generationPane'
import { FlowEditor } from './FlowEditor'

const rule = 'BP/feature_rules/forest.json'
const sequence = 'BP/features/trees/oak.json'
const leaf = 'BP/features/apple.json'
const files = new Map([
  [
    rule,
    '{"minecraft:feature_rules":{"description":{"identifier":"demo:forest","places_feature":"demo:oak"},"conditions":{"placement_pass":"surface_pass","minecraft:biome_filter":[{"test":"has_biome_tag","value":"forest"}]}}}'
  ],
  [
    sequence,
    '{"minecraft:sequence_feature":{"description":{"identifier":"demo:oak"},"features":["demo:apple","demo:apple"],"extension":42}}'
  ],
  [
    leaf,
    '{"minecraft:single_block_feature":{"description":{"identifier":"demo:apple"},"places_block":"demo:apple_block"}}'
  ]
])
afterEach(() => vi.restoreAllMocks())
it('offers one Flow opener for both kinds and still supports entities', () => {
  const opener = flowFileOpeners[0]!
  for (const fileType of ['entity', 'feature', 'featureRule'])
    expect(opener.supports({ fileType, path: rule })).toBe(true)
  expect(opener.supports({ fileType: 'biome', path: rule })).toBe(false)
  const overview = flowFileOpeners.find(item => item.id === 'world-generation')!
  expect(overview.supports({ fileType: 'manifest', path: 'BP/manifest.json' })).toBe(true)
  expect(overview.supports({ fileType: 'manifest', path: 'RP/manifest.json' })).toBe(false)
  expect(
    overview.supports({
      fileType: 'manifest',
      path: 'custom/manifest.json',
      behaviorPackRoot: 'custom'
    })
  ).toBe(true)
})
it('switches owners on the same canvas and saves only the edited file', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const store = new EditorResourceRegistry()
  const saveText = vi.fn(async (_path: string) => true)
  const services = {
    listFiles: () => [...files.keys(), 'RP/features/ignored.json'],
    readText: async (path: string) => files.get(path)!,
    saveText
  }
  const session = createFlowSession({
    resources: store,
    tab: createFlowTab({ path: rule, documentId: 'r' }),
    services
  })
  const resource = session.resources[0]!.resource as FlowResource
  await resource.flush()
  const { source, layout } = resource.sourceDocuments.value
  const pane = new GenerationPane({
    filePath: rule,
    source: source!,
    layout: layout!,
    resource,
    services,
    openRelated: vi.fn()
  })
  const view = render(() => (
    <FlowEditor
      model={{
        getSnapshot: () => pane,
        subscribe: () => () => {},
        commands: { identity: 'generation', filePath: rule }
      }}
    />
  ))
  try {
    await pane.refresh()
    flush()
    expect(pane.network.graph.nodeCount).toBe(3)
    expect(pane.network.graph.wireCount).toBe(3)
    fireEvent.click(view.getByText('World generation'))
    flush()
    expect(
      view.getByText('surface_pass', { selector: '[data-slot=command-group-label]' })
    ).toBeTruthy()
    fireEvent.click(view.getByRole('option', { name: /demo:oak/ }))
    await vi.waitFor(() => expect(pane.focus.now.path).toBe(sequence))
    flush()
    expect(pane.view.element.isConnected).toBe(true)
    const model = pane.focus.now.model
    const row = model.card!.rows[1]!
    pane.setReadonly(true)
    pane.change(row, 'demo:new')
    expect(model.document.text.toString()).toBe(files.get(sequence))
    pane.setReadonly(false)
    pane.change(row, 'demo:new')
    await resource.flush()
    flush()
    expect(model.document.text.toString()).toBe(files.get(sequence)!.replace('apple"]', 'new"]'))
    expect(resource.dirty.value).toBe(true)
    expect(source!.document.text.toString()).toBe(files.get(rule))
    await pane.select(rule)
    pane.handle.undo!()
    await vi.waitFor(() => expect(model.document.text.toString()).toBe(files.get(sequence)))
    pane.handle.redo!()
    await vi.waitFor(() => expect(model.document.text.toString()).toContain('demo:new'))
    await resource.save()
    expect(saveText.mock.calls.map(call => call[0])).toEqual([sequence])

    const from = [...pane.network.links].find(([, link]) => link.target === 'demo:oak')![0]
    const to = [...pane.network.choices].find(([, id]) => id === 'demo:apple')![0]
    expect(pane.canConnect(from, to)).toBe(true)
    pane.connect(from, to)
    await resource.flush()
    expect(source!.document.text.toString()).toBe(
      files.get(rule)!.replace('demo:oak', 'demo:apple')
    )
    const node = pane.network.nodes.get(rule)!
    pane.network.graph.moveNode(node, 120, 240)
    pane.moved(Int32Array.of(node), 1)
    await resource.flush()
    expect(pane.layout.read(rule.toLowerCase())?.places.get(rule)).toEqual([120, 240])
    pane.handle.undo!()
    await vi.waitFor(() => expect(layout!.document.text.length).toBe(0))
    expect(source!.document.text.toString()).toContain('demo:apple')
    pane.handle.undo!()
    await vi.waitFor(() => expect(source!.document.text.toString()).toBe(files.get(rule)))
  } finally {
    view.unmount()
    pane.dispose()
    store.clear()
  }
})
