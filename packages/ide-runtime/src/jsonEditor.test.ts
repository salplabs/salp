import { describe, expect, it, vi } from 'vite-plus/test'
import type { JsonEditorModel } from '@salplabs/protocol'
import type { LanguageQueryConnection } from './languageQueries'
import {
  requestJsonEditorCompletionPage,
  requestJsonEditorModel,
  requestJsonEditorModels,
  requestJsonEditorViews
} from './jsonEditor'
import { answeringConnection } from './lspRequestsTesting'
import { dynamicEntryStarter } from './jsonDynamicProperties'

function modelQuery(model: unknown): LanguageQueryConnection {
  return {
    ready: Promise.resolve(),
    query: async () => ({ type: 'jsonEditorModels', models: [model as JsonEditorModel] })
  }
}

describe('requestJsonEditorModel', () => {
  it('returns the typed model from a batched language query', async () => {
    const connection = modelQuery({
      fileType: 'block',
      pointer: '',
      allowsDynamicProperties: false,
      valid: true,
      properties: [
        { name: 'format_version', value_options: [] },
        {
          name: 'event',
          reference: { kind: 'entity', key: 'event', scope: 'document' }
        }
      ]
    })
    await expect(
      requestJsonEditorModel(connection, 'file:///workspace/BP/blocks/a.json')
    ).resolves.toMatchObject({
      fileType: 'block',
      allowsDynamicProperties: false,
      valid: true,
      properties: [
        { name: 'format_version' },
        { name: 'event', reference: { kind: 'entity', key: 'event', scope: 'document' } }
      ]
    })
  })

  it('preserves typed option values and per-value descriptions', async () => {
    const connection = modelQuery({
      fileType: 'animation',
      pointer: '/loop',
      allowsDynamicProperties: false,
      valid: true,
      properties: [
        {
          name: 'loop',
          value_options: [
            { value: false, description: 'Do not loop.' },
            { value: 2, description: 'Repeat twice.' },
            {
              value: 'hold_on_last_frame',
              description: 'Keep the final frame visible.'
            }
          ]
        }
      ]
    })
    await expect(
      requestJsonEditorModel(connection, 'file:///workspace/RP/animations/a.json', '/loop')
    ).resolves.toMatchObject({
      properties: [
        {
          value_options: [
            { value: false, description: 'Do not loop.' },
            { value: 2, description: 'Repeat twice.' },
            { value: 'hold_on_last_frame', description: 'Keep the final frame visible.' }
          ]
        }
      ]
    })
  })

  it('preserves recursive properties, required flags, and array item schemas', async () => {
    const connection = modelQuery({
      fileType: 'entity',
      pointer: '/minecraft:entity/components/minecraft:demo',
      allowsDynamicProperties: false,
      valid: true,
      properties: [
        {
          name: 'steps',
          types: ['array'],
          required: true,
          properties: [],
          items: {
            name: '[]',
            types: ['object'],
            required: false,
            properties: [{ name: 'command', types: ['string'], required: true, properties: [] }]
          }
        }
      ]
    })
    await expect(
      requestJsonEditorModel(connection, 'file:///workspace/BP/entities/demo.json')
    ).resolves.toMatchObject({
      properties: [
        {
          name: 'steps',
          required: true,
          items: { properties: [{ name: 'command', required: true }] }
        }
      ]
    })
  })

  it('preserves embedded language rules on nested properties', async () => {
    const connection = modelQuery({
      fileType: 'entity',
      pointer: '/component',
      allowsDynamicProperties: false,
      valid: true,
      properties: [
        {
          name: 'command',
          types: ['string'],
          embedded_languages: [
            {
              language: 'mcfunction',
              starts_with: ['/'],
              not_starts_with: [],
              leading_slash: 'required'
            }
          ]
        }
      ]
    })
    await expect(
      requestJsonEditorModel(connection, 'file:///workspace/BP/entities/demo.json', '/component')
    ).resolves.toMatchObject({
      properties: [
        {
          name: 'command',
          embedded_languages: [
            { language: 'mcfunction', starts_with: ['/'], leading_slash: 'required' }
          ]
        }
      ]
    })
  })
})

describe('shapes of editor models', () => {
  it('sends each shape once and shares what it describes', async () => {
    const asked: unknown[] = []
    const property = { name: 'minecraft:health', value_options: [] }
    const model = (pointer: string) =>
      ({ fileType: 'entity', pointer, properties: [property], valid: true }) as never
    const connection: LanguageQueryConnection = {
      ready: Promise.resolve(),
      query: async query => {
        const { pointers, known } = query as { pointers: string[]; known: string[] }
        asked.push(known)
        const has = new Set(known)
        const models = pointers.map(pointer => {
          const isNew = !has.has('shape')
          has.add('shape')
          return isNew ? model(pointer) : null
        })
        return { type: 'jsonEditorModels', models, shapes: pointers.map(() => 'shape') }
      }
    }
    const [first, second] = await requestJsonEditorModels(connection, 'file:///a', ['/a', '/b'])
    const [third] = await requestJsonEditorModels(connection, 'file:///a', ['/c'])
    expect(asked).toEqual([[], ['shape']])
    expect([first!.pointer, second!.pointer, third!.pointer]).toEqual(['/a', '/b', '/c'])
    expect(second!.properties).toBe(first!.properties)
    expect(third!.properties).toBe(first!.properties)
  })

  it('reads each shape once for all places and files, until it is forgotten', async () => {
    // The server names what it sees, and leaves out what the client has.
    const server = (): LanguageQueryConnection => ({
      ready: Promise.resolve(),
      query: async query => {
        const { pointers, known } = query as { pointers: string[]; known: string[] }
        const has = new Set(known)
        const shapes = pointers.map(pointer => pointer.slice(1).split('/')[0]!)
        const models = shapes.map((shape, index) =>
          has.has(shape)
            ? null
            : (has.add(shape), { pointer: pointers[index]!, properties: [], shape } as never)
        )
        return { type: 'jsonEditorModels', models, shapes }
      }
    })
    const read = vi.fn((model: unknown) => ({ of: (model as { shape: string }).shape }))
    const connection = server()
    const ask = async (uri: string, pointers: string[], from = connection) =>
      (await requestJsonEditorViews(from, uri, pointers, read)).map(answer => answer!.view)
    const [a, again, b] = await ask('file:///a', ['/a/1', '/a/2', '/b'])
    expect(again).toBe(a)
    expect([a, b]).toEqual([{ of: 'a' }, { of: 'b' }])
    expect(await ask('file:///b', ['/b', '/a'])).toEqual([b, a])
    expect((await ask('file:///b', ['/a']))[0]).toBe(a)
    expect(read).toHaveBeenCalledTimes(2)
    // Two files ask before either of them has an answer.
    const [[one], [two]] = await Promise.all([ask('file:///a', ['/c']), ask('file:///b', ['/c'])])
    expect(two).toBe(one)
    expect((await ask('file:///a', ['/a'], server()))[0]).not.toBe(a)
    for (let index = 0; index < 128; index++) await ask('file:///a', [`/other_${index}`])
    const [late] = await ask('file:///a', ['/a'])
    expect(late).toEqual(a)
    expect(late).not.toBe(a)
  })

  it('retries a failed reader without returning the previous reader’s view', async () => {
    const connection: LanguageQueryConnection = {
      ready: Promise.resolve(),
      query: async () => ({ type: 'jsonEditorModels', models: [{} as never], shapes: ['a'] })
    }
    const ask = (read: () => string) => requestJsonEditorViews(connection, 'file:///a', [''], read)
    await ask(() => 'previous')
    const read = vi
      .fn(() => 'current')
      .mockImplementationOnce(() => {
        throw new Error('failed')
      })
    await expect(ask(read)).rejects.toThrow('failed')
    expect((await ask(read))[0]?.view).toBe('current')
  })

  it('does not ask again for a place that has no model', async () => {
    const connection: LanguageQueryConnection = {
      ready: Promise.resolve(),
      query: async () => ({ type: 'jsonEditorModels', models: [null], shapes: [null] })
    }
    expect(await requestJsonEditorModels(connection, 'file:///a', ['/a'])).toEqual([null])
  })
})

const completionConnection = (result: unknown, checkTrigger?: (kind: number) => void) =>
  answeringConnection(result, ({ params }) => checkTrigger?.(params.context.triggerKind))

describe('requestJsonEditorCompletionPage', () => {
  it('requests an incomplete-completion page and normalizes typed values', async () => {
    const connection = completionConnection(
      {
        isIncomplete: true,
        items: [
          { label: 'minecraft:stone', textEdit: { newText: '"minecraft:stone"' } },
          { label: '1', insertText: '1' },
          { label: 'cost$10', textEdit: { newText: '"cost$10"' } },
          { label: 'snippet', insertTextFormat: 2, insertText: '"${1:value}"$0' }
        ]
      },
      kind => expect(kind).toBe(3)
    )
    await expect(
      requestJsonEditorCompletionPage(connection, 'file:///workspace/BP/entities/demo.json', {
        line: 1,
        character: 4
      })
    ).resolves.toEqual({
      isIncomplete: true,
      items: [
        { value: 'minecraft:stone', description: null },
        { value: 1, description: null },
        { value: 'cost$10', description: null },
        { value: 'value', description: null }
      ]
    })
  })

  it('handles open strings, list snippet defaults and plain text overrides', async () => {
    const connection = completionConnection({
      itemDefaults: { insertTextFormat: 2 },
      items: [
        {
          label: 'baby',
          detail: 'Block or entity to target',
          textEdit: { newText: 'baby"' }
        },
        { label: 'block', insertText: '"block' },
        { label: 'escaped', insertText: 'say \\"hi\\""' },
        { label: 'raw', insertText: 'not json' },
        { label: 'snippet', insertText: '"${1:value}"$0' },
        { label: 'plain', insertTextFormat: 1, insertText: '"cost$10"' }
      ]
    })
    const page = await requestJsonEditorCompletionPage(
      connection,
      'file:///workspace/BP/entities/demo.json',
      { line: 1, character: 4 }
    )
    expect(page.items.map(item => item.value)).toEqual([
      'baby',
      'block',
      'say "hi"',
      'not json',
      'value',
      'cost$10'
    ])
    expect(page.items[0]!.description).toBe('Block or entity to target')
  })
})

describe('dynamic JSON properties', () => {
  it('uses only unambiguous schema starters', () => {
    expect(
      dynamicEntryStarter({
        key_patterns: [],
        key_pattern_required: false,
        property_name_patterns: [],
        property_name_values: [],
        value_types: ['object'],
        value_literals: [],
        default_snippets: []
      })
    ).toEqual({})
    expect(
      dynamicEntryStarter({
        key_patterns: [],
        key_pattern_required: false,
        property_name_patterns: [],
        property_name_values: [],
        value_types: ['string'],
        value_literals: [],
        default_snippets: []
      })
    ).toBeUndefined()
    expect(
      dynamicEntryStarter({
        key_patterns: [],
        key_pattern_required: false,
        property_name_patterns: [],
        property_name_values: [],
        value_types: ['string'],
        value_literals: ['ready'],
        default_snippets: []
      })
    ).toBe('ready')
    expect(
      dynamicEntryStarter({
        key_patterns: [],
        key_pattern_required: false,
        property_name_patterns: [],
        property_name_values: [],
        value_types: [],
        value_literals: [true],
        default_snippets: []
      })
    ).toBe(true)
  })
})

describe('schema-only editor models', () => {
  it('shows a form during indexing and waits for project values for a model request', async () => {
    const ready = Promise.withResolvers<void>()
    const connection = { ready: ready.promise, query: vi.fn(modelQuery(null).query) }
    const models = requestJsonEditorModels(connection, 'file:///a.json', [''])
    await requestJsonEditorViews(connection, 'file:///b.json', [''], model => model)
    expect(connection.query).toHaveBeenCalledOnce()
    expect(connection.query.mock.calls[0]![0]).toMatchObject({ uri: 'file:///b.json' })
    ready.resolve()
    await models
    expect(connection.query).toHaveBeenCalledTimes(2)
  })

  it.each([true, false])(
    'does not dispatch canceled queries (beforeIndexed: %s)',
    async beforeIndexed => {
      const controller = new AbortController()
      const queries: unknown[] = []
      const connection: LanguageQueryConnection = {
        ready: Promise.resolve(),
        query: async query => {
          queries.push(query)
          return { type: 'jsonEditorModels', models: [] }
        }
      }
      if (beforeIndexed) controller.abort()
      const result = beforeIndexed
        ? requestJsonEditorViews(
            connection,
            'file:///a.json',
            [''],
            model => model,
            controller.signal
          )
        : requestJsonEditorModels(connection, 'file:///a.json', [''], controller.signal)
      if (!beforeIndexed) queueMicrotask(() => controller.abort())
      await expect(result).rejects.toMatchObject({ name: 'AbortError' })
      expect(queries).toEqual([])
    }
  )

  it.each([false, true])(
    'only skips validation when explicitly requested: %s',
    async skipValidation => {
      const queries: unknown[] = []
      const connection: LanguageQueryConnection = {
        ready: Promise.resolve(),
        query: async query => {
          queries.push(query)
          return { type: 'jsonEditorModels', models: [null] }
        }
      }
      await requestJsonEditorModels(connection, 'file:///a.json', [''], undefined, {
        skipValidation
      })
      expect(queries).toEqual([
        {
          type: 'jsonEditorModels',
          uri: 'file:///a.json',
          pointers: [''],
          recursive: false,
          known: [],
          ...(skipValidation ? { skipValidation: true } : {})
        }
      ])
    }
  )
})

describe('bounded editor-model responses', () => {
  it('retains explicit truncation for consumers', async () => {
    const connection: LanguageQueryConnection = {
      ready: Promise.resolve(),
      query: async () => ({
        type: 'jsonEditorModels',
        models: [
          {
            fileType: 'entity',
            pointer: '',
            properties: [],
            allowsDynamicProperties: false,
            dynamicProperties: null,
            valid: true,
            diagnostics: [],
            truncated: true
          }
        ]
      })
    }
    const models = await requestJsonEditorModels(connection, 'file:///a.json', [''])
    expect(models[0]?.truncated).toBe(true)
  })
  it('propagates budget failures without amplifying them into single queries', async () => {
    const requests: unknown[] = []
    const error = new Error(
      'editor model exceeds its response byte budget; request fewer or narrower pointers'
    )
    const connection: LanguageQueryConnection = {
      ready: Promise.resolve(),
      query: async query => {
        requests.push(query)
        throw error
      }
    }
    await expect(
      requestJsonEditorModels(connection, 'file:///a.json', ['', '/components'])
    ).rejects.toBe(error)
    expect(requests).toHaveLength(1)
  })
})
