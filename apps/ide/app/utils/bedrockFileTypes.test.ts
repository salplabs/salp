import { createEffect, createRoot, flush } from '@solidjs/signals'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearBedrockFileTypeCache,
  createBedrockFileTypeCache,
  resolveBedrockFileType
} from './bedrockFileTypes'

const { classifyBedrockFile } = vi.hoisted(() => ({
  classifyBedrockFile: vi.fn<(...args: [string, string?]) => Promise<string | null>>()
}))

vi.mock('@salplabs/ide-runtime/browser', () => ({ classifyBedrockFile }))

describe('bedrock file type cache', () => {
  beforeEach(() => {
    clearBedrockFileTypeCache()
    classifyBedrockFile.mockReset()
  })

  it('upgrades a cached path-only miss when JSON source becomes available', async () => {
    const cache = createBedrockFileTypeCache()
    classifyBedrockFile.mockResolvedValueOnce(null).mockResolvedValueOnce('geometry')
    expect(await cache.resolve('loose.json')).toBeNull()
    expect(await cache.resolve('loose.json', '{"minecraft:geometry":[]}')).toBe('geometry')
    expect(cache.lookup('loose.json')).toBe('geometry')
    expect(classifyBedrockFile).toHaveBeenCalledTimes(2)
  })

  it('classifies a later source after an in-flight path-only miss', async () => {
    const cache = createBedrockFileTypeCache()
    const pathOnly = Promise.withResolvers<string | null>()
    const source = '{"particle_effect":{}}'
    classifyBedrockFile.mockReturnValueOnce(pathOnly.promise).mockResolvedValueOnce('particle')
    const initial = cache.resolve('loose.json')
    const withSource = cache.resolve('loose.json', source)
    expect(classifyBedrockFile).toHaveBeenCalledOnce()
    pathOnly.resolve(null)
    expect(await initial).toBeNull()
    expect(await withSource).toBe('particle')
    expect(classifyBedrockFile).toHaveBeenLastCalledWith('loose.json', source)
  })

  it('reuses the same source and path-only reads but reclassifies changed source', async () => {
    const cache = createBedrockFileTypeCache()
    const model = '{"minecraft:geometry":[]}'
    const particle = '{"particle_effect":{}}'
    classifyBedrockFile.mockResolvedValueOnce('geometry').mockResolvedValueOnce('particle')
    expect(await cache.resolve('loose.json', model)).toBe('geometry')
    expect(await cache.resolve('loose.json')).toBe('geometry')
    expect(await cache.resolve('loose.json', model)).toBe('geometry')
    expect(classifyBedrockFile).toHaveBeenCalledOnce()
    expect(await cache.resolve('loose.json', particle)).toBe('particle')
    expect(cache.lookup('loose.json')).toBe('particle')
    expect(classifyBedrockFile).toHaveBeenCalledTimes(2)
  })

  it('does not substitute a positive in-flight result for different JSON source', async () => {
    const cache = createBedrockFileTypeCache()
    const first = Promise.withResolvers<string | null>()
    classifyBedrockFile.mockReturnValueOnce(first.promise).mockResolvedValueOnce('particle')
    const model = cache.resolve('loose.json', '{"minecraft:geometry":[]}')
    const particle = cache.resolve('loose.json', '{"particle_effect":{}}')
    first.resolve('geometry')
    expect(await model).toBe('geometry')
    expect(await particle).toBe('particle')
    expect(classifyBedrockFile).toHaveBeenCalledTimes(2)
  })

  it('invalidates both direct and source-waiting work when the activation clears', async () => {
    const cache = createBedrockFileTypeCache()
    const old = Promise.withResolvers<string | null>()
    classifyBedrockFile.mockReturnValueOnce(old.promise)
    const initial = cache.resolve('loose.json')
    const waiting = cache.resolve('loose.json', '{"particle_effect":{}}')
    cache.clear()
    old.resolve('geometry')
    expect(await initial).toBeNull()
    expect(await waiting).toBeNull()
    expect(classifyBedrockFile).toHaveBeenCalledOnce()
    classifyBedrockFile.mockResolvedValueOnce('particle')
    expect(await cache.resolve('loose.json', '{"particle_effect":{}}')).toBe('particle')
  })

  it('wakes only the readers of the answered path, and every reader on clear', async () => {
    const cache = createBedrockFileTypeCache()
    const answers = new Map<string, (id: string | null) => void>()
    classifyBedrockFile.mockImplementation(
      path => new Promise(resolve => answers.set(path, resolve))
    )
    const seen: Record<string, (string | null)[]> = { 'a.json': [], 'b.json': [] }
    const dispose = createRoot(dispose => {
      for (const path of Object.keys(seen))
        createEffect(
          () => ({ id: cache.lookup(path) }),
          ({ id }) => void seen[path]!.push(id)
        )
      return dispose
    })
    flush()
    answers.get('a.json')!('geometry')
    await vi.waitFor(() => expect(seen['a.json']).toEqual([null, 'geometry']))
    expect(seen['b.json']).toEqual([null])
    cache.clear()
    flush()
    expect(seen).toEqual({ 'a.json': [null, 'geometry', null], 'b.json': [null, null] })
    dispose()
  })

  it('retries a failed path once the classifier answers another', async () => {
    const cache = createBedrockFileTypeCache()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    classifyBedrockFile
      .mockRejectedValueOnce(new Error('starting'))
      .mockResolvedValueOnce('particle')
      .mockResolvedValueOnce('geometry')
    const seen: (string | null)[] = []
    const dispose = createRoot(dispose => {
      createEffect(
        () => ({ id: cache.lookup('a.json') }),
        ({ id }) => void seen.push(id)
      )
      return dispose
    })
    flush()
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce())
    expect(classifyBedrockFile).toHaveBeenCalledOnce()
    expect(await cache.resolve('b.json')).toBe('particle')
    await vi.waitFor(() => expect(seen.at(-1)).toBe('geometry'))
    dispose()
    warn.mockRestore()
  })

  it('keeps a newer request registered when an old activation finishes', async () => {
    const cache = createBedrockFileTypeCache()
    const old = Promise.withResolvers<string | null>()
    const current = Promise.withResolvers<string | null>()
    classifyBedrockFile.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const initial = cache.resolve('loose.json')
    cache.clear()
    const replacement = cache.resolve('loose.json')
    old.resolve('geometry')
    expect(await initial).toBeNull()
    const duplicate = cache.resolve('loose.json')
    expect(classifyBedrockFile).toHaveBeenCalledTimes(2)
    current.resolve('particle')
    expect(await replacement).toBe('particle')
    expect(await duplicate).toBe('particle')
    expect(cache.lookup('loose.json')).toBe('particle')
  })

  it('does not retain a transient classifier failure as a negative result', async () => {
    classifyBedrockFile
      .mockRejectedValueOnce(new Error('WASM is still starting'))
      .mockResolvedValueOnce('geometry')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(resolveBedrockFileType('RP/models/entity/boat.geo.json')).resolves.toBeNull()
    await expect(resolveBedrockFileType('RP/models/entity/boat.geo.json')).resolves.toBe('geometry')

    expect(classifyBedrockFile).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })
})
