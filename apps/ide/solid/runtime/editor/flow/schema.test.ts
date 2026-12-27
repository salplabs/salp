import { fireEvent, render, within } from '@solidjs/testing-library'
import { FlowEditor } from '../../../features/flow/FlowEditor'
import { describe, expect, it, vi } from 'vitest'
import {
  requestJsonEditorModel,
  type JsonEditorModel,
  type JsonEditorProperty,
  type LanguageServerConnection
} from '@salpland/ide-runtime/browser'
import { flowFixture } from './testFixture'
import { whenSettled } from '../../../../app/runtime/settled'
vi.mock('@salpland/ide-runtime/browser', async original => ({
  ...(await original<typeof import('@salpland/ide-runtime/browser')>()),
  requestJsonEditorModel: vi.fn()
}))
const query = vi.mocked(requestJsonEditorModel)
const property: JsonEditorProperty = {
  name: 'value',
  title: 'Value',
  properties: [],
  items: null,
  dynamic: null,
  types: ['number'],
  required: false,
  read_only: false,
  deprecated: false,
  do_not_suggest: false,
  default_snippets: [],
  values: [],
  value_descriptions: {},
  value_options: []
}
const model = (pointer: string): JsonEditorModel => ({
  fileType: 'entity',
  pointer,
  properties: [property],
  allowsDynamicProperties: false,
  dynamicProperties: null,
  valid: true,
  diagnostics: []
})

describe('Flow native selected-node schema graph', () => {
  it('loads the new component inspector without a second selection event', async () => {
    query.mockImplementation(async (_connection, _uri, pointer = '') => model(pointer))
    const f = await flowFixture({
      lspConnection: {} as LanguageServerConnection,
      lspUri: 'file:///BP/entities/demo.json'
    })
    await f.model.commands.call('addComponent', 'minecraft:movement', { value: 0.1 })
    const selected = f.controller.commandState.snapshot().selectedNodeId
    expect(selected).toBe('component:/minecraft:entity/components/minecraft:movement')
    await vi.waitFor(() =>
      expect(f.model.getSnapshot().componentForm?.pointer).toBe(
        '/minecraft:entity/components/minecraft:movement'
      )
    )
    expect(
      f.model.getSnapshot().componentForm?.schema.properties?.map(value => value.name)
    ).toContain('value')
    expect(f.controller.commandState.snapshot().selectedNodeId).toBe(selected)
    expect(
      query.mock.calls.some(
        ([, , pointer]) => pointer === '/minecraft:entity/components/minecraft:movement'
      )
    ).toBe(true)
  })

  it('ignores the retired selection request after a different node is selected', async () => {
    let complete: ((model: JsonEditorModel) => void) | undefined
    query.mockImplementation(async (_connection, _uri, pointer = '') =>
      pointer.endsWith('/minecraft:health')
        ? new Promise<JsonEditorModel>(resolve => {
            complete = resolve
          })
        : model(pointer)
    )
    const f = await flowFixture({
      lspConnection: {} as LanguageServerConnection,
      lspUri: 'file:///BP/entities/demo.json'
    })
    f.model.commands.call(
      'selectNodeById',
      'component:/minecraft:entity/components/minecraft:health'
    )
    await vi.waitFor(() => expect(complete).toBeDefined())
    f.model.commands.call('selectNodeById', 'event:/minecraft:entity/events/demo:start')
    await whenSettled()
    complete!(model('/minecraft:entity/components/minecraft:health'))
    await whenSettled()
    expect(f.model.getSnapshot().selectedNode?.kind).toBe('event')
    expect(f.model.getSnapshot().componentForm).toBeNull()
    expect(f.model.getSnapshot().componentModel).toBeNull()
  })
})

it('edits a just-added component through the visible native inspector and undoes that property edit', async () => {
  query.mockImplementation(async (_connection, _uri, pointer = '') => model(pointer))
  const f = await flowFixture({
    lspConnection: {} as LanguageServerConnection,
    lspUri: 'file:///BP/entities/demo.json'
  })
  const view = render(() => FlowEditor({ model: f.model }))
  try {
    await f.model.commands.call('addComponent', 'minecraft:movement', { value: 0.1 })
    const field = await view.findByRole('textbox', { name: 'Value' })
    fireEvent.input(field, { target: { value: '0.25' } })
    fireEvent.blur(field)
    await vi.waitFor(() =>
      expect(
        JSON.parse(f.source.snapshot().source)['minecraft:entity'].components['minecraft:movement']
          .value
      ).toBe(0.25)
    )
    await f.handle.undo?.()
    expect(
      JSON.parse(f.source.snapshot().source)['minecraft:entity'].components['minecraft:movement']
        .value
    ).toBe(0.1)
  } finally {
    view.unmount()
  }
})

it('admits one component placement for a native tree double click and keeps one undo step', async () => {
  query.mockImplementation(async (_connection, _uri, pointer = '') =>
    pointer.endsWith('/components')
      ? {
          ...model(pointer),
          properties: [
            {
              ...property,
              name: 'minecraft:movement',
              title: 'Movement',
              types: ['object'],
              properties: [property]
            }
          ]
        }
      : model(pointer)
  )
  const f = await flowFixture({
    lspConnection: {} as LanguageServerConnection,
    lspUri: 'file:///BP/entities/demo.json'
  })
  const view = render(() => FlowEditor({ model: f.model }))
  try {
    f.model.commands.set('query', 'minecraft:movement')
    await whenSettled()
    const library = await view.findByRole('tree', { name: 'Components' })
    const row = await within(library).findByText('minecraft:movement')
    const before = f.source.snapshot().revision
    fireEvent.click(row, { detail: 1 })
    fireEvent.click(row, { detail: 2 })
    fireEvent.dblClick(row, { detail: 2 })
    await vi.waitFor(() =>
      expect(f.model.getSnapshot().componentForm?.pointer).toBe(
        '/minecraft:entity/components/minecraft:movement'
      )
    )
    expect(f.source.snapshot().revision).toBe(before + 1)
    expect(f.model.getSnapshot().connectionError).toBeFalsy()
    expect(
      f.model
        .getSnapshot()
        .graph.nodes.filter(
          node => node.id === 'component:/minecraft:entity/components/minecraft:movement'
        )
    ).toHaveLength(1)
    await f.handle.undo?.()
    expect(
      JSON.parse(f.source.snapshot().source)['minecraft:entity'].components
    ).not.toHaveProperty('minecraft:movement')
    expect(f.handle.canUndo?.()).toBe(false)
  } finally {
    view.unmount()
  }
})

it('shows initial catalog loading in the actual library until its schema RPCs settle', async () => {
  let complete!: () => void
  const pending = new Promise<void>(resolve => {
    complete = resolve
  })
  query.mockImplementation(async (_connection, _uri, pointer = '') => {
    await pending
    return model(pointer)
  })
  const f = await flowFixture({
    lspConnection: {} as LanguageServerConnection,
    lspUri: 'file:///BP/entities/demo.json'
  })
  const view = render(() => FlowEditor({ model: f.model }))
  try {
    f.model.commands.set('query', 'missing-schema-name')
    f.model.commands.call('toggleLibrarySection', 'components')
    await view.findByText('Loading components…')
    expect(view.queryByText('No matching components')).toBeNull()
    complete()
    await view.findByText('No matching components')
    expect(view.queryByText('Loading components…')).toBeNull()
  } finally {
    complete()
    view.unmount()
  }
})

it('shows built-in events while the independent component catalog is still loading', async () => {
  let complete!: () => void
  const components = new Promise<void>(resolve => {
    complete = resolve
  })
  query.mockImplementation(async (_connection, _uri, pointer = '') => {
    if (pointer.endsWith('/components')) await components
    return pointer.endsWith('/events')
      ? {
          ...model(pointer),
          properties: [{ ...property, name: 'minecraft:entity_spawned', title: 'Spawned' }]
        }
      : model(pointer)
  })
  const f = await flowFixture({
    lspConnection: {} as LanguageServerConnection,
    lspUri: 'file:///BP/entities/demo.json'
  })
  const view = render(() => FlowEditor({ model: f.model }))
  try {
    f.model.commands.set('query', 'minecraft:entity_spawned')
    const events = await view.findByRole('tree', { name: 'Built-in events' })
    expect(within(events).getByText('minecraft:entity_spawned')).toBeTruthy()
    expect(view.getByText('Loading components…')).toBeTruthy()
    expect(f.model.getSnapshot().builtInEventsLoading).toBe(false)
    expect(f.model.getSnapshot().componentCatalogLoading).toBe(true)
    complete()
    await view.findByText('No matching components')
  } finally {
    complete()
    view.unmount()
  }
})
