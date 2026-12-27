import { createRoot, createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { requestJsonEditorModels } from '@salpland/ide-runtime/browser'
import type { JsonEditorModel, LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import { jsonVisualSchemaSource } from '../../../app/features/json-form/jsonSchemaModel'
import { useJsonSchemas } from './useJsonSchemas'

vi.mock('@salpland/ide-runtime/browser', () => ({
  requestJsonEditorModels: vi.fn(),
  requestJsonEditorCompletionPage: vi.fn(),
  isJsonEditorBudgetError: (error: unknown) =>
    error instanceof Error && error.message.includes('exceeds its projection budget')
}))
const query = vi.mocked(requestJsonEditorModels)
const cleanups: Array<() => void> = []
afterEach(() => {
  cleanups
    .splice(0)
    .reverse()
    .forEach(dispose => dispose())
  vi.useRealTimers()
  query.mockReset()
})
const model = (pointer: string): JsonEditorModel => ({
  fileType: 'entity',
  pointer,
  properties: [],
  allowsDynamicProperties: false,
  dynamicProperties: null,
  valid: true,
  diagnostics: []
})
// The index check waits one task; fake-timer tests advance it themselves.
const tick = async () => {
  for (let index = 0; index < 8; index++) {
    flush()
    await Promise.resolve()
  }
  if (!vi.isFakeTimers()) {
    await new Promise(resolve => setTimeout(resolve, 0))
    for (let index = 0; index < 8; index++) {
      flush()
      await Promise.resolve()
    }
  }
  flush()
}
function harness(
  uri: string,
  pointers: string[],
  publishedDiagnostics = true,
  ready: Promise<void> = Promise.resolve()
) {
  return createRoot(dispose => {
    cleanups.push(dispose)
    const [source, setSource] = createSignal('{"a":1}')
    const connection = { ready } as LanguageServerConnection
    const api = useJsonSchemas(() => ({
      connection,
      uri,
      source: source(),
      value: { a: 1 },
      pointers,
      priority: [''],
      publishedDiagnostics
    }))
    return { api, setSource }
  })
}

describe('native Visual Editor schema loading', () => {
  it('publishes the root before a slow child catalog returns', async () => {
    let resolveChild!: (models: JsonEditorModel[]) => void
    query.mockImplementation(async (_connection, _uri, pointers) =>
      pointers.includes('/slow-child')
        ? new Promise(resolve => {
            resolveChild = resolve
          })
        : pointers.map(model)
    )
    const { api } = harness('file:///native-priority.json', ['/slow-child'])
    await tick()
    expect(query.mock.calls[0]?.[2]).toEqual([''])
    expect(query.mock.calls[0]?.[4]).toEqual({
      recursive: false,
      skipValidation: true,
      beforeIndexed: true
    })
    expect(api.initializing()).toBe(false)
    expect(query.mock.calls[1]?.[2]).toEqual(['/slow-child'])
    resolveChild([model('/slow-child')])
    await tick()
    expect(api.entries().get('/slow-child')?.model?.fileType).toBe('entity')
  })

  it('does not reload schemas after transformer edits, but refreshes changed JSON', async () => {
    vi.useFakeTimers()
    query.mockImplementation(async (_connection, _uri, pointers) => pointers.map(model))
    const { setSource } = harness('file:///native-comment-only.json', [])
    await tick()
    const before = query.mock.calls.length
    setSource('/* @import(./base.json) */\n{"a":1}')
    await tick()
    await vi.advanceTimersByTimeAsync(500)
    expect(query).toHaveBeenCalledTimes(before)
    setSource('/* @import(./base.json) */\n{"a":2}')
    await tick()
    await vi.advanceTimersByTimeAsync(200)
    await tick()
    expect(query).toHaveBeenCalledTimes(before + 1)
  })

  it('retains a model without spinning when a refresh returns empty', async () => {
    vi.useFakeTimers()
    query.mockImplementation(async (_connection, _uri, pointers) => pointers.map(model))
    const { api, setSource } = harness('file:///native-empty-refresh.json', [])
    await tick()
    query.mockResolvedValue([null])
    setSource('{"a":2}')
    await tick()
    await vi.advanceTimersByTimeAsync(1500)
    await tick()
    const attempts = query.mock.calls.length
    expect(attempts).toBeLessThanOrEqual(5)
    expect(api.entries().get('')?.model?.fileType).toBe('entity')
    await vi.advanceTimersByTimeAsync(1500)
    expect(query).toHaveBeenCalledTimes(attempts)
  })

  it('keeps waiting for a server that is still indexing on first load, then shows titles', async () => {
    vi.useFakeTimers()
    let ready = false
    query.mockImplementation(async (_connection, _uri, pointers) =>
      pointers.map(pointer => (ready ? model(pointer) : null))
    )
    const { api } = harness('file:///native-indexing.json', [])
    await tick()
    await vi.advanceTimersByTimeAsync(1500)
    await tick()
    expect(api.entries().get('')?.model).toBeFalsy()
    ready = true
    await vi.advanceTimersByTimeAsync(4000)
    await tick()
    expect(api.entries().get('')?.model?.fileType).toBe('entity')
  })

  it('does not cache an unanswered first load as validated for the same source', async () => {
    vi.useFakeTimers()
    query.mockResolvedValue([null])
    const first = harness('file:///native-never-ready.json', [])
    await tick()
    await vi.advanceTimersByTimeAsync(20000)
    await tick()
    expect(first.api.entries().get('')?.model).toBeFalsy()
    query.mockImplementation(async (_connection, _uri, pointers) => pointers.map(model))
    const reopened = harness('file:///native-never-ready.json', [])
    await tick()
    expect(reopened.api.entries().get('')?.model?.fileType).toBe('entity')
  })

  it('keeps schema validation as a fallback without published diagnostics', async () => {
    query.mockImplementation(async (_connection, _uri, pointers) => pointers.map(model))
    harness('file:///native-fallback-validation.json', [], false)
    await tick()
    expect(query.mock.calls[0]?.[4]).toEqual({
      recursive: false,
      skipValidation: false,
      beforeIndexed: true
    })
  })

  it('retries failed lookups when reopening the same unchanged document', async () => {
    query.mockRejectedValueOnce(new Error('Language server is restarting'))
    const first = harness('file:///native-failed-lookup.json', [])
    await tick()
    expect(first.api.entries().get('')?.model).toBeFalsy()
    expect(first.api.initializing()).toBe(false)
    expect(query).toHaveBeenCalledTimes(1)
    query.mockImplementation(async (_connection, _uri, pointers) => pointers.map(model))
    const reopened = harness('file:///native-failed-lookup.json', [])
    await tick()
    expect(query).toHaveBeenCalledTimes(2)
    expect(reopened.api.entries().get('')?.model?.fileType).toBe('entity')
  })

  it('splits a batch that exceeds the shared projection budget', async () => {
    query.mockImplementation(async (_connection, _uri, pointers) => {
      if (pointers.length > 1)
        throw new Error(
          'language/query: editor model exceeds its projection budget; request fewer or narrower pointers'
        )
      return pointers.map(model)
    })
    const { api } = harness('file:///native-budget-split.json', ['/a', '/b', '/c'], true)
    await tick()
    await tick()
    for (const pointer of ['', '/a', '/b', '/c'])
      expect(api.entries().get(pointer)?.model?.pointer).toBe(pointer)
  })

  it('settles an oversized pointer without asking again for the same source', async () => {
    vi.useFakeTimers()
    query.mockImplementation(async (_connection, _uri, pointers) => {
      if (pointers.includes('/big'))
        throw new Error(
          'language/query: editor model exceeds its projection budget; request fewer or narrower pointers'
        )
      return pointers.map(model)
    })
    const { api } = harness('file:///native-budget-oversized.json', ['/big', '/small'])
    await tick()
    await vi.advanceTimersByTimeAsync(20000)
    await tick()
    const calls = query.mock.calls.length
    expect(api.entries().get('/big')).toEqual({ source: '{"a":1}', model: null })
    expect(api.entries().get('/small')?.model?.pointer).toBe('/small')
    expect(api.isLoading('/big')).toBe(false)
    api.observeRows([])
    await vi.advanceTimersByTimeAsync(5000)
    await tick()
    expect(query).toHaveBeenCalledTimes(calls)
  })

  it('keeps each request under the server pointer limit', async () => {
    query.mockImplementation(async (_connection, _uri, pointers) => pointers.map(model))
    const pointers = Array.from({ length: 80 }, (_, index) => `/p${index}`)
    const { api } = harness('file:///native-pointer-limit.json', pointers)
    await tick()
    await tick()
    expect(Math.max(...query.mock.calls.map(call => call[2].length))).toBeLessThanOrEqual(32)
    expect(api.entries().get('/p79')?.model?.pointer).toBe('/p79')
  })

  it('answers before project indexing finishes and asks once more when it does', async () => {
    let finishIndexing!: () => void
    const ready = new Promise<void>(resolve => {
      finishIndexing = resolve
    })
    query.mockImplementation(async (_connection, _uri, pointers) => pointers.map(model))
    const { api } = harness('file:///native-before-index.json', [], true, ready)
    await tick()
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0]?.[4]).toMatchObject({ beforeIndexed: true })
    expect(api.entries().get('')?.model?.fileType).toBe('entity')
    finishIndexing()
    await tick()
    expect(query).toHaveBeenCalledTimes(2)
    await new Promise(resolve => setTimeout(resolve, 20))
    await tick()
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('asks once for a session whose index finished before the view opened', async () => {
    query.mockImplementation(async (_connection, _uri, pointers) => pointers.map(model))
    harness('file:///native-already-indexed.json', [])
    await tick()
    await new Promise(resolve => setTimeout(resolve, 20))
    await tick()
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('waits for an answer already on its way instead of asking again when the view re-runs', async () => {
    const answers: Array<() => void> = []
    const answer = () => answers.splice(0).forEach(resolve => resolve())
    query.mockImplementation(
      async (_connection, _uri, pointers) =>
        new Promise(resolve => {
          answers.push(() => resolve(pointers.map(model)))
        })
    )
    const { api } = harness('file:///native-shared-inflight.json', [])
    await tick()
    expect(query).toHaveBeenCalledTimes(1)
    // Rows becoming visible re-run the question while the root is still on its way.
    api.observeRows([
      {
        kind: 'field',
        expanded: true,
        widget: 'object',
        pointer: '/a',
        schema: { types: ['object'], properties: [], partial: true }
      } as never
    ])
    await tick()
    expect(
      query.mock.calls.flatMap(call => call[2]).filter(pointer => pointer === '')
    ).toHaveLength(1)
    answer()
    await tick()
    expect(api.entries().get('')?.model?.fileType).toBe('entity')
  })

  it('only removes a complete leading block comment from schema cache keys', () => {
    expect(jsonVisualSchemaSource(' \n/** @omit */\n {"a":1}')).toBe('{"a":1}')
    expect(jsonVisualSchemaSource('/* not closed {"a":1}')).toBe('/* not closed {"a":1}')
    expect(jsonVisualSchemaSource('"/* a string */"')).toBe('"/* a string */"')
  })
})
