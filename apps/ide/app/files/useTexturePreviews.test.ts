import { projectReader } from './projectFileServices'
import { WorkspaceSources } from '@salplabs/ide-core/workspace'
import { imageBytesToPreviewUrl } from '~/shared/image/imageCodec'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { createSignal } from '@solidjs/signals'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useTexturePreviews as createTexturePreviews } from './useTexturePreviews'
const owners: ReturnType<typeof createLifetime>[] = []
function useTexturePreviews(options: Parameters<typeof createTexturePreviews>[0]) {
  const owner = createLifetime()
  owners.push(owner)
  return owner.run(() => createTexturePreviews(options))
}

vi.mock('~/shared/image/imageCodec', () => ({
  imageBytesToPreviewUrl: vi.fn(async (path: string) => `blob:${path}`)
}))

function project(id: string, files: Record<string, number[]>) {
  const opened = {
    id,
    fs: {
      exists: vi.fn(async (path: string) => path in files),
      readBytes: vi.fn(async (path: string) => new Uint8Array(files[path]!))
    }
  }
  return {
    ...opened,
    ...projectReader(opened as never, { sources: new WorkspaceSources() } as never)
  }
}

afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose()
  vi.restoreAllMocks()
})

describe('useTexturePreviews', () => {
  it('resolves png before tga under the resource pack and shares concurrent reads', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const opened = project('a', {
      'resources/textures/blocks/stone.tga': [1],
      'resources/textures/items/gem.png': [2],
      'resources/textures/items/gem.tga': [3]
    })
    const [current, setCurrent] = createSignal<any>(opened)
    const resolve = useTexturePreviews({
      project: current,
      packRoots: createSignal({ resourcePack: 'resources' })[0]
    })
    const stone = resolve('textures/blocks/stone')
    expect(resolve('textures/blocks/stone')).toBe(stone)
    expect(await stone).toBe('blob:resources/textures/blocks/stone.tga')
    expect(await resolve('textures/items/gem')).toBe('blob:resources/textures/items/gem.png')
    expect(await resolve('textures/missing')).toBeNull()
    expect(opened.fs.readBytes).toHaveBeenCalledTimes(2)

    // Switching projects releases the previous previews.
    setCurrent(() => project('b', {}))
    await whenSettled()
    await Promise.resolve()
    expect(revoke).toHaveBeenCalledWith('blob:resources/textures/blocks/stone.tga')
    expect(await resolve('textures/blocks/stone')).toBeNull()
  })

  it('shows unsaved texture edits even before the file exists on disk', async () => {
    const path = 'RP/textures/gem.png'
    const opened = project('a', { [path]: [1] })
    const sources = new WorkspaceSources()
    const reader = projectReader(opened as never, { sources } as never)
    const options = { project: () => reader, packRoots: () => ({ resourcePack: 'RP' }) }
    const resolve = useTexturePreviews(options)
    sources.set(path, new Uint8Array([2]))
    await resolve('textures/gem')
    expect(imageBytesToPreviewUrl).toHaveBeenLastCalledWith(path, new Uint8Array([2]))
    sources.set('RP/textures/new.png', new Uint8Array([3]))
    expect(await resolve('textures/new')).toBe('blob:RP/textures/new.png')
    expect(opened.fs.readBytes).not.toHaveBeenCalled()
  })

  it('finds an image added after the first hover', async () => {
    const files: Record<string, number[]> = {}
    const resolve = useTexturePreviews({
      project: createSignal<any>(project('a', files))[0],
      packRoots: () => ({ resourcePack: 'RP' })
    })
    expect(await resolve('textures/gem')).toBeNull()
    files['RP/textures/gem.png'] = [1]
    expect(await resolve('textures/gem')).toBe('blob:RP/textures/gem.png')
  })

  it('reads replaced image bytes and follows the current pack root', async () => {
    const files = { 'RP/textures/gem.png': [1], 'new/textures/gem.png': [3] }
    const [packRoots, setRoots] = createSignal({ resourcePack: 'RP' })
    const resolve = useTexturePreviews({
      project: createSignal<any>(project('a', files))[0],
      packRoots
    })
    await resolve('textures/gem')
    files['RP/textures/gem.png'] = [2]
    await resolve('textures/gem')
    expect(imageBytesToPreviewUrl).toHaveBeenLastCalledWith(
      'RP/textures/gem.png',
      new Uint8Array([2])
    )
    setRoots({ resourcePack: 'new' })
    await whenSettled()
    expect(await resolve('textures/gem')).toBe('blob:new/textures/gem.png')
  })

  it('returns nothing without a project', async () => {
    const resolve = useTexturePreviews({
      project: () => null,
      packRoots: createSignal({})[0]
    })
    expect(await resolve('textures/a')).toBeNull()
  })

  it('checks candidate existence in parallel while preserving extension priority', async () => {
    let active = 0
    let maxActive = 0
    const files: Record<string, number[]> = {
      'resources/textures/items/ruby.png': [1],
      'resources/textures/items/ruby.tga': [2]
    }
    const opened = {
      id: 'parallel',
      fs: {
        exists: vi.fn(async (path: string) => {
          active++
          maxActive = Math.max(maxActive, active)
          try {
            // Resolve lower-priority .tga before higher-priority .png.
            const wait = path.endsWith('.tga') ? 5 : 20
            await new Promise<void>(resolve => setTimeout(resolve, wait))
            return path in files
          } finally {
            active--
          }
        }),
        readBytes: vi.fn(async (path: string) => new Uint8Array(files[path]!))
      }
    }
    const resolve = useTexturePreviews({
      project: () => opened.fs,
      packRoots: createSignal({ resourcePack: 'resources' })[0]
    })
    expect(await resolve('textures/items/ruby')).toBe('blob:resources/textures/items/ruby.png')
    expect(maxActive).toBeGreaterThan(1)
    expect(opened.fs.readBytes).toHaveBeenCalledTimes(1)
    expect(opened.fs.readBytes).toHaveBeenCalledWith('resources/textures/items/ruby.png')
  })
})
