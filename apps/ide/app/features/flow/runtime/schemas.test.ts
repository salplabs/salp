import { createSignal, flush } from '@solidjs/signals'
import { buildFlowGraph, type FlowNode } from '@salpland/editor-flow'
import {
  requestJsonEditorModel,
  type JsonEditorModel,
  type JsonEditorProperty,
  type LanguageServerConnection
} from '@salpland/ide-runtime/browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLifetime } from '~/runtime/owner'
import { buildFlowScratchDocument } from '../flowLspScratch'
import { createFlowSchemas } from './schemas'

vi.mock('@salpland/ide-runtime/browser', async original => ({
  ...(await original<typeof import('@salpland/ide-runtime/browser')>()),
  requestJsonEditorModel: vi.fn()
}))
const query = vi.mocked(requestJsonEditorModel)
const model: JsonEditorModel = {
  fileType: 'entity',
  pointer: '',
  properties: [],
  allowsDynamicProperties: false,
  dynamicProperties: null,
  valid: true,
  diagnostics: []
}
const cleanups: Array<() => void> = []
beforeEach(() => {
  query.mockReset()
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})
function fixture(options: { connected?: boolean; selected?: boolean; uri?: string | null } = {}) {
  const lifetime = createLifetime()
  cleanups.push(lifetime.dispose)
  return lifetime.run(() => {
    const document = {
      'minecraft:entity': {
        components: { 'minecraft:health': { value: 10 } },
        events: { start: {}, 'minecraft:entity_born': {} }
      }
    }
    const graph = buildFlowGraph(document)
    const component = graph.nodes.find(node => node.kind === 'component')!
    const event = graph.nodes.find(node => node.kind === 'event')!
    const [connection, setConnection] = createSignal<LanguageServerConnection | null>(
      options.connected === false ? null : ({} as LanguageServerConnection)
    )
    const [selected, setSelected] = createSignal<FlowNode | undefined>(
      options.selected === false ? undefined : component
    )
    const [uri, setUri] = createSignal(
      options.uri === undefined ? 'file:///entity.json' : options.uri
    )
    const calls: string[] = []
    const scratch = buildFlowScratchDocument(document, graph.rootPointer, [])
    const schemas = createFlowSchemas({
      props: {
        modelValue: JSON.stringify(document),
        get lspConnection() {
          return connection()
        },
        get lspUri() {
          return uri()
        }
      },
      graph: () => graph,
      parsedValue: () => document,
      selectedNode: selected,
      selectedNodeId: () => selected()?.id ?? null,
      componentEventPorts: () => new Map(),
      setComponentEventPorts() {},
      optimisticValues: () => new Map(),
      scratch: () => scratch,
      scratchUri: () => 'file:///scratch.json',
      syncScratch: () => void calls.push('sync')
    })
    return {
      schemas,
      setConnection,
      setSelected,
      setUri,
      component,
      event,
      scratch,
      calls,
      dispose: lifetime.dispose
    }
  })
}

describe('Flow schema loading provenance', () => {
  it('reports both cold reads as loading and settles their unavailable results', async () => {
    const read = Promise.withResolvers<JsonEditorModel>()
    query.mockReturnValue(read.promise)
    const { schemas } = fixture()
    flush()
    expect(query).toHaveBeenCalled()
    expect(schemas.catalogLoading()).toBe(true)
    expect(schemas.componentCatalogLoading()).toBe(true)
    expect(schemas.schemaLoading()).toBe(true)
    read.resolve(model)
    await vi.waitFor(() => {
      flush()
      expect(schemas.catalogLoading()).toBe(false)
      expect(schemas.schemaLoading()).toBe(false)
    })
  })

  it('does not show loading without a connection, document, or schema-bearing selection', async () => {
    query.mockReturnValue(new Promise(() => {}))
    const disconnected = fixture({ connected: false })
    const noDocument = fixture({ uri: null })
    const unselected = fixture({ selected: false })
    flush()
    expect(disconnected.schemas.catalogLoading()).toBe(false)
    expect(disconnected.schemas.schemaLoading()).toBe(false)
    expect(noDocument.schemas.catalogLoading()).toBe(false)
    expect(noDocument.schemas.schemaLoading()).toBe(false)
    expect(unselected.schemas.catalogLoading()).toBe(true)
    expect(unselected.schemas.schemaLoading()).toBe(false)
    unselected.setSelected(unselected.event)
    flush()
    expect(unselected.schemas.schemaLoading()).toBe(false)
  })

  it('ends a failed first load and reports a later connection refresh as pending', async () => {
    query.mockRejectedValue(new Error('Language server disconnected'))
    const { schemas, setConnection } = fixture()
    await vi.waitFor(() => {
      flush()
      expect(schemas.catalogLoading()).toBe(false)
      expect(schemas.schemaLoading()).toBe(false)
    })
    expect(schemas.componentModel()).toBeNull()
    const read = Promise.withResolvers<JsonEditorModel>()
    query.mockReturnValue(read.promise)
    setConnection({} as LanguageServerConnection)
    flush()
    expect(schemas.catalogLoading()).toBe(true)
    expect(schemas.schemaLoading()).toBe(true)
    read.resolve(model)
    await vi.waitFor(() => {
      flush()
      expect(schemas.catalogLoading()).toBe(false)
      expect(schemas.schemaLoading()).toBe(false)
      expect(schemas.componentModel()).toEqual(model)
    })
  })
})

const property = (name: string): JsonEditorProperty => ({
  name,
  title: name,
  properties: [],
  items: null,
  dynamic: null,
  types: ['object'],
  required: false,
  read_only: false,
  deprecated: false,
  do_not_suggest: false,
  default_snippets: [],
  values: [],
  value_descriptions: {},
  value_options: []
})
describe('independent Flow catalog reads', () => {
  it('starts every catalog before components answer and publishes each completed section', async () => {
    const reads = new Map<string, PromiseWithResolvers<JsonEditorModel>>()
    query.mockImplementation((_connection, _uri, pointer = '') => {
      const read = Promise.withResolvers<JsonEditorModel>()
      reads.set(pointer, read)
      return read.promise
    })
    const f = fixture({ selected: false })
    flush()
    const componentPointer = '/minecraft:entity/components'
    expect([...reads.keys()]).toEqual(
      expect.arrayContaining([
        componentPointer,
        f.scratch.eventPointer,
        f.scratch.filterProbePointer,
        f.scratch.eventsPointer
      ])
    )
    reads
      .get(f.scratch.eventsPointer)!
      .resolve({ ...model, properties: [property('minecraft:entity_spawned')] })
    await vi.waitFor(() => {
      flush()
      expect(f.schemas.builtInEvents()).toEqual(['minecraft:entity_spawned'])
      expect(f.schemas.builtInEventsLoading()).toBe(false)
    })
    expect(f.schemas.componentCatalogLoading()).toBe(true)
    expect(f.schemas.eventResponseCatalogLoading()).toBe(true)
    expect(f.schemas.filterCatalogLoading()).toBe(true)
    reads.get(f.scratch.filterProbePointer)!.resolve(model)
    await vi.waitFor(() => {
      flush()
      expect(f.schemas.filterCatalogLoading()).toBe(false)
    })
    expect(f.schemas.eventResponseCatalogLoading()).toBe(true)
    reads.get(componentPointer)!.resolve({ ...model, properties: [property('minecraft:health')] })
    await vi.waitFor(() => {
      flush()
      expect(f.schemas.componentSchemaNames()).toEqual(['minecraft:health'])
    })
    expect(f.schemas.componentCatalogLoading()).toBe(false)
    expect(f.schemas.eventResponseCatalogLoading()).toBe(true)
    reads.get(f.scratch.eventPointer)!.resolve(model)
    await vi.waitFor(() => {
      flush()
      expect(f.schemas.catalogLoading()).toBe(false)
    })
  })

  it('publishes the scratch document before asking about it', () => {
    const f = fixture({ selected: false, connected: false })
    query.mockImplementation((_connection, uri) => {
      if (uri === 'file:///scratch.json') f.calls.push('ask')
      return new Promise(() => {})
    })
    f.setConnection({} as LanguageServerConnection)
    flush()
    expect(f.calls).toEqual(['sync', 'ask', 'sync', 'ask', 'sync', 'ask'])
  })

  it('lists only the game events the entity does not define yet', async () => {
    query.mockResolvedValue({
      ...model,
      properties: [
        'demo:',
        'minecraft:',
        'start',
        'minecraft:entity_born',
        'minecraft:on_prime'
      ].map(property)
    })
    const f = fixture({ selected: false })
    await vi.waitFor(() => {
      flush()
      expect(f.schemas.builtInEvents()).toEqual(['minecraft:on_prime'])
    })
  })

  it('lets a failed scratch section settle while another request remains pending', async () => {
    const pending = Promise.withResolvers<JsonEditorModel>()
    query.mockImplementation(async (_connection, _uri, pointer = '') => {
      if (pointer.endsWith('/filters')) throw new Error('Filters unavailable')
      return pending.promise
    })
    const f = fixture({ selected: false })
    await vi.waitFor(() => {
      flush()
      expect(f.schemas.filterCatalogLoading()).toBe(false)
    })
    expect(f.schemas.filterCatalog()).toEqual([])
    expect(f.schemas.builtInEventsLoading()).toBe(true)
    expect(f.schemas.componentCatalogLoading()).toBe(true)
    pending.resolve(model)
    await vi.waitFor(() => {
      flush()
      expect(f.schemas.catalogLoading()).toBe(false)
    })
  })

  it('aborts every retired catalog and ignores uncancellable late answers', async () => {
    const obsolete = Promise.withResolvers<JsonEditorModel>()
    const signals: AbortSignal[] = []
    query.mockImplementation((_connection, _uri, _pointer, signal) => {
      if (signal) signals.push(signal)
      return obsolete.promise
    })
    const f = fixture({ selected: false })
    flush()
    const previousSignals = [...signals]
    query.mockResolvedValue({ ...model, properties: [property('minecraft:new')] })
    f.setConnection({} as LanguageServerConnection)
    await vi.waitFor(() => {
      flush()
      expect(f.schemas.builtInEvents()).toEqual(['minecraft:new'])
      expect(f.schemas.componentSchemaNames()).toEqual(['minecraft:new'])
    })
    expect(previousSignals.length).toBeGreaterThanOrEqual(4)
    expect(previousSignals.every(signal => signal.aborted)).toBe(true)
    obsolete.resolve({ ...model, properties: [property('old')] })
    await Promise.resolve()
    await Promise.resolve()
    flush()
    expect(f.schemas.builtInEvents()).toEqual(['minecraft:new'])
    expect(f.schemas.componentSchemaNames()).toEqual(['minecraft:new'])
    const activeSignals = query.mock.calls.flatMap(call => (call[3] ? [call[3]] : []))
    f.dispose()
    expect(activeSignals.every(signal => signal.aborted)).toBe(true)
  })
})
