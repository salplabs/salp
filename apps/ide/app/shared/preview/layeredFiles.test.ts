import { describe, expect, it, vi } from 'vitest'
import { vanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { isNotFound } from '~/utils/notFound'

vi.mock('~/shared/vanillaPacks', () => ({ vanillaPacks: { installedRelease: vi.fn() } }))
vi.mock('~/shared/vanillaSource', () => ({ readVanillaFile: vi.fn() }))

const { layeredFiles, releaseFor } = await import('./layeredFiles')

const version = { edition: 'stable' as const, version: '1.26.60.5', revision: 'a'.repeat(40) }
const roots = { behaviorPack: 'packs/BP', resourcePack: 'packs/RP' }
const missing = (path: string) => Object.assign(new Error(`missing ${path}`), { code: 'not-found' })

/** Buffers over project files, as the workspace sources read them. */
function project(buffers: Record<string, number>, files: Record<string, number>) {
  return vi.fn(async (path: string): Promise<Uint8Array> => {
    const value = buffers[path] ?? files[path]
    if (value === undefined) throw missing(path)
    return new Uint8Array([value])
  })
}

describe('layeredFiles', () => {
  it('reads an unsaved buffer, then the project file, then vanilla at the same pack path', async () => {
    const vanilla = vi.fn(async (_version: unknown, path: string) => {
      if (path === 'resource_pack/textures/cow.png' || path === 'resource_pack/textures/pig.png')
        return new Uint8Array([9])
      throw missing(path)
    })
    const files = layeredFiles(
      {
        readBytes: project(
          { 'packs/RP/textures/cow.png': 1 },
          { 'packs/RP/textures/cow.png': 2, 'packs/RP/textures/own.png': 3 }
        ),
        packRoots: () => roots
      },
      async () => version,
      vanilla
    )
    // A buffer wins over both its saved file and vanilla's.
    expect(await files.readBytes!('packs/RP/textures/cow.png')).toEqual(new Uint8Array([1]))
    expect(await files.readBytes!('packs/RP/textures/own.png')).toEqual(new Uint8Array([3]))
    expect(await files.readBytes!('packs/RP/textures/pig.png')).toEqual(new Uint8Array([9]))
    expect(vanilla).toHaveBeenLastCalledWith(version, 'resource_pack/textures/pig.png')
    // Missing everywhere: the project's not-found error.
    await expect(files.readBytes!('packs/RP/textures/none.png')).rejects.toSatisfy(isNotFound)
    // Outside the packs there is nothing to fall back to.
    await expect(files.readBytes!('notes/readme.png')).rejects.toThrow('missing notes/readme.png')
  })

  it('finds an image by stem in another format, project first, as the index does', async () => {
    const vanilla = vi.fn(async (_version: unknown, path: string) => {
      if (path === 'resource_pack/textures/glass.tga') return new Uint8Array([9])
      throw missing(path)
    })
    const files = layeredFiles(
      { readBytes: project({}, { 'RP/textures/stone.tga': 4 }), packRoots: () => ({}) },
      async () => version,
      vanilla
    )
    // Unconfigured roots are the default `RP` folder.
    expect(await files.readBytes!('RP/textures/stone.png')).toEqual(new Uint8Array([4]))
    expect(await files.readBytes!('RP/textures/glass.png')).toEqual(new Uint8Array([9]))
    await expect(files.readBytes!('RP/textures/none.png')).rejects.toSatisfy(isNotFound)
  })

  it('probes other formats at once and answers in extension order', async () => {
    const pending = new Map<string, (value: number | null) => void>()
    const read = vi.fn(
      (path: string) =>
        new Promise<Uint8Array>((resolve, reject) =>
          pending.set(path, value =>
            value === null ? reject(missing(path)) : resolve(new Uint8Array([value]))
          )
        )
    )
    const release = vi.fn(async () => version)
    const vanilla = vi.fn(async (_version: unknown, _path: string) => new Uint8Array([9]))
    const files = layeredFiles({ readBytes: read, packRoots: () => roots }, release, vanilla)
    const result = files.readBytes!('packs/RP/textures/a.png')
    await Promise.resolve()
    // The exact path answers alone.
    expect([...pending.keys()]).toEqual(['packs/RP/textures/a.png'])
    pending.get('packs/RP/textures/a.png')!(null)
    await vi.waitFor(() => expect(pending.size).toBeGreaterThan(2))
    expect(release).toHaveBeenCalledOnce()
    const [first, ...later] = [...pending.keys()].slice(1)
    for (const path of later) pending.get(path)!(2)
    pending.get(first!)!(1)
    expect(await result).toEqual(new Uint8Array([1]))
    expect(vanilla).not.toHaveBeenCalled()
  })

  it('surfaces project read errors other than a missing file', async () => {
    const vanilla = vi.fn(async (_version: unknown, _path: string) => new Uint8Array([9]))
    const files = layeredFiles(
      {
        readBytes: async (_path: string): Promise<Uint8Array> => {
          throw new Error('permission denied')
        },
        packRoots: () => roots
      },
      async () => version,
      vanilla
    )
    await expect(files.readBytes!('packs/RP/textures/cow.png')).rejects.toThrow('permission denied')
    expect(vanilla).not.toHaveBeenCalled()
  })

  it('reads __vanilla__ paths from vanilla directly, and layers only once', async () => {
    const own = project({}, {})
    const vanilla = vi.fn(async (_version: unknown, _path: string) => new Uint8Array([9]))
    const files = layeredFiles(
      { readBytes: own, packRoots: () => roots },
      async () => version,
      vanilla
    )
    expect(layeredFiles(files)).toBe(files)
    const path = vanillaResourcePath(version, 'resource_pack/textures/a.png')
    expect(await files.readBytes!(path)).toEqual(new Uint8Array([9]))
    expect(own).not.toHaveBeenCalled()
    expect(vanilla).toHaveBeenCalledWith(version, 'resource_pack/textures/a.png')
  })

  it('decodes text through the same chain', async () => {
    const files = layeredFiles(
      {
        readText: async (path: string) => {
          throw missing(path)
        },
        packRoots: () => roots
      },
      async () => version,
      async () => new TextEncoder().encode('{"vanilla":true}')
    )
    expect(await files.readText!('packs/BP/entities/cow.json')).toBe('{"vanilla":true}')
  })
})

describe('releaseFor', () => {
  it('answers a vanilla path over its own release, else the selected one', async () => {
    const selected = { ...version, version: '1.21.0' }
    const path = vanillaResourcePath(version, 'resource_pack/entity/cow.entity.json')
    expect(await releaseFor(path, async () => selected)).toEqual(version)
    expect(await releaseFor('packs/RP/entity/cow.entity.json', async () => selected)).toEqual(
      selected
    )
    expect(
      await releaseFor(undefined, async () => {
        throw new Error('offline')
      })
    ).toBeNull()
  })
})
