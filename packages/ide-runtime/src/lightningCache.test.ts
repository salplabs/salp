import { describe, expect, it, vi } from 'vite-plus/test'
import type { LanguageQuery, LanguageQueryResult } from '@salplabs/protocol'
import {
  requestBiomeTints,
  requestLightningCacheData,
  requestLightningFind,
  requestLightningFindMultiple,
  requestMaterials,
  requestSchemaValues,
  requestTranslationFiles,
  requestTranslationLookup,
  requestWorldBlocks
} from './lightningCache'
import { worldBlockLibraryColumnsFromLibrary } from './worldBlockLibraryColumns.fixture'
import type { ServerMessage } from '@salplabs/pegea-lsp'
import { oneShotRequest } from './lspRequests'

function mockConnection(respond: (query: LanguageQuery) => LanguageQueryResult) {
  return {
    ready: Promise.resolve(),
    query: vi.fn(async (query: LanguageQuery) => respond(query))
  }
}

describe('requestLightningFind', () => {
  it('asks for paths matching a cache key in one file type', async () => {
    const connection = mockConnection(() => ({
      type: 'paths',
      paths: ['RP/models/entity/cow.geo.json']
    }))
    const paths = await requestLightningFind(connection, {
      fileType: 'geometry',
      cacheKey: 'identifier',
      matches: ['geometry.cow'],
      fetchAll: true
    })
    expect(paths).toEqual(['RP/models/entity/cow.geo.json'])
    expect(connection.query).toHaveBeenCalledWith({
      type: 'lightningFind',
      fileTypes: ['geometry'],
      cacheKey: 'identifier',
      matches: ['geometry.cow'],
      fetchAll: true,
      vanilla: null
    })
  })

  it('rejects a result of the wrong kind', async () => {
    const connection = mockConnection(() => ({ type: 'cacheValues', values: [] }))
    await expect(
      requestLightningFind(connection, {
        fileType: 'geometry',
        cacheKey: 'identifier',
        matches: []
      })
    ).rejects.toThrow(/answered with cacheValues/)
  })
})

describe('requestWorldBlocks', () => {
  it('asks the layered index for its library and expands the columns', async () => {
    const library = {
      blocks: {
        'demo:lamp': {
          identifier: 'demo:lamp',
          texture: 'lamp',
          faceTextures: { up: 'lamp_top' },
          source: 'pack' as const,
          supported: true
        }
      },
      textures: { lamp: 'textures/blocks/lamp' },
      diagnostics: []
    }
    const files = { blocks: { 'demo:lamp': ['RP/blocks.json'] }, terrain: {}, geometries: {} }
    const connection = mockConnection(() => ({
      type: 'worldBlocks',
      blocks: { library: worldBlockLibraryColumnsFromLibrary(library), files }
    }))
    const vanilla = { edition: 'stable' as const, version: '1.21.0', revision: 'abc' }
    const blocks = await requestWorldBlocks(connection, vanilla)
    expect(blocks.library.blocks).toEqual(library.blocks)
    expect(blocks.library.textures).toEqual(library.textures)
    expect(blocks.files).toEqual(files)
    expect(connection.query).toHaveBeenCalledWith({ type: 'worldBlocks', vanilla })
  })
})

describe('requestBiomeTints', () => {
  it('asks the layered index which blocks tint a texture', async () => {
    const tints = {
      atlasKeys: [{ key: 'grass', texture: 'RP/textures/blocks/grass.png' }],
      usages: [
        {
          blockIdentifier: 'demo:turf',
          blockPath: 'BP/blocks/turf.json',
          materialInstance: '*',
          atlasKey: 'grass',
          texturePath: 'RP/textures/blocks/grass.png',
          tintMethod: 'grass' as const,
          sourcePointer: '/minecraft:block/components/minecraft:material_instances/*'
        }
      ]
    }
    const connection = mockConnection(() => ({ type: 'biomeTints', tints }))
    const vanilla = { edition: 'stable' as const, version: '1.21.0', revision: 'abc' }
    await expect(
      requestBiomeTints(connection, 'RP/textures/blocks/grass.png', vanilla)
    ).resolves.toEqual(tints)
    expect(connection.query).toHaveBeenCalledWith({
      type: 'biomeTints',
      path: 'RP/textures/blocks/grass.png',
      vanilla
    })
  })
})

describe('requestLightningFindMultiple', () => {
  it('asks across file types', async () => {
    const connection = mockConnection(() => ({
      type: 'paths',
      paths: ['RP/entity/cow.entity.json']
    }))
    const paths = await requestLightningFindMultiple(connection, {
      fileTypes: ['clientEntity', 'block'],
      cacheKey: 'geometryIdentifier',
      matches: ['geometry.cow']
    })
    expect(paths).toEqual(['RP/entity/cow.entity.json'])
    expect(connection.query.mock.calls[0]?.[0]).toMatchObject({
      fileTypes: ['clientEntity', 'block'],
      fetchAll: false
    })
  })

  it('layers the project over a vanilla release when asked', async () => {
    const connection = mockConnection(() => ({ type: 'paths', paths: [] }))
    const vanilla = { edition: 'stable' as const, version: '1.21.0', revision: 'a'.repeat(40) }
    await requestLightningFindMultiple(connection, {
      fileTypes: ['clientAnimation'],
      cacheKey: 'identifier',
      matches: ['animation.cow.walk'],
      vanilla
    })
    expect(connection.query.mock.calls[0]?.[0]).toMatchObject({ vanilla })
  })
})

describe('requestLightningCacheData', () => {
  it('returns a string array when cacheKey is set', async () => {
    const connection = mockConnection(() => ({
      type: 'cacheValues',
      values: ['RP/textures/entity/cow.png']
    }))
    const values = await requestLightningCacheData(connection, {
      fileType: 'clientEntity',
      path: 'RP/entity/cow.entity.json',
      cacheKey: 'texturePath'
    })
    expect(values).toEqual(['RP/textures/entity/cow.png'])
    expect(connection.query).toHaveBeenCalledWith({
      type: 'lightningCacheData',
      fileType: 'clientEntity',
      path: 'RP/entity/cow.entity.json',
      cacheKey: 'texturePath',
      vanilla: null
    })
  })

  it('returns a map when cacheKey is omitted', async () => {
    const data = {
      texturePath: ['RP/textures/entity/cow.png'],
      geometryIdentifier: ['geometry.cow']
    }
    const connection = mockConnection(() => ({ type: 'cacheData', data }))
    await expect(
      requestLightningCacheData(connection, { fileType: 'clientEntity' })
    ).resolves.toEqual(data)
  })
})

describe('requestSchemaValues', () => {
  it('asks what a schema location allows', async () => {
    const connection = mockConnection(() => ({
      type: 'schemaValues',
      values: ['entity_alphatest', 'ghost']
    }))
    await expect(
      requestSchemaValues(connection, 'bedrock/schema/general/reference/material.json')
    ).resolves.toEqual(['entity_alphatest', 'ghost'])
    expect(connection.query).toHaveBeenCalledWith({
      type: 'schemaValues',
      reference: 'bedrock/schema/general/reference/material.json'
    })
  })
})

describe('requestMaterials', () => {
  it('returns the resolved materials', async () => {
    const connection = mockConnection(() => ({ type: 'materials', materials: [] }))
    await expect(requestMaterials(connection)).resolves.toEqual([])
    expect(connection.query).toHaveBeenCalledWith({ type: 'materials' })
  })
})

describe('requestTranslationLookup', () => {
  it('returns every locale value for a key', async () => {
    const entry = {
      locale: 'en_US',
      value: 'Demo',
      uri: 'file:///workspace/RP/texts/en_US.lang',
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 14 } }
    }
    const connection = mockConnection(() => ({
      type: 'translationLookup',
      key: 'tile.demo.name',
      entries: [entry]
    }))
    const result = await requestTranslationLookup(connection, {
      key: 'tile.demo.name'
    })
    expect(result).toEqual({ key: 'tile.demo.name', entries: [entry] })
    expect(connection.query).toHaveBeenCalledWith({
      type: 'translationLookup',
      key: 'tile.demo.name'
    })
  })
})

describe('requestTranslationFiles', () => {
  it('lists indexed language files', async () => {
    const files = [
      { path: 'RP/texts/en_US.lang', locale: 'en_US', uri: 'file:///workspace/RP/texts/en_US.lang' }
    ]
    const connection = mockConnection(() => ({ type: 'translationFiles', files }))
    await expect(requestTranslationFiles(connection)).resolves.toEqual({ files })
  })
})

describe('oneShotRequest lifecycle', () => {
  function connect(answer?: (id: string, connection: ReturnType<typeof connect>) => void) {
    const answers = new Map<string, (message: ServerMessage) => void>()
    const connection = {
      answers,
      send: vi.fn((message: string) => {
        const { id } = JSON.parse(message)
        if (id) answer?.(id, connection)
      }),
      subscribe: () => () => {},
      expectAnswer(id: string, handler: (message: ServerMessage) => void) {
        answers.set(id, handler)
        return () => void answers.delete(id)
      },
      ready: Promise.resolve()
    }
    return connection
  }

  it('cancels an in-flight request on the server and stops to wait', async () => {
    const connection = connect()
    const controller = new AbortController()
    const request = oneShotRequest(connection, 'salp/test', {}, value => value, controller.signal)
    await vi.waitFor(() => expect(connection.answers.size).toBe(1))
    const [id] = connection.answers.keys()
    controller.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    expect(connection.answers.size).toBe(0)
    expect(connection.send).toHaveBeenLastCalledWith(expect.any(String), {
      method: '$/cancelRequest',
      id
    })
  })

  it('does not send a request cancelled as the transport becomes ready', async () => {
    const ready = Promise.withResolvers<void>()
    const connection = { ...connect(), ready: ready.promise }
    const controller = new AbortController()
    const request = oneShotRequest(connection, 'salp/test', {}, value => value, controller.signal)
    ready.resolve()
    controller.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    expect(connection.send).not.toHaveBeenCalled()
    expect(connection.answers.size).toBe(0)
  })

  it('cancels while the transport is still becoming ready', async () => {
    const connection = { ...connect(), ready: new Promise<void>(() => {}) }
    const controller = new AbortController()
    const request = oneShotRequest(connection, 'salp/test', {}, value => value, controller.signal)
    controller.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    expect(connection.send).not.toHaveBeenCalled()
  })

  it('takes an answer that comes at once, and reports one that makes no sense', async () => {
    const connection = connect((id, { answers }) => answers.get(id)!({ id, result: 'ok' }))
    await expect(oneShotRequest(connection, 'salp/test', {}, value => value)).resolves.toBe('ok')
    await expect(
      oneShotRequest(connection, 'salp/test', {}, () => {
        throw new Error('invalid result')
      })
    ).rejects.toThrow('invalid result')
    expect(connection.answers.size).toBe(0)
    expect(connection.send).toHaveBeenCalledTimes(2)
  })
})

describe('language queries', () => {
  it('abort while the session is still becoming ready', async () => {
    const connection = { ready: new Promise<void>(() => {}), query: vi.fn() }
    const controller = new AbortController()
    const { requestJsonEditorModel } = await import('./jsonEditor')
    const request = requestJsonEditorModel(connection, 'file:///a.json', '', controller.signal)
    controller.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    expect(connection.query).not.toHaveBeenCalled()
  })
})
