import { flush, OBSERVE } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JsonEditorModel } from '@salpland/ide-runtime/protocol'
import type { JsonDocumentSnapshot, JsonModelPorts } from './jsonModelPorts'
import { createJsonVisualModel } from './createJsonVisualModel'

const requests = vi.hoisted(() => ({ models: vi.fn(), transformers: vi.fn() }))
vi.mock('@salpland/ide-runtime/browser', async original => ({
  ...(await original<typeof import('@salpland/ide-runtime/browser')>()),
  requestJsonEditorModels: requests.models,
  requestJsonTransformers: requests.transformers
}))
const close: Array<() => void> = []
afterEach(() => {
  close
    .splice(0)
    .reverse()
    .forEach(dispose => dispose())
  vi.clearAllMocks()
})
const tick = async () => {
  for (let index = 0; index < 8; index++) {
    await Promise.resolve()
    flush()
  }
}
function model(title: string): JsonEditorModel {
  return {
    fileType: title,
    pointer: '',
    properties: [
      {
        name: title,
        values: [],
        value_descriptions: {},
        value_options: [],
        types: ['string'],
        default_snippets: [],
        deprecated: false,
        do_not_suggest: false,
        read_only: false,
        required: false,
        properties: [],
        items: null
      }
    ],
    allowsDynamicProperties: false,
    dynamicProperties: null,
    valid: true,
    diagnostics: []
  }
}
function fixture(initial: Partial<JsonDocumentSnapshot> = {}) {
  const data: JsonDocumentSnapshot = {
    source: '{"name":"Bee"}',
    value: { name: 'Bee' },
    syntaxError: null,
    readOnly: false,
    ...initial
  }
  const ports: JsonModelPorts = {
    documentKey: crypto.randomUUID(),
    filePath: 'BP/entity.json',
    initial: data,
    current: () => true,
    transform: vi.fn(async () => true),
    persist: vi.fn(),
    openSource: vi.fn(),
    codeOptions: language => ({ modelValue: '', language })
  }
  const native = createJsonVisualModel(ports)
  close.push(native.dispose)
  return { native, ports, data }
}
describe('Solid visual JSON async graph', () => {
  it('aborts replaced schema and transformer questions and never publishes their late results', async () => {
    const oldSchema = Promise.withResolvers<Array<JsonEditorModel | null>>(),
      newSchema = Promise.withResolvers<Array<JsonEditorModel | null>>()
    const oldTransformers = Promise.withResolvers<{
      comment: null
      catalog: []
    }>()
    requests.models.mockReturnValueOnce(oldSchema.promise).mockReturnValue(newSchema.promise)
    requests.transformers
      .mockReturnValueOnce(oldTransformers.promise)
      .mockResolvedValue({ comment: null, catalog: [] })
    const capture = OBSERVE!.diagnostics.capture()
    const f = fixture({
      connection: { ready: Promise.resolve() } as never,
      uri: `file://${crypto.randomUUID()}.json`
    })
    await tick()
    expect(requests.models).toHaveBeenCalledOnce()
    const firstSignal = requests.models.mock.calls[0]![3] as AbortSignal
    const firstTransformerSignal = requests.transformers.mock.calls[0]![2] as AbortSignal
    f.native.update({
      ...f.data,
      connection: { ready: Promise.resolve() } as never,
      uri: `file://${crypto.randomUUID()}.json`,
      source: '{"name":"Fox"}',
      value: { name: 'Fox' }
    })
    await tick()
    // Schema requests nobody waits for any more are aborted after a short grace period.
    await vi.waitFor(() => expect(firstSignal.aborted).toBe(true))
    expect(firstTransformerSignal.aborted).toBe(true)
    await vi.waitFor(() => expect(requests.models.mock.calls.length).toBeGreaterThan(1))
    newSchema.resolve([model('new')])
    await tick()
    oldSchema.resolve([model('obsolete')])
    oldTransformers.resolve({ comment: null, catalog: [] })
    await tick()
    expect(f.native.model.getSnapshot().value).toEqual({ name: 'Fox' })
    expect(f.native.model.getSnapshot().loading).toBe(false)
    expect(
      f.native.model.getSnapshot().form.schema.properties.map(property => property.name)
    ).toEqual(['new'])
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|NO_OWNER|PRIMITIVE_IN_EFFECT_CALLBACK/.test(event.code)
      )
    ).toEqual([])
    capture.stop()
  })
  it('releases pending requests and diagnostics subscriptions with the native owner', async () => {
    const pending = Promise.withResolvers<Array<JsonEditorModel | null>>()
    requests.models.mockReturnValue(pending.promise)
    requests.transformers.mockReturnValue(new Promise(() => {}))
    const release = vi.fn(),
      callbacks: Array<(uri: string) => void> = []
    const client = {
      problemsOf: () => [],
      diagnostics: {
        subscribe: (callback: (uri: string) => void) => {
          callbacks.push(callback)
          return release
        }
      }
    }
    const f = fixture({
      connection: { ready: Promise.resolve() } as never,
      client: client as never,
      uri: `file://${crypto.randomUUID()}.json`
    })
    const changed = vi.fn()
    f.native.model.subscribe(changed)
    await tick()
    const signal = requests.models.mock.calls[0]![3] as AbortSignal
    f.native.dispose()
    await vi.waitFor(() => expect(signal.aborted).toBe(true))
    expect(release).toHaveBeenCalledOnce()
    const count = changed.mock.calls.length
    pending.resolve([model('obsolete')])
    callbacks[0]!(f.data.uri!)
    await tick()
    expect(changed).toHaveBeenCalledTimes(count)
    expect(f.ports.persist).toHaveBeenCalled()
  })
  it('does not echo semantically identical canonical snapshots back to its command owner', () => {
    const f = fixture()
    flush()
    const changed = vi.fn()
    f.native.model.subscribe(changed)
    for (let index = 0; index < 20; index++) f.native.update({ ...f.data })
    flush()
    expect(changed).not.toHaveBeenCalled()
    f.native.update({ ...f.data, readOnly: true })
    flush()
    expect(changed).toHaveBeenCalledOnce()
    expect(f.native.model.getSnapshot().readOnly).toBe(true)
  })
  it('keeps the native filter asynchronous and cancels superseded search text', async () => {
    requests.models.mockResolvedValue([])
    requests.transformers.mockResolvedValue({ comment: null, catalog: [] })
    const f = fixture()
    const capability = f.native.handle.capabilities!.jsonForm!
    capability.setQuery!('first')
    flush()
    capability.setQuery!('name')
    flush()
    expect(f.native.model.getSnapshot().form.filter).toBe('')
    await vi.waitFor(() => expect(f.native.model.getSnapshot().form.filter).toBe('name'))
    expect(f.native.model.getSnapshot().searching).toBe(true)
  })
})

it('retains immutable content projections across selection while advancing changed canonical epochs', async () => {
  const value = { settings: { health: 20 }, other: { kept: true } }
  const f = fixture({
    source: JSON.stringify(value),
    value
  })
  await tick()
  const first = f.native.model.getSnapshot()
  expect(first.value).not.toBe(value)
  expect(Object.isFrozen((first.value as typeof value).settings)).toBe(true)
  expect(Object.isFrozen(value.settings)).toBe(false)
  f.native.model.commands.select('/settings/health')
  await tick()
  const selected = f.native.model.getSnapshot()
  expect(selected.form.selectedPointer).toBe('/settings/health')
  expect(selected.value).toBe(first.value)
  expect(selected.form.value).toBe(first.form.value)
  expect(selected.form.schema).toBe(first.form.schema)
  expect(selected.form.version).toBe(first.form.version)
  expect(() => {
    ;(selected.value as typeof value).settings.health = 99
  }).toThrow(TypeError)
  expect(value.settings.health).toBe(20)
  // A host can reuse its parsed identity when it publishes a new source epoch.
  value.settings.health = 30
  f.native.update({
    ...f.data,
    source: JSON.stringify(value),
    value
  })
  await tick()
  const changed = f.native.model.getSnapshot()
  expect(changed.value).not.toBe(first.value)
  expect((changed.value as typeof value).settings.health).toBe(30)
  expect((first.value as typeof value).settings.health).toBe(20)
})
