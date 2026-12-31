import { FormDocument } from '@salplabs/editor-json-form'
import type { JsonEditorModel, LanguageServerConnection } from '@salplabs/ide-runtime/browser'
import { EditorDocument, Text } from '@salplabs/pegea/document'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IdeLanguageClient } from '~/workbench/lsp/ideLanguageClient'
import { FormSchemas } from './formSchemas'

const request = vi.hoisted(() => ({ models: vi.fn(), isBudget: vi.fn(() => false) }))
vi.mock('@salplabs/ide-runtime/browser/json-editor', async load => ({
  ...(await load<object>()),
  requestJsonEditorViews: async (
    connection: unknown,
    uri: string,
    pointers: string[],
    read: (model: JsonEditorModel) => unknown
  ) =>
    (await request.models(connection, uri, pointers)).map(
      (model: JsonEditorModel | null) =>
        model && { view: read(model), diagnostics: model.diagnostics }
    ),
  isJsonEditorBudgetError: request.isBudget
}))

const model = (pointer: string, names: string[] = []): JsonEditorModel =>
  ({
    pointer,
    types: ['object'],
    properties: names.map(name => ({
      name,
      required: false,
      types: ['string'],
      properties: [],
      values: [],
      value_options: [],
      value_descriptions: {}
    })),
    diagnostics: []
  }) as unknown as JsonEditorModel

function open(source: string, groups?: string[]) {
  const form = new FormDocument(new EditorDocument(Text.of(source)), { open: groups })
  const schemas = new FormSchemas(form, 'BP/entities/bee.json')
  let ready!: () => void
  const connection = {
    ready: new Promise<void>(resolve => (ready = resolve))
  } as unknown as LanguageServerConnection
  schemas.connect({ connection, uri: 'file:///bee.json' })
  schemas.show(0, 100)
  return { form, schemas, connection, ready }
}

const asked = () => request.models.mock.calls.map(call => call[2] as string[])

beforeEach(() => {
  vi.useFakeTimers()
  request.models.mockReset()
  request.models.mockImplementation(async (_, __, pointers: string[]) =>
    pointers.map(pointer => model(pointer))
  )
  request.isBudget.mockReturnValue(false)
})
afterEach(() => vi.useRealTimers())

describe('FormSchemas', () => {
  it('asks once for everything on the screen, and is quiet after that', async () => {
    const { schemas } = open('{"a":{"b":{}}}')
    expect(schemas.isWaiting).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(asked().flat()).toContain('')
    expect(schemas.isWaiting).toBe(false)
    const { length } = asked()
    schemas.show(0, 2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(asked()).toHaveLength(length)
  })

  it('only says that the answer is there once it can be used', async () => {
    request.models.mockImplementation(async (_, __, pointers: string[]) =>
      pointers.map(pointer => model(pointer, ['flying_speed']))
    )
    const { form, schemas } = open('{}')
    const names = () => form.candidates(form.root).map(({ name }) => name)
    const seen: string[][] = []
    schemas.onWaiting = () => seen.push(names())
    await vi.advanceTimersByTimeAsync(1000)
    expect(seen).toEqual([['flying_speed']])
  })

  it('asks again after a pause in the typing', async () => {
    const { form } = open('{"a":1}')
    await vi.advanceTimersByTimeAsync(1000)
    request.models.mockClear()
    for (let digit = 0; digit < 5; digit++) {
      form.document.edit({ changes: [{ from: 6, to: 6, insert: Text.of('1') }] })
      await vi.advanceTimersByTimeAsync(20)
    }
    expect(asked()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(200)
    expect(asked()).toEqual([['']])
  })

  it('asks one question at a time, even if one of an earlier server ends late', async () => {
    const ends: (() => void)[] = []
    request.models.mockImplementation(
      (_, __, pointers: string[]) =>
        new Promise(resolve => ends.push(() => resolve(pointers.map(pointer => model(pointer)))))
    )
    const { schemas, connection } = open('{"a":1}')
    await vi.advanceTimersByTimeAsync(100)
    schemas.connect({ connection, uri: 'file:///other.json' })
    await vi.advanceTimersByTimeAsync(100)
    expect(asked()).toHaveLength(2)
    ends[0]!()
    schemas.show(0, 5)
    await vi.advanceTimersByTimeAsync(1000)
    expect(asked()).toHaveLength(2)
  })

  it('asks for less at once when it was too much for the server', async () => {
    request.isBudget.mockReturnValue(true)
    request.models.mockImplementation(async (_, __, pointers: string[]) => {
      if (pointers.length > 1) throw new Error('too much')
      return pointers.map(pointer => model(pointer))
    })
    open('{"a":{"x":1},"b":{"x":1},"c":{"x":1}}', ['', '/a', '/b', '/c'])
    await vi.advanceTimersByTimeAsync(1000)
    const single = asked().filter(pointers => pointers.length === 1)
    expect(new Set(single.flat())).toEqual(new Set(['', '/a', '/b', '/c']))
  })

  it('keeps trying while the server starts, and gives up in the end', async () => {
    request.models.mockRejectedValue(new Error('not ready'))
    const { schemas } = open('{"a":1}')
    await vi.advanceTimersByTimeAsync(1000)
    expect(schemas.isWaiting).toBe(true)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(schemas.isWaiting).toBe(false)
    const { length } = asked()
    expect(length).toBeLessThan(12)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(asked()).toHaveLength(length)
  })

  it('keeps what it knows while the server does not answer', async () => {
    request.models.mockResolvedValue([model('', ['name'])])
    const { form } = open('{"a":1}')
    await vi.advanceTimersByTimeAsync(1000)
    const known = form.shapeAt(0)
    expect(known).not.toBeNull()
    request.models.mockRejectedValue(new Error('gone'))
    form.document.edit({ changes: [{ from: 6, to: 6, insert: Text.of('1') }] })
    await vi.advanceTimersByTimeAsync(5000)
    expect(form.shapeAt(0)).toBe(known)
    request.models.mockClear()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(asked()).toHaveLength(0)
    form.document.edit({ changes: [{ from: 6, to: 6, insert: Text.of('1') }] })
    await vi.advanceTimersByTimeAsync(5000)
    expect(asked().length).toBeGreaterThan(0)
  })

  it('asks again once the server knows the project', async () => {
    const { ready } = open('{"a":1}')
    await vi.advanceTimersByTimeAsync(1000)
    request.models.mockClear()
    ready()
    await vi.advanceTimersByTimeAsync(100)
    expect(asked()).toEqual([['']])
  })

  it('takes what the next item of a list can be for all of them', async () => {
    request.models.mockImplementation(async (_, __, pointers: string[]) =>
      pointers.map(pointer => model(pointer, pointer.startsWith('/list/') ? ['speed'] : []))
    )
    const { form } = open('{"list":[{"speed":"1"}]}', ['', '/list', '/list/0'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(asked().flat()).toContain('/list/1')
    expect(form.schemaAt(form.tape.find('/list/0'))?.properties[0]?.name).toBe('speed')
  })

  it('ignores answers that come after it was closed', async () => {
    let answer!: (models: unknown[]) => void
    request.models.mockImplementation(() => new Promise(resolve => (answer = resolve)))
    const { form, schemas } = open('{"a":1}')
    await vi.advanceTimersByTimeAsync(10)
    const set = vi.spyOn(form, 'setModels')
    schemas.dispose()
    answer([model('')])
    await vi.advanceTimersByTimeAsync(1000)
    expect(set).not.toHaveBeenCalled()
  })

  it('waits until rows stay where they are, but not for somebody who scrolls on and on', async () => {
    const groups = Array.from({ length: 200 }, (_, index) => `/g${index}`)
    const source = JSON.stringify(Object.fromEntries(groups.map(name => [name.slice(1), { a: 1 }])))
    const { schemas } = open(source, ['', ...groups])
    schemas.show(0, 10)
    await vi.advanceTimersByTimeAsync(1000)
    request.models.mockClear()
    const scroll = async (frames: number, from: number) => {
      for (let frame = 0; frame < frames; frame++) {
        schemas.show(from + frame * 4, from + 10 + frame * 4)
        await vi.advanceTimersByTimeAsync(16)
      }
    }
    await scroll(10, 20)
    expect(asked()).toHaveLength(0)
    await scroll(12, 60)
    expect(asked().length).toBeGreaterThan(0)
  })

  it('goes on where it was when its tab is visible again', async () => {
    const { schemas, connection, ready } = open('{"a":{"b":1}}')
    ready()
    await vi.advanceTimersByTimeAsync(1000)
    request.models.mockClear()
    schemas.disconnect()
    schemas.connect({ connection, uri: 'file:///bee.json' })
    schemas.show(0, 100)
    await vi.advanceTimersByTimeAsync(1000)
    expect(asked()).toHaveLength(0)
    expect(schemas.isWaiting).toBe(false)
  })

  it('finds the row of a problem that only has a place in the text', () => {
    const { form, schemas } = open('{\n  "a": 1,\n  "b": { "c": 2 }\n}')
    const problems = [
      {
        message: 'Odd',
        range: { start: { line: 2, character: 14 }, end: { line: 2, character: 15 } }
      }
    ]
    const client = {
      open: () => () => {},
      languageIdForPath: () => 'json',
      diagnostics: { subscribe: () => () => {} },
      problemsOf: () => problems
    } as unknown as IdeLanguageClient
    const connection = { ready: new Promise(() => {}) } as unknown as LanguageServerConnection
    schemas.connect({ connection, client, uri: 'file:///bee.json' })
    expect(form.tape.pointer(form.problemEntry(0))).toBe('/b/c')
  })

  it('moves no row when the answer of the server adds fixes to known problems', () => {
    const { form, schemas } = open('{\n  "a": 1,\n  "b": 2\n}')
    const range = { start: { line: 1, character: 7 }, end: { line: 1, character: 8 } }
    const fixes = [{ title: 'Remove', pointer: '/a' }]
    let problems: object[] = [{ message: 'Odd', range }]
    let publish!: (uri: string) => void
    const client = {
      open: () => () => {},
      languageIdForPath: () => 'json',
      diagnostics: { subscribe: (listener: typeof publish) => ((publish = listener), () => {}) },
      problemsOf: () => problems
    } as unknown as IdeLanguageClient
    const connection = { ready: new Promise(() => {}) } as unknown as LanguageServerConnection
    schemas.connect({ connection, client, uri: 'file:///known.json' })
    const rows = () => [...form.rows.kind.subarray(0, form.rows.count)]
    const before = rows()
    expect(form.tape.pointer(form.problemEntry(0))).toBe('/a')
    problems = [{ message: 'Odd', range, data: { pointer: '/a', fixes } }]
    publish('file:///known.json')
    expect(form.problems[0]!.fixes).toHaveLength(1)
    expect(rows()).toEqual(before)
  })

  it('keeps the problems while the next server has not looked at the file', () => {
    const { form, schemas } = open('{\n  "a": 1,\n  "b": 2\n}')
    const uri = 'file:///restart.json'
    const range = { start: { line: 1, character: 7 }, end: { line: 1, character: 8 } }
    const start = (all: object[] | null) => {
      let publish!: (uri: string) => void
      const file = { all }
      const client = {
        open: () => () => {},
        languageIdForPath: () => 'json',
        documents: { get: () => file },
        diagnostics: {
          of: () => file,
          subscribe: (listener: typeof publish) => ((publish = listener), () => {})
        },
        problemsOf: () => file.all ?? []
      } as unknown as IdeLanguageClient
      const connection = { ready: new Promise(() => {}) } as unknown as LanguageServerConnection
      schemas.connect({ connection, client, uri })
      return (problems: object[]) => {
        file.all = problems
        publish(uri)
      }
    }
    start([{ message: 'Odd', range }])
    expect(form.problems).toHaveLength(1)
    schemas.connect({ connection: null, client: null, uri: null })
    const answer = start(null)
    expect(form.problems).toHaveLength(1)
    answer([])
    expect(form.problems).toHaveLength(0)
    start([{ message: 'Odd', range }])
    // This one knows already that all is well.
    start([])
    expect(form.problems).toHaveLength(0)
  })

  it('shows an unknown member as a problem of its own row', () => {
    const { form, schemas } = open('{\n  "a": 1,\n  "wrong": 2\n}')
    const problems = [
      {
        message: 'Unknown property `wrong`.',
        data: { pointer: '' },
        range: { start: { line: 2, character: 2 }, end: { line: 2, character: 9 } }
      }
    ]
    const client = {
      open: () => () => {},
      languageIdForPath: () => 'json',
      diagnostics: { subscribe: () => () => {} },
      problemsOf: () => problems
    } as unknown as IdeLanguageClient
    const connection = { ready: new Promise(() => {}) } as unknown as LanguageServerConnection
    schemas.connect({ connection, client, uri: 'file:///other.json' })
    expect(form.pathOf(form.problemEntry(0))).toContain('Wrong')
  })
})
