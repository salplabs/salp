import * as imageCodec from '~/shared/image/imageCodec'
import { WorkspaceSources } from '@salplabs/ide-core/workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeImage } from '@salplabs/image-codec'
import { AssetChangeBus } from '@salplabs/asset-source'
import {
  PreviewAssetStore,
  assetPathsMatch,
  assetJsonPathCandidates,
  assetPathCandidates,
  getAssetDocument,
  resolvePreviewTexturePath,
  resolvePreviewTextureSource,
  subscribeAssetDocumentCandidates
} from './assetStore'

const sources = new WorkspaceSources()
const texturePath = 'RP/textures/particle/atlas.png'

const pixel = { data: Uint8ClampedArray.of(255, 0, 0, 255), width: 1, height: 1 }

afterEach(() => {
  sources.clear()
})

function context(
  overrides: Partial<{
    text: string
    bytes: Uint8Array
    changes: AssetChangeBus
  }> = {}
) {
  const changes = overrides.changes ?? new AssetChangeBus()
  return {
    sources,
    readText: vi.fn(async (_path: string) => overrides.text ?? '{"value":"disk"}'),
    readBytes: vi.fn(async (_path: string) => overrides.bytes ?? new Uint8Array([1, 2, 3, 4])),
    parseJsonc: vi.fn(async (text: string) => JSON.parse(text)),
    subscribeAssetChanges: (listener: Parameters<typeof changes.subscribe>[0]) =>
      changes.subscribe(listener)
  }
}

describe('preview asset store', () => {
  it('keeps case-distinct texture documents separate', () => {
    sources.setDocument('RP/A.png', new Uint8Array([1]))
    sources.setDocument('RP/a.png', new Uint8Array([2]))
    expect(getAssetDocument(sources, 'RP/A.png')?.source).toEqual(new Uint8Array([1]))
    expect(getAssetDocument(sources, 'RP/a.png')?.source).toEqual(new Uint8Array([2]))
  })
  it('normalizes document paths and resolves all documented image candidates', () => {
    sources.setDocument(texturePath, new Uint8Array([1]))
    sources.setDocument('RP/textures/entity/wolf.tga', new Uint8Array([1]))

    expect(getAssetDocument(sources, 'RP\\textures\\particle\\atlas')).toBeDefined()
    expect(getAssetDocument(sources, 'RP/textures/entity/wolf')).toBeDefined()
    expect(assetPathCandidates('textures/particle/atlas')).toEqual([
      'textures/particle/atlas',
      'textures/particle/atlas.tga',
      'textures/particle/atlas.png',
      'textures/particle/atlas.jpg',
      'textures/particle/atlas.jpeg',
      'textures/particle/atlas.webp'
    ])
    expect(assetPathsMatch('textures/particle/atlas', 'RP\\textures\\particle\\atlas.png')).toBe(
      true
    )
    expect(assetPathsMatch('textures/particle/atlas', 'RP/textures/entity/wolf.png')).toBe(false)
  })

  it('notifies subscribers when a concrete candidate changes', () => {
    sources.setDocument(texturePath, new Uint8Array([1]))
    expect([...getAssetDocument(sources, texturePath)!.source]).toEqual([1])
    const listener = vi.fn()
    const unsubscribe = subscribeAssetDocumentCandidates(
      sources,
      'RP/textures/particle/atlas',
      listener
    )
    sources.setDocument(texturePath, new Uint8Array([2]))
    unsubscribe()
    expect(listener).toHaveBeenCalledOnce()
  })

  it('clears live bytes at a project/session boundary', () => {
    sources.setDocument(texturePath, new Uint8Array([1, 2, 3]))
    expect(getAssetDocument(sources, texturePath)?.source).toEqual(new Uint8Array([1, 2, 3]))

    sources.clear()

    expect(getAssetDocument(sources, texturePath)).toBeUndefined()
    expect(getAssetDocument(sources, texturePath)).toBeUndefined()
  })

  it('prefers live JSON, deduplicates texture reads, and releases shared URLs', async () => {
    const source = context()
    const store = new PreviewAssetStore(source)
    sources.setDocument(texturePath, new Uint8Array([1, 2, 3, 4]))

    const document = await store.readAssetJson('RP/particles/example.json', '{"value":"live"}')
    expect(document.source).toEqual({ value: 'live' })
    expect(source.readText).not.toHaveBeenCalled()

    const [first, second] = await Promise.all([
      store.resolveAsset('RP/textures/particle/atlas'),
      store.resolveAsset('RP/textures/particle/atlas')
    ])
    expect(first?.resolvedPath).toBe(texturePath)
    expect(second?.url).toBe(first?.url)
    expect(first?.ready).toBe(second?.ready)
    expect(source.readBytes).not.toHaveBeenCalled()
    first?.release()
    second?.release()
    store.dispose()
  })

  it('resolves raw texture bytes when the shared store is unavailable', async () => {
    const readBytes = vi.fn(async (path: string) => {
      if (path === 'RP/textures/particle/smoke.png') return new Uint8Array([1, 2, 3])
      throw new Error('missing')
    })

    const source = await resolvePreviewTextureSource(
      { readBytes },
      'smoke',
      'RP/particles/effect.json'
    )
    expect(source).toMatchObject({
      url: expect.stringMatching(/^blob:/),
      resolvedPath: 'RP/textures/particle/smoke.png'
    })
    source?.release()
  })

  it('resolves texture paths without requiring browser image decoding', async () => {
    const readBytes = vi.fn(async (path: string) => {
      if (path === 'RP/textures/blocks/stone.tga') return new Uint8Array([1, 2, 3])
      throw new Error('missing')
    })

    await expect(
      resolvePreviewTexturePath(
        { readBytes },
        'stone',
        'RP/textures/blocks/stone.texture_set.json',
        'RP/textures/blocks/stone'
      )
    ).resolves.toBe('RP/textures/blocks/stone.tga')
  })

  it('resolves namespaced particle identifiers to Bedrock particle files', async () => {
    const source = context()
    source.readText = vi.fn(async (path: string) => {
      if (path === 'RP/particles/chum/il_ripple.particle.json') {
        return '{"particle_effect":{"description":{"identifier":"chum:il_ripple"}}}'
      }
      throw new Error(`missing ${path}`)
    })
    const store = new PreviewAssetStore(source)

    const document = await store.resolveAssetJsonReference(
      'chum:il_ripple',
      'RP/particles/breach_splash.particle.json'
    )

    expect(document?.path).toBe('RP/particles/chum/il_ripple.particle.json')
    expect(
      assetJsonPathCandidates('chum:il_ripple', 'RP/particles/breach_splash.particle.json')
    ).toContain('RP/particles/chum/il_ripple.particle.json')
    store.dispose()
  })

  it('tells watchers of everything about buffers that appear at new paths', () => {
    const store = new PreviewAssetStore(context())
    const listener = vi.fn()
    const stop = store.subscribeAsset([], listener)
    // A new, unsaved texture where a preview fell back to vanilla.
    sources.setDocument('RP/textures/blocks/new_stone.png', new Uint8Array([1]))
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'RP/textures/blocks/new_stone.png', kind: 'texture' })
    )
    // Editing a definition buffer is the index's news, not every preview's.
    sources.setDocument('RP/blocks/new_stone.json', new TextEncoder().encode('{}'))
    expect(listener).toHaveBeenCalledOnce()
    stop()
    sources.setDocument('RP/textures/blocks/new_stone.png', new Uint8Array([2]))
    expect(listener).toHaveBeenCalledOnce()
    sources.delete('RP/textures/blocks/new_stone.png')
    sources.delete('RP/blocks/new_stone.json')
    store.dispose()
  })

  it('converts TGA documents through the shared preview codec', async () => {
    const store = new PreviewAssetStore(context())
    try {
      sources.setDocument('RP/textures/entity/wolf.tga', encodeImage('tga', pixel))

      const asset = await store.resolveAsset('RP/textures/entity/wolf')
      expect(asset?.resolvedPath).toBe('RP/textures/entity/wolf.tga')
      expect(asset?.url).toMatch(/^blob:/)
      asset?.release()
    } finally {
      store.dispose()
    }
  })

  it('exposes a browser decode gate for PNG assets before consumers render them', async () => {
    class FakeImage {
      naturalWidth = 1
      naturalHeight = 1
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('Image', FakeImage)
    try {
      const store = new PreviewAssetStore(context({ bytes: new Uint8Array([137, 80, 78, 71]) }))
      const asset = await store.resolveAsset('RP/textures/particle/ready.png')
      await expect(asset?.ready).resolves.toBeUndefined()
      expect(asset?.url).toMatch(/^blob:/)
      asset?.release()
      store.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not create an asset when its disk read finishes after disposal', async () => {
    let finishRead!: (bytes: Uint8Array) => void
    const source = context()
    source.readBytes = vi.fn(
      () =>
        new Promise<Uint8Array>(resolve => {
          finishRead = resolve
        })
    )
    const store = new PreviewAssetStore(source)
    const pending = store.resolveAsset(texturePath)
    store.dispose()
    finishRead(new Uint8Array([1]))
    const asset = await pending
    asset?.release()
    expect(asset).toBeNull()
    expect(await store.resolveAsset(texturePath)).toBeNull()
    expect(source.readBytes).toHaveBeenCalledOnce()
  })

  it('drops a read invalidated while the source starts it', async () => {
    const source = context()
    const store = new PreviewAssetStore(source)
    source.readBytes.mockImplementationOnce(async path => {
      store.invalidateAsset(path)
      return new Uint8Array([1])
    })
    try {
      const stale = await store.resolveAsset(texturePath)
      stale?.release()
      expect(stale).toBeNull()
      const current = await store.resolveAsset(texturePath)
      expect(current).not.toBeNull()
      current?.release()
      expect(source.readBytes).toHaveBeenCalledTimes(2)
    } finally {
      store.dispose()
    }
  })

  it('does not reuse a superseded disk read after invalidation', async () => {
    const reads: Array<(bytes: Uint8Array) => void> = []
    const source = context()
    source.readBytes = vi.fn(() => new Promise<Uint8Array>(resolve => reads.push(resolve)))
    const store = new PreviewAssetStore(source)
    const first = store.resolveAsset(texturePath)
    store.invalidateAsset(texturePath)
    const second = store.resolveAsset(texturePath)
    try {
      expect(reads).toHaveLength(2)
      reads[0]!(new Uint8Array([1]))
      reads[1]!(new Uint8Array([2]))
      expect(await first).toBeNull()
      const asset = await second
      expect(asset).not.toBeNull()
      asset?.release()
    } finally {
      for (const resolve of reads) resolve(new Uint8Array([2]))
      const assets = await Promise.all([first, second])
      assets.forEach(asset => asset?.release())
      store.dispose()
    }
  })

  it('revokes a URL whose delayed texture conversion finishes after disposal', async () => {
    const convert = imageCodec.imageBytesToPreviewUrl
    let finishConversion!: () => void
    const conversion = vi
      .spyOn(imageCodec, 'imageBytesToPreviewUrl')
      .mockImplementationOnce(async (path, bytes) => {
        await new Promise<void>(resolve => {
          finishConversion = resolve
        })
        return convert(path, bytes)
      })
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    const create = vi.spyOn(URL, 'createObjectURL')
    const store = new PreviewAssetStore(context())
    try {
      sources.setDocument('RP/textures/held.tga', encodeImage('tga', pixel))
      const pending = store.resolveAsset('RP/textures/held.tga')
      await vi.waitFor(() => expect(finishConversion).toBeDefined())
      store.dispose()
      finishConversion()
      const asset = await pending
      asset?.release()
      expect(asset).toBeNull()
      expect(revoke).toHaveBeenCalledWith(create.mock.results[0]!.value)
    } finally {
      store.dispose()
      revoke.mockRestore()
      create.mockRestore()
      conversion.mockRestore()
    }
  })

  it('keeps new leases when a superseded conversion of identical bytes finishes last', async () => {
    sources.setDocument(texturePath, new Uint8Array([1]))
    const store = new PreviewAssetStore(context())
    let finish!: (url: string) => void
    const conversion = vi
      .spyOn(imageCodec, 'imageBytesToPreviewUrl')
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve
          })
      )
      .mockResolvedValueOnce('blob:current')
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    try {
      const first = store.resolveAsset(texturePath)
      const second = store.resolveAsset(texturePath)
      store.invalidateAsset(texturePath)
      const current = await store.resolveAsset(texturePath)
      finish('blob:old')
      expect(await Promise.all([first, second])).toEqual([null, null])
      expect(revoke).toHaveBeenCalledWith('blob:old')
      const next = await store.resolveAsset(texturePath)
      expect(next?.url).toBe('blob:current')
      expect(conversion).toHaveBeenCalledTimes(2)
      store.dispose()
      current?.release()
      current?.release()
      expect(revoke).toHaveBeenCalledTimes(1)
      next?.release()
      expect(revoke).toHaveBeenCalledTimes(2)
      expect(revoke).toHaveBeenLastCalledWith('blob:current')
    } finally {
      store.dispose()
      conversion.mockRestore()
      revoke.mockRestore()
    }
  })

  it('detaches project and document subscriptions when the store is disposed', () => {
    const changes = new AssetChangeBus()
    const store = new PreviewAssetStore(context({ changes }))
    const listener = vi.fn()
    const unsubscribe = store.subscribeAsset([texturePath], listener)
    store.dispose()
    changes.emit({ path: texturePath, kind: 'texture', revision: 1 })
    sources.setDocument(texturePath, new Uint8Array([1]))
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('finishes cleanup and suppresses callbacks when one subscription fails to detach', () => {
    const changes = new AssetChangeBus()
    const source = context({ changes })
    source.subscribeAssetChanges = listener => {
      changes.subscribe(listener)
      return () => {
        throw new Error('detach failed')
      }
    }
    const store = new PreviewAssetStore(source)
    const listener = vi.fn()
    const unsubscribe = store.subscribeAsset([texturePath], listener)
    expect(() => store.dispose()).toThrow(AggregateError)
    changes.emit({ path: texturePath, kind: 'texture', revision: 1 })
    sources.setDocument(texturePath, new Uint8Array([1]))
    expect(listener).not.toHaveBeenCalled()
    expect(() => unsubscribe()).not.toThrow()
    expect(() => store.dispose()).not.toThrow()
  })

  it('invalidates project and document textures through one subscription path', async () => {
    const changes = new AssetChangeBus()
    const source = context({ changes })
    const store = new PreviewAssetStore(source)
    sources.setDocument(texturePath, new Uint8Array([1, 2, 3, 4]))
    const first = await store.resolveAsset(texturePath)
    const listener = vi.fn()
    const unsubscribe = store.subscribeAsset([texturePath], listener)

    sources.setDocument(texturePath, new Uint8Array([4, 3, 2, 1]))
    const second = await store.resolveAsset(texturePath)
    expect(listener).toHaveBeenCalledOnce()
    expect(second?.url).not.toBe(first?.url)

    changes.emit({ path: texturePath, kind: 'texture', revision: 2 })
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    first?.release()
    second?.release()
    store.dispose()
  })

  it('probes preview texture candidates in parallel, preserves priority, and never double-reads the match', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const counts = new Map<string, number>()
    const readBytes = vi.fn(async (path: string) => {
      counts.set(path, (counts.get(path) ?? 0) + 1)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        // Resolve lower-priority .jpg faster than higher-priority .png to verify priority wins.
        if (path === 'RP/textures/blocks/stone.jpg') {
          await new Promise<void>(resolve => setTimeout(resolve, 5))
          return new Uint8Array([9, 9, 9])
        }
        if (path === 'RP/textures/blocks/stone.png') {
          await new Promise<void>(resolve => setTimeout(resolve, 25))
          return new Uint8Array([137, 80, 78, 71])
        }
        await new Promise<void>(resolve => setTimeout(resolve, 10))
        throw new Error(`missing ${path}`)
      } finally {
        inFlight--
      }
    })

    const resolved = await resolvePreviewTextureSource(
      { readBytes },
      'stone',
      'RP/textures/blocks/stone.texture_set.json',
      'RP/textures/blocks/stone'
    )
    expect(maxInFlight).toBeGreaterThan(1)
    expect(resolved?.resolvedPath).toBe('RP/textures/blocks/stone.png')
    expect(counts.get('RP/textures/blocks/stone.png')).toBe(1)
    resolved?.release()
  })

  it('probes PreviewAssetStore texture and JSON references in parallel without leaking blob URLs or refs', async () => {
    let activeBytes = 0
    let maxActiveBytes = 0
    const byteCalls = new Map<string, number>()
    const createObjectURL = vi.spyOn(URL, 'createObjectURL')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL')
    const source = context()
    source.readBytes = vi.fn(async (path: string) => {
      byteCalls.set(path, (byteCalls.get(path) ?? 0) + 1)
      activeBytes++
      maxActiveBytes = Math.max(maxActiveBytes, activeBytes)
      try {
        if (path === 'RP/textures/particle/flare.jpg') {
          await new Promise<void>(resolve => setTimeout(resolve, 5))
          return new Uint8Array([7, 8, 9])
        }
        if (path === 'RP/textures/particle/flare.png') {
          await new Promise<void>(resolve => setTimeout(resolve, 25))
          return new Uint8Array([1, 2, 3, 4])
        }
        await new Promise<void>(resolve => setTimeout(resolve, 10))
        throw new Error(`missing ${path}`)
      } finally {
        activeBytes--
      }
    })

    let activeText = 0
    let maxActiveText = 0
    source.readText = vi.fn(async (path: string) => {
      activeText++
      maxActiveText = Math.max(maxActiveText, activeText)
      try {
        if (path === 'RP/particles/demo/spark.json') {
          await new Promise<void>(resolve => setTimeout(resolve, 5))
          return '{"winner":"lower"}'
        }
        if (path === 'RP/particles/demo/spark.particle.json') {
          await new Promise<void>(resolve => setTimeout(resolve, 25))
          return '{"winner":"higher"}'
        }
        await new Promise<void>(resolve => setTimeout(resolve, 10))
        throw new Error(`missing ${path}`)
      } finally {
        activeText--
      }
    })

    const store = new PreviewAssetStore(source)
    try {
      const asset = await store.resolveAssetReference(
        'textures/particle/flare',
        'RP/particles/effect.json',
        'RP/textures/particle/flare'
      )
      expect(maxActiveBytes).toBeGreaterThan(1)
      expect(asset?.resolvedPath).toBe('RP/textures/particle/flare.png')
      expect(byteCalls.get('RP/textures/particle/flare.png')).toBe(1)
      asset?.release()

      const json = await store.resolveAssetJsonReference(
        'demo:spark',
        'RP/particles/effect.particle.json'
      )
      expect(maxActiveText).toBeGreaterThan(1)
      expect(json?.path).toBe('RP/particles/demo/spark.particle.json')
      expect(json?.source).toEqual({ winner: 'higher' })
    } finally {
      store.dispose()
      // Textures that lost to a higher-priority match are released with the store too.
      expect(revokeObjectURL).toHaveBeenCalledTimes(createObjectURL.mock.calls.length)
      createObjectURL.mockRestore()
      revokeObjectURL.mockRestore()
    }
  })

  it('reads only the first candidate when it exists', async () => {
    const source = context()
    const store = new PreviewAssetStore(source)
    const asset = await store.resolveAssetReference('textures/particle/flare.png')
    expect(asset).not.toBeNull()
    expect(source.readBytes).toHaveBeenCalledOnce()
    store.dispose()
  })
})
