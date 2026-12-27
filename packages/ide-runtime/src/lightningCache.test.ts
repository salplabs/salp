import { describe, expect, it, vi } from 'vite-plus/test'
import type { LanguageQuery, LanguageQueryResult } from '@salpland/protocol'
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
      requestSchemaValues(connection, 'general/reference/material.json')
    ).resolves.toEqual(['entity_alphatest', 'ghost'])
    expect(connection.query).toHaveBeenCalledWith({
      type: 'schemaValues',
      reference: 'general/reference/material.json'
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
  it('cancels an in-flight request and removes its transport handler', async () => {
    const handlers = new Set<(value: string) => void>()
    const connection = {
      send: vi.fn(),
      subscribe: vi.fn((handler: (value: string) => void) => {
        handlers.add(handler)
      }),
      unsubscribe: vi.fn((handler: (value: string) => void) => {
        handlers.delete(handler)
      }),
      ready: Promise.resolve()
    }
    const controller = new AbortController()
    const request = oneShotRequest(
      connection,
      'salp/test',
      {},
      'salp-test',
      value => value,
      controller.signal
    )
    await Promise.resolve()
    expect(handlers).toHaveLength(1)
    controller.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    expect(handlers).toHaveLength(0)
  })

  it('cancels while the transport is still becoming ready', async () => {
    const { promise: ready, resolve: resolveReady } = Promise.withResolvers<void>()
    const connection = { send: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), ready }
    const controller = new AbortController()
    const request = oneShotRequest(
      connection,
      'salp/test',
      {},
      'salp-test',
      value => value,
      controller.signal
    )
    controller.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    resolveReady()
  })

  it('does not leave a timeout behind when the transport responds synchronously', async () => {
    const handlers = new Set<(value: string) => void>()
    const connection = {
      send: (raw: string) => {
        const { id } = JSON.parse(raw) as { id: string }
        const response = JSON.stringify({ jsonrpc: '2.0', id, result: 'ok' })
        for (const handler of handlers) handler(response)
      },
      subscribe: (handler: (value: string) => void) => {
        handlers.add(handler)
      },
      unsubscribe: (handler: (value: string) => void) => {
        handlers.delete(handler)
      },
      ready: Promise.resolve()
    }
    await expect(
      oneShotRequest(connection, 'salp/test', {}, 'salp-test', value => value)
    ).resolves.toBe('ok')
    expect(handlers).toHaveLength(0)
  })

  it('claims a matching response before CodeMirror sees it, even when parsing fails', async () => {
    const lspHandler = vi.fn()
    const requestHandlers = new Set<(value: string) => boolean>()
    const connection = {
      send: (raw: string) => {
        const request = JSON.parse(raw) as { id: string }
        const response = JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {} })
        const claimed = [...requestHandlers].some(handler => handler(response))
        if (!claimed) lspHandler(response)
      },
      subscribe: () => {},
      unsubscribe: () => {},
      subscribeRequest: (handler: (value: string) => boolean) => {
        requestHandlers.add(handler)
      },
      unsubscribeRequest: (handler: (value: string) => boolean) => {
        requestHandlers.delete(handler)
      },
      ready: Promise.resolve()
    }
    await expect(
      oneShotRequest(connection, 'salp/test', {}, 'salp-test', () => {
        throw new Error('invalid result')
      })
    ).rejects.toThrow('invalid result')
    expect(lspHandler).not.toHaveBeenCalled()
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
