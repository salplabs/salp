import { createTestProjectWorkspace } from '../../../test/projectWorkspace'

import { expect, it, vi } from 'vitest'

import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { useIdeTextureCreation } from './useIdeTextureCreation'

vi.mock('@salpland/ide-runtime/browser/shell', async importOriginal => ({
  ...(await importOriginal<object>()),
  formatSource: (await import('../../../test/formatSource')).formatSource
}))

vi.mock('@salpland/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salpland/ide-runtime/browser')>()),
  parseJsonc: async (source: string) => JSON.parse(source)
}))

const MER = { normal: false, heightmap: false, mer: true, mers: false }
const decode = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes)

function harness(existing: Record<string, string> = {}) {
  const files = new Map(
    Object.entries(existing).map(([path, text]) => [path, new TextEncoder().encode(text)] as const)
  )
  const fs = {
    list: vi.fn(async () => []),
    exists: vi.fn(async (path: string) => files.has(path)),
    readText: vi.fn(async (path: string) => {
      if (!files.has(path)) throw new DOMException(`${path} was not found.`, 'NotFoundError')
      return decode(files.get(path))
    }),
    readBytes: vi.fn(async (path: string) => files.get(path) ?? new Uint8Array()),
    writeText: vi.fn(),
    writeBytes: vi.fn(async (path: string, bytes: Uint8Array) => {
      files.set(path, new Uint8Array(bytes))
    }),
    createDirectory: vi.fn(async () => {}),
    remove: vi.fn(async (path: string) => {
      files.delete(path)
    })
  }
  const opened = { id: 'test', fs, session: { applyChanges: vi.fn(async () => undefined) } }
  const documents = createIdeDocuments()
  const toast = { add: vi.fn() }
  const openTexture = vi.fn(async () => {})
  const emitAssetChange = vi.fn()
  const creation = useIdeTextureCreation({
    workspace: createTestProjectWorkspace(opened) as never,
    documents,
    publisher: {
      captureFileChangeNotifications: () => vi.fn(async () => undefined),
      emitAssetChange,
      scheduleWatchBuild: vi.fn(),
      markProjectIndexDirty: vi.fn()
    },
    openTexture,
    toast
  })
  return { files, fs, documents, toast, openTexture, emitAssetChange, creation }
}

it('writes a texture set as one plan and restores what it wrote when a file fails', async () => {
  const test = harness()
  const write = test.fs.writeBytes.getMockImplementation()!
  test.fs.writeBytes.mockImplementation(async (path: string, bytes: Uint8Array) => {
    if (path.endsWith('.texture_set.json')) throw new Error('Disk full')
    await write(path, bytes)
  })
  const created = await test.creation.createTextureSetForExistingTexture({
    texturePath: 'RP/textures/blocks/ore.png',
    width: 16,
    height: 16,
    maps: MER
  })
  expect(created).toBe(false)
  // The map was written first, then removed again with the failed plan.
  expect(test.fs.writeBytes.mock.calls.map(([path]) => path)).toContain(
    'RP/textures/blocks/ore_mer.tga'
  )
  expect([...test.files.keys()]).toEqual([])
  expect(test.toast.add).toHaveBeenCalledWith(
    expect.objectContaining({ title: 'Texture-set setup failed' })
  )
  expect(test.openTexture).not.toHaveBeenCalled()
})

it('refuses to replace an existing texture-set output before writing anything', async () => {
  const test = harness({ 'RP/textures/blocks/ore_mer.tga': 'png' })
  expect(
    await test.creation.createTextureSetForExistingTexture({
      texturePath: 'RP/textures/blocks/ore.png',
      width: 16,
      height: 16,
      maps: MER
    })
  ).toBe(false)
  expect(test.fs.writeBytes).not.toHaveBeenCalled()
  expect(test.toast.add).toHaveBeenCalledWith(
    expect.objectContaining({
      description: 'Texture output already exists: RP/textures/blocks/ore_mer.tga'
    })
  )
})

it('publishes a created texture set and opens the texture with it', async () => {
  const test = harness()
  expect(
    await test.creation.createTextureSetForExistingTexture({
      texturePath: 'RP/textures/blocks/ore.png',
      width: 16,
      height: 16,
      maps: MER
    })
  ).toBe(true)
  expect([...test.files.keys()].sort()).toEqual([
    'RP/textures/blocks/ore.texture_set.json',
    'RP/textures/blocks/ore_mer.tga'
  ])
  expect(test.emitAssetChange.mock.calls.map(([change]) => change.path).sort()).toEqual([
    'RP/textures/blocks/ore.texture_set.json',
    'RP/textures/blocks/ore_mer.tga'
  ])
  expect(test.openTexture).toHaveBeenCalledWith('RP/textures/blocks/ore.png', {
    split: false,
    textureSetPath: 'RP/textures/blocks/ore.texture_set.json'
  })
})

it('does not open generated animation text after its activation was disposed', async () => {
  const test = harness()
  let finish!: () => void
  test.fs.exists.mockImplementation(
    () =>
      new Promise<boolean>(resolve => {
        finish = () => resolve(false)
      })
  )
  const open = vi.spyOn(test.documents, 'open')
  const pending = test.creation.createAnimationForExistingTexture({
    texturePath: 'RP/textures/test.png',
    width: 16,
    height: 32,
    frameCount: 2,
    ticksPerFrame: 1
  })
  await vi.waitFor(() => expect(test.fs.exists).toHaveBeenCalled())
  await test.documents.dispose()
  finish()
  await pending
  expect(test.fs.writeBytes).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
})

const blockTexture = {
  target: { directory: 'RP/textures/blocks', mode: 'block', resourceRoot: 'RP' },
  name: 'ore',
  width: 16,
  height: 16,
  extension: 'tga',
  linkJson: true,
  animated: false,
  frameCount: 1,
  ticksPerFrame: 1,
  textureSet: true
} satisfies Parameters<ReturnType<typeof useIdeTextureCreation>['createTexture']>[0]

it.each(['terrain_texture.json', 'flipbook_textures.json'])(
  'does not create a replacement for unreadable %s',
  async name => {
    const path = 'RP/textures/' + name
    const test = harness({ [path]: name === 'terrain_texture.json' ? '{"texture_data":{}}' : '[]' })
    const read = test.fs.readText.getMockImplementation()!
    test.fs.readText.mockImplementation(async file => {
      if (file === path) throw new Error('Permission denied')
      return read(file)
    })
    const input = { ...blockTexture, animated: name === 'flipbook_textures.json', frameCount: 2 }
    const created = await test.creation.createTexture(input, 'demo', 'Demo')
    expect.soft(test.documents.getResource(path)?.snapshot().source).toBeUndefined()
    expect(created).toBe(false)
    expect(test.files.size).toBe(1)
  }
)

it('starts a new flipbook when its file is missing', async () => {
  const test = harness()
  const input = { ...blockTexture, animated: true, frameCount: 2 }
  expect(await test.creation.createTexture(input, 'demo', 'Demo')).toBe(true)
  const source = test.documents.getResource('RP/textures/flipbook_textures.json')?.snapshot().source
  expect(JSON.parse(source!)[0].flipbook_texture).toBe('textures/blocks/ore')
})

it('indents the files it starts as the project asks, and leaves an existing atlas alone', async () => {
  const atlas = 'RP/textures/terrain_texture.json'
  const source = (test: ReturnType<typeof harness>, path: string) =>
    test.documents.getResource(path)?.snapshot().source

  const fresh = harness()
  expect(await fresh.creation.createTexture(blockTexture, 'demo', 'Demo')).toBe(true)
  expect(source(fresh, atlas)).toMatch(/^\{\n\t"/)
  expect(decode(fresh.files.get('RP/textures/blocks/ore.texture_set.json'))).toMatch(/^\{\n\t"/)

  const spaces = harness({ 'config.json': '{"salp":{"format":{"indent":3}}}' })
  expect(await spaces.creation.createTexture(blockTexture, 'demo', 'Demo')).toBe(true)
  expect(source(spaces, atlas)).toMatch(/^\{\n {3}"/)

  const existing = harness({ [atlas]: '{\n  "texture_data": {}\n}\n' })
  expect(await existing.creation.createTexture(blockTexture, 'demo', 'Demo')).toBe(true)
  expect(source(existing, atlas)).toMatch(/^\{\n {2}"texture_data"/)
})
