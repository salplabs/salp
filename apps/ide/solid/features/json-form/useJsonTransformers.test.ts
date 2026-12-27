import { createRoot, createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { requestJsonTransformers } from '@salpland/ide-runtime/browser'
import type { JsonTransformers, LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import { useJsonTransformers } from './useJsonTransformers'

vi.mock('@salpland/ide-runtime/browser', () => ({ requestJsonTransformers: vi.fn() }))
const query = vi.mocked(requestJsonTransformers)
const state: JsonTransformers = {
  comment: {
    start: 0,
    end: 11,
    statements: [
      {
        name: 'omit',
        arguments: [],
        options: {},
        argumentLiterals: [],
        optionLiterals: {},
        start: 3,
        end: 8
      }
    ]
  },
  catalog: []
}
const cleanups: Array<() => void> = []
afterEach(() => {
  cleanups
    .splice(0)
    .reverse()
    .forEach(dispose => dispose())
  vi.useRealTimers()
  query.mockReset()
})
const tick = async () => {
  for (let index = 0; index < 8; index++) {
    flush()
    await Promise.resolve()
  }
  flush()
}
function fixture(sourceText = '/* @omit */\n{}') {
  return createRoot(dispose => {
    cleanups.push(dispose)
    const [source, setSource] = createSignal(sourceText)
    const [connection, setConnection] = createSignal<LanguageServerConnection | null>(
      {} as LanguageServerConnection
    )
    const api = useJsonTransformers(() => ({
      connection: connection(),
      uri: 'file:///native-transformer.json',
      source: source()
    }))
    return { api, source, setSource, setConnection, dispose }
  })
}

describe('native visual transformer synchronization', () => {
  it('rejects edits against a changed source even if offsets still look valid', async () => {
    query.mockResolvedValue(state)
    const test = fixture()
    await tick()
    expect(test.api.apply({ kind: 'remove', index: 0 })).toBe('{}')
    expect(test.api.apply({ kind: 'remove', index: 0 }, '/* @omit */\n{"changed":true}')).toBeNull()
  })

  it('applies successive edits with authoritative source metadata before the next publication', async () => {
    vi.useFakeTimers()
    query.mockResolvedValue(state)
    const test = fixture()
    await tick()
    const statement = { name: 'import', arguments: ['./base.json'], options: { array: 'replace' } }
    const first = test.api.apply({ kind: 'set', index: 0, statement })!
    const second = test.api.apply(
      { kind: 'set', index: 0, statement: { ...statement, options: { array: 'concat' } } },
      first
    )!
    test.setSource(second)
    await tick()
    await vi.runAllTimersAsync()
    expect(test.source()).toBe('/* @import<array=concat>(./base.json) */\n{}')
    expect(test.api.value()?.comment?.statements[0]?.options).toEqual({ array: 'concat' })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('ignores requests from a disconnected document and cancels delayed refresh on disposal', async () => {
    vi.useFakeTimers()
    let resolve!: (value: JsonTransformers) => void
    query.mockImplementation(
      () =>
        new Promise(done => {
          resolve = done
        })
    )
    const test = fixture('{}')
    await tick()
    const signal = query.mock.calls[0]![2]!
    test.setConnection(null)
    await tick()
    expect(signal.aborted).toBe(true)
    resolve(state)
    await tick()
    expect(test.api.value()).toBeNull()
    test.setSource('{"a":1}')
    await tick()
    test.dispose()
    await vi.runAllTimersAsync()
    expect(query).toHaveBeenCalledTimes(1)
  })
})
