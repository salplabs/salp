import { expect, it, vi } from 'vitest'

import { createWorkspaceDocuments } from '../../../test/workspace'
import { captureProjectOperation } from '~/project/projectOperation'
import { createTexture, createTextureSet } from './createTextures'

vi.mock('@salplabs/ide-runtime/browser/shell', async importOriginal => ({
  ...(await importOriginal<object>()),
  formatSource: (await import('../../../test/formatSource')).formatSource
}))

vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  parseJsonc: async (source: string) => JSON.parse(source)
}))

const MER = {
  path: 'RP/textures/blocks/ore.png',
  width: 16,
  height: 16,
  maps: { normal: false, heightmap: false, mer: true, mers: false }
}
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
  const documents = createWorkspaceDocuments()
  const emitAssetChange = vi.fn()
  const notify = vi.fn(async () => undefined)
  const target = {
    operation: captureProjectOperation(() => opened as never, documents)!,
    documents,
    publisher: {
      captureFileChangeNotifications: () => notify,
      emitAssetChange,
      scheduleWatchBuild: vi.fn(),
      fileListChanged: vi.fn()
    }
  }
  return {
    files,
    fs,
    documents,
    emitAssetChange,
    target,
    notify,
    session: opened.session
  }
}

it('writes a texture set as one plan and restores what it wrote when a file fails', async () => {
  const test = harness()
  const write = test.fs.writeBytes.getMockImplementation()!
  test.fs.writeBytes.mockImplementation(async (path: string, bytes: Uint8Array) => {
    if (path.endsWith('.texture_set.json')) throw new Error('Disk full')
    await write(path, bytes)
  })
  await expect(createTextureSet(test.target, MER)).rejects.toThrow('Disk full')
  // The map was written first, then removed again with the failed plan.
  expect(test.fs.writeBytes.mock.calls.map(([path]) => path)).toContain(
    'RP/textures/blocks/ore_mer.tga'
  )
  expect([...test.files.keys()]).toEqual([])
})

it('refuses to replace an existing texture-set output before writing anything', async () => {
  const test = harness({ 'RP/textures/blocks/ore_mer.tga': 'png' })
  await expect(createTextureSet(test.target, MER)).rejects.toThrow(
    'Texture output already exists: RP/textures/blocks/ore_mer.tga'
  )
  expect(test.fs.writeBytes).not.toHaveBeenCalled()
})

it('publishes a created texture set', async () => {
  const test = harness()
  expect(await createTextureSet(test.target, MER)).toBe('RP/textures/blocks/ore.texture_set.json')
  expect([...test.files.keys()].sort()).toEqual([
    'RP/textures/blocks/ore.texture_set.json',
    'RP/textures/blocks/ore_mer.tga'
  ])
  expect(test.emitAssetChange.mock.calls.map(([change]) => change.path).sort()).toEqual([
    'RP/textures/blocks/ore.texture_set.json',
    'RP/textures/blocks/ore_mer.tga'
  ])
})

it('writes no texture set after its activation was disposed', async () => {
  const test = harness()
  let finish!: () => void
  test.fs.exists.mockImplementation(
    () =>
      new Promise<boolean>(resolve => {
        finish = () => resolve(false)
      })
  )
  const pending = createTextureSet(test.target, MER)
  await vi.waitFor(() => expect(test.fs.exists).toHaveBeenCalled())
  await test.documents.dispose()
  finish()
  await expect(pending).rejects.toThrow()
  expect(test.fs.writeBytes).not.toHaveBeenCalled()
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
} satisfies Parameters<typeof createTexture>[1]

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
    await expect(createTexture(test.target, input, 'demo')).rejects.toThrow('Permission denied')
    expect.soft(test.documents.getResource(path)?.snapshot().source).toBeUndefined()
    expect(test.files.size).toBe(1)
  }
)

it('keeps edits made to an open atlas while its texture is being written', async () => {
  const path = 'RP/textures/terrain_texture.json'
  const content = '{"texture_data":{}}'
  const test = harness({ [path]: content })
  test.documents.open({ path, content })
  const atlas = test.documents.getResource(path)!
  const write = test.fs.writeBytes.getMockImplementation()!
  const newer = '{"texture_data":{},"mine":true}'
  test.fs.writeBytes.mockImplementationOnce(async (path, bytes) => {
    await write(path, bytes)
    await atlas.commit(newer)
  })
  await expect(createTexture(test.target, blockTexture, 'demo')).rejects.toThrow()
  expect(atlas.snapshot()).toMatchObject({ source: newer, dirty: true })
  expect([...test.files.keys()]).toEqual([path])
  await atlas.undo()
  expect(atlas.snapshot().source).toBe(content)
})

it('restores the open atlas overlay if publication fails after writing the texture', async () => {
  const path = 'RP/textures/terrain_texture.json'
  const content = '{"texture_data":{}}'
  const test = harness({ [path]: content })
  test.documents.open({ path, content })
  const source = '{"texture_data":{},"mine":true}'
  await test.documents.getResource(path)!.commit(source)
  test.notify.mockRejectedValueOnce(new Error('Language server stopped'))
  await expect(createTexture(test.target, blockTexture, 'demo')).rejects.toThrow()
  expect(test.session.applyChanges).toHaveBeenLastCalledWith([
    { path: 'RP/textures/blocks/ore.tga', kind: 'upsert' },
    { path: 'RP/textures/blocks/ore_normal.tga', kind: 'upsert' },
    { path: 'RP/textures/blocks/ore_mer.tga', kind: 'upsert' },
    { path: 'RP/textures/blocks/ore.texture_set.json', kind: 'upsert' },
    { path, kind: 'overlay', source }
  ])
})

it('starts a new flipbook when its file is missing', async () => {
  const test = harness()
  const input = { ...blockTexture, animated: true, frameCount: 2 }
  await createTexture(test.target, input, 'demo')
  const source = test.documents.getResource('RP/textures/flipbook_textures.json')?.snapshot().source
  expect(JSON.parse(source!)[0].flipbook_texture).toBe('textures/blocks/ore')
  expect(
    test.documents.getResource('RP/textures/flipbook_textures.json')?.observedDisk()
  ).toBeNull()
})

it('indents the files it starts as the project asks, and leaves an existing atlas alone', async () => {
  const atlas = 'RP/textures/terrain_texture.json'
  const source = (test: ReturnType<typeof harness>, path: string) =>
    test.documents.getResource(path)?.snapshot().source

  const fresh = harness()
  await createTexture(fresh.target, blockTexture, 'demo')
  expect(source(fresh, atlas)).toMatch(/^\{\n\t"/)
  expect(decode(fresh.files.get('RP/textures/blocks/ore.texture_set.json'))).toMatch(/^\{\n\t"/)

  const spaces = harness({ 'config.json': '{"salp":{"format":{"indent":3}}}' })
  await createTexture(spaces.target, blockTexture, 'demo')
  expect(source(spaces, atlas)).toMatch(/^\{\n {3}"/)

  const original = '{\n  "texture_data": {}\n}\n'
  const existing = harness({ [atlas]: original })
  await createTexture(existing.target, blockTexture, 'demo')
  expect(source(existing, atlas)).toMatch(/^\{\n {2}"texture_data"/)
  const file = existing.documents.getResource(atlas)!
  expect(file.observedDisk()).toBe(original)
  await file.undo()
  expect(file.snapshot()).toMatchObject({ source: original, dirty: false })
})
