import { createEffect, createRoot, flush } from '@solidjs/signals'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearBedrockFileTypeCache,
  bedrockFileType,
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
    classifyBedrockFile.mockResolvedValueOnce(null).mockResolvedValueOnce('geometry')
    expect(await resolveBedrockFileType('loose.json')).toBeNull()
    expect(await resolveBedrockFileType('loose.json', '{"minecraft:geometry":[]}')).toBe('geometry')
    expect(bedrockFileType('loose.json')).toBe('geometry')
    expect(classifyBedrockFile).toHaveBeenCalledTimes(2)
  })

  it('classifies a later source after an in-flight path-only miss', async () => {
    const pathOnly = Promise.withResolvers<string | null>()
    const source = '{"particle_effect":{}}'
    classifyBedrockFile.mockReturnValueOnce(pathOnly.promise).mockResolvedValueOnce('particle')
    const initial = resolveBedrockFileType('loose.json')
    const withSource = resolveBedrockFileType('loose.json', source)
    expect(classifyBedrockFile).toHaveBeenCalledOnce()
    pathOnly.resolve(null)
    expect(await initial).toBeNull()
    expect(await withSource).toBe('particle')
    expect(classifyBedrockFile).toHaveBeenLastCalledWith('loose.json', source)
  })

  it('reuses the same source and path-only reads but reclassifies changed source', async () => {
    const model = '{"minecraft:geometry":[]}'
    const particle = '{"particle_effect":{}}'
    classifyBedrockFile.mockResolvedValueOnce('geometry').mockResolvedValueOnce('particle')
    expect(await resolveBedrockFileType('loose.json', model)).toBe('geometry')
    expect(await resolveBedrockFileType('loose.json')).toBe('geometry')
    expect(await resolveBedrockFileType('loose.json', model)).toBe('geometry')
    expect(classifyBedrockFile).toHaveBeenCalledOnce()
    expect(await resolveBedrockFileType('loose.json', particle)).toBe('particle')
    expect(bedrockFileType('loose.json')).toBe('particle')
    expect(classifyBedrockFile).toHaveBeenCalledTimes(2)
  })

  it('does not substitute a positive in-flight result for different JSON source', async () => {
    const first = Promise.withResolvers<string | null>()
    classifyBedrockFile.mockReturnValueOnce(first.promise).mockResolvedValueOnce('particle')
    const model = resolveBedrockFileType('loose.json', '{"minecraft:geometry":[]}')
    const particle = resolveBedrockFileType('loose.json', '{"particle_effect":{}}')
    first.resolve('geometry')
    expect(await model).toBe('geometry')
    expect(await particle).toBe('particle')
    expect(classifyBedrockFile).toHaveBeenCalledTimes(2)
  })

  it('invalidates both direct and source-waiting work when the activation clears', async () => {
    const old = Promise.withResolvers<string | null>()
    classifyBedrockFile.mockReturnValueOnce(old.promise)
    const initial = resolveBedrockFileType('loose.json')
    const waiting = resolveBedrockFileType('loose.json', '{"particle_effect":{}}')
    clearBedrockFileTypeCache()
    old.resolve('geometry')
    expect(await initial).toBeNull()
    expect(await waiting).toBeNull()
    expect(classifyBedrockFile).toHaveBeenCalledOnce()
    classifyBedrockFile.mockResolvedValueOnce('particle')
    expect(await resolveBedrockFileType('loose.json', '{"particle_effect":{}}')).toBe('particle')
  })

  it('wakes only the readers of the answered path, and every reader on clear', async () => {
    const answers = new Map<string, (id: string | null) => void>()
    classifyBedrockFile.mockImplementation(
      path => new Promise(resolve => answers.set(path, resolve))
    )
    const seen: Record<string, (string | null)[]> = { 'a.json': [], 'b.json': [] }
    const dispose = createRoot(dispose => {
      for (const path of Object.keys(seen))
        createEffect(
          () => ({ id: bedrockFileType(path) }),
          ({ id }) => void seen[path]!.push(id)
        )
      return dispose
    })
    flush()
    answers.get('a.json')!('geometry')
    await vi.waitFor(() => expect(seen['a.json']).toEqual([null, 'geometry']))
    expect(seen['b.json']).toEqual([null])
    clearBedrockFileTypeCache()
    flush()
    expect(seen).toEqual({ 'a.json': [null, 'geometry', null], 'b.json': [null, null] })
    dispose()
  })

  it('retries a failed path once the classifier answers another', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    classifyBedrockFile
      .mockRejectedValueOnce(new Error('starting'))
      .mockResolvedValueOnce('particle')
      .mockResolvedValueOnce('geometry')
    const seen: (string | null)[] = []
    const dispose = createRoot(dispose => {
      createEffect(
        () => ({ id: bedrockFileType('a.json') }),
        ({ id }) => void seen.push(id)
      )
      return dispose
    })
    flush()
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce())
    expect(classifyBedrockFile).toHaveBeenCalledOnce()
    expect(await resolveBedrockFileType('b.json')).toBe('particle')
    await vi.waitFor(() => expect(seen.at(-1)).toBe('geometry'))
    dispose()
    warn.mockRestore()
  })

  it('keeps a newer request registered when an old activation finishes', async () => {
    const old = Promise.withResolvers<string | null>()
    const current = Promise.withResolvers<string | null>()
    classifyBedrockFile.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const initial = resolveBedrockFileType('loose.json')
    clearBedrockFileTypeCache()
    const replacement = resolveBedrockFileType('loose.json')
    old.resolve('geometry')
    expect(await initial).toBeNull()
    const duplicate = resolveBedrockFileType('loose.json')
    expect(classifyBedrockFile).toHaveBeenCalledTimes(2)
    current.resolve('particle')
    expect(await replacement).toBe('particle')
    expect(await duplicate).toBe('particle')
    expect(bedrockFileType('loose.json')).toBe('particle')
  })

  it('classifies a waiting source even when the path-only request failed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      classifyBedrockFile
        .mockRejectedValueOnce(new Error('starting'))
        .mockResolvedValueOnce('geometry')
      const first = resolveBedrockFileType('loose.json')
      const withSource = resolveBedrockFileType('loose.json', '{"minecraft:geometry":[]}')
      expect(await first).toBeNull()
      expect(await withSource).toBe('geometry')
      expect(bedrockFileType('loose.json')).toBe('geometry')
    } finally {
      warn.mockRestore()
    }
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
