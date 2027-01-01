import { createSignal } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'

import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createIdeDocuments } from './useIdeDocuments'
import { useIdeVoxelCreation } from './useIdeVoxelCreation'

vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  parseJsonc: async (source: string) => JSON.parse(source),
  createMcstructure: async () => new Uint8Array([1]),
  createWorld: async (fs: OpenedProject['fs'], input: { directory: string; name: string }) => {
    const path = `${input.directory}/${input.name}`
    await fs.createDirectory(path)
    await fs.writeText(`${path}/levelname.txt`, input.name)
    return path
  }
}))

function fixture() {
  const bytes = new Map<string, Uint8Array>()
  const first = {
    id: 'world',
    fs: {
      readText: vi.fn(async () => '{"worlds":["worlds/*"]}'),
      exists: vi.fn(async (path: string) => bytes.has(path)),
      writeText: vi.fn(async () => {}),
      writeBytes: vi.fn(async (path: string, content: Uint8Array) => {
        bytes.set(path, content)
      }),
      readBytes: vi.fn(async (path: string) => bytes.get(path) ?? new Uint8Array()),
      list: vi.fn(async () => []),
      remove: vi.fn(async (path: string) => {
        bytes.delete(path)
      }),
      createDirectory: vi.fn(async () => {})
    },
    session: { applyChanges: vi.fn() }
  } as unknown as OpenedProject
  const project = createSignal<OpenedProject | null>(first)
  const onCreated = vi.fn()
  const onError = vi.fn()
  const openStructure = vi.fn()
  const openWorld = vi.fn()
  const documents = createIdeDocuments()
  const editProjectConfig = vi.fn(async (_edit: (source: string, config: unknown) => string) => {})
  const creation = useIdeVoxelCreation({
    project: project[0],
    documents,
    behaviorRoot: () => 'BP',
    worldRoots: () => ['worlds'],
    editProjectConfig,
    refreshProjectContext: vi.fn(),
    refreshWorldRoots: vi.fn(),
    publisher: {
      captureFileChangeNotifications: () => vi.fn(async () => undefined),
      emitAssetChange: vi.fn(),
      scheduleWatchBuild: vi.fn(),
      markProjectIndexDirty: vi.fn()
    },
    onCreated,
    onError,
    openStructure,
    openWorld
  })
  return {
    project,
    first,
    documents,
    editProjectConfig,
    onCreated,
    onError,
    openStructure,
    openWorld,
    creation
  }
}

it('does not publish structure creation after a delayed disk write outlives its project', async () => {
  const f = fixture()
  let complete!: () => void
  vi.mocked(f.first.fs.writeBytes).mockImplementation(
    () =>
      new Promise(resolve => {
        complete = resolve
      })
  )
  const pending = f.creation.createStructure({
    directory: 'BP/structures',
    name: 'test.mcstructure',
    size: { x: 1, y: 1, z: 1 },
    initialBlock: 'minecraft:stone'
  })
  await vi.waitFor(() => expect(complete).toBeTypeOf('function'))
  f.project[1](() => ({ ...f.first }))
  complete()
  expect(await pending).toBe(false)
  expect(f.onCreated).not.toHaveBeenCalled()
  expect(f.openStructure).not.toHaveBeenCalled()
  expect(f.onError).not.toHaveBeenCalled()
})

it('revokes each filesystem effect within composite world creation', async () => {
  const f = fixture()
  let complete!: () => void
  vi.mocked(f.first.fs.createDirectory).mockImplementation(
    () =>
      new Promise(resolve => {
        complete = resolve
      })
  )
  const pending = f.creation.createWorld({ directory: 'worlds', name: 'test', generator: 'void' })
  await vi.waitFor(() => expect(complete).toBeTypeOf('function'))
  await f.documents.dispose()
  complete()
  expect(await pending).toBe(false)
  expect(f.first.fs.writeText).not.toHaveBeenCalled()
  expect(f.onCreated).not.toHaveBeenCalled()
  expect(f.openWorld).not.toHaveBeenCalled()
  expect(f.onError).not.toHaveBeenCalled()
})

it('adds the folder for worlds to the config without going past its open file', async () => {
  const f = fixture()
  vi.mocked(f.first.fs.readText).mockResolvedValue('{}')
  const input = { directory: 'worlds', name: 'test', generator: 'void' } as const
  expect(await f.creation.createWorld(input)).toBe(true)
  const [edit] = f.editProjectConfig.mock.calls[0]!
  expect(JSON.parse(edit('{}', {}))).toEqual({ worlds: ['./worlds/*'] })
  expect(edit('{"worlds":[]}', { worlds: [] })).toBe('{"worlds":[]}')
  expect(f.first.fs.writeText).not.toHaveBeenCalledWith('config.json', expect.anything())

  f.editProjectConfig.mockRejectedValueOnce(new Error('config.json has unsaved changes.'))
  expect(await f.creation.createWorld({ ...input, name: 'other' })).toBe(false)
  expect(f.onError).toHaveBeenCalledWith(
    'Could not create world',
    'config.json has unsaved changes.'
  )
})

it('creates an empty jigsaw structure and opens it in the jigsaw editor', async () => {
  const f = fixture()
  const directory = 'BP/worldgen/structures'
  expect(await f.creation.createJigsaw({ directory, name: 'Not/valid' })).toBe(false)
  expect(f.openStructure).not.toHaveBeenCalled()
  await f.creation.createJigsaw({ directory, name: 'ruined_tower' })
  expect(f.first.fs.writeBytes).toHaveBeenCalledWith(
    `${directory}/ruined_tower.json`,
    new TextEncoder().encode('{}\n')
  )
  expect(f.openStructure).toHaveBeenCalledExactlyOnceWith(
    `${directory}/ruined_tower.json`,
    'preview'
  )
})

it('creates a structure through one authored plan and opens it', async () => {
  const f = fixture()
  const input = {
    directory: 'BP/structures',
    name: 'house.mcstructure',
    size: { x: 1, y: 1, z: 1 },
    initialBlock: 'minecraft:stone'
  }
  const created = await f.creation.createStructure(input)
  expect(f.onError.mock.calls).toEqual([])
  expect(created).toBe(true)
  expect(f.first.fs.writeBytes).toHaveBeenCalledExactlyOnceWith(
    'BP/structures/house.mcstructure',
    new Uint8Array([1])
  )
  expect(f.first.session.applyChanges).toHaveBeenCalledWith([
    { path: 'BP/structures/house.mcstructure', kind: 'upsert' }
  ])
  expect(f.openStructure).toHaveBeenCalledWith('BP/structures/house.mcstructure', 'edit')
})

it('does not replace a structure that is only open in an editor', async () => {
  const f = fixture()
  f.documents.openInBackground({
    path: 'BP/structures/draft.mcstructure',
    content: '',
    dirty: true,
    preview: false
  })
  expect(
    await f.creation.createStructure({
      directory: 'BP/structures',
      name: 'draft.mcstructure',
      size: { x: 1, y: 1, z: 1 },
      initialBlock: 'minecraft:stone'
    })
  ).toBe(false)
  expect(f.first.fs.writeBytes).not.toHaveBeenCalled()
  expect(f.onError).toHaveBeenCalledWith(
    'Could not create structure',
    'A structure already exists at BP/structures/draft.mcstructure.'
  )
})
