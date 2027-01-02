import { createSignal, flush } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'

import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createWorkspaceDocuments } from '../../../test/workspace'
import { captureProjectOperation, StaleProjectOperation } from '~/project/projectOperation'
import { createJigsaw, createProjectWorld, createStructure } from './voxelCreation'

vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  parseJsonc: async (source: string) => JSON.parse(source),
  createMcstructure: async () => new Uint8Array([1])
}))
vi.mock('@salplabs/ide-runtime/browser/world-creation', () => ({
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
  const [project, setProject] = createSignal<OpenedProject | null>(first)
  const documents = createWorkspaceDocuments()
  const editProjectConfig = vi.fn(async (_edit: (source: string, config: unknown) => string) => {})
  const emitAssetChange = vi.fn()
  const publisher = {
    captureFileChangeNotifications: () => vi.fn(async () => undefined),
    emitAssetChange,
    scheduleWatchBuild: vi.fn(),
    markProjectIndexDirty: vi.fn()
  }
  const operation = captureProjectOperation(project, documents)!
  return {
    setProject,
    first,
    documents,
    emitAssetChange,
    editProjectConfig,
    target: { operation, documents, publisher },
    createWorld: (input: Parameters<typeof createProjectWorld>[2]) =>
      createProjectWorld(
        operation,
        { publisher, editProjectConfig, worldRoots: () => ['worlds'], refreshWorldRoots: vi.fn() },
        input
      )
  }
}
const structure = {
  directory: 'BP/structures',
  name: 'house.mcstructure',
  size: { x: 1, y: 1, z: 1 },
  initialBlock: 'minecraft:stone'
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
  const pending = createStructure(f.target, structure, 'BP')
  await vi.waitFor(() => expect(complete).toBeTypeOf('function'))
  f.setProject(() => ({ ...f.first }))
  flush()
  complete()
  await expect(pending).rejects.toThrow()
  expect(f.target.operation.isCurrent()).toBe(false)
  expect(f.emitAssetChange).not.toHaveBeenCalled()
})

it('revokes each filesystem effect within composite world creation', async () => {
  const f = fixture()
  const directory = Promise.withResolvers<void>()
  vi.mocked(f.first.fs.createDirectory).mockReturnValueOnce(directory.promise)
  const pending = f.createWorld({ directory: 'worlds', name: 'test', generator: 'void' })
  await vi.waitFor(() => expect(f.first.fs.createDirectory).toHaveBeenCalledWith('worlds/test'))
  const closing = f.documents.dispose()
  directory.resolve()
  await Promise.all([
    expect(pending).rejects.toThrow(StaleProjectOperation),
    expect(closing).rejects.toMatchObject({ errors: [expect.any(StaleProjectOperation)] })
  ])
  expect(f.first.fs.writeText).not.toHaveBeenCalled()
})

it('adds the folder for worlds to the config without going past its open file', async () => {
  const f = fixture()
  vi.mocked(f.first.fs.readText).mockResolvedValue('{}')
  const input = { directory: 'worlds', name: 'test', generator: 'void' } as const
  expect(await f.createWorld(input)).toBe('worlds/test')
  expect(f.first.fs.readText).not.toHaveBeenCalledWith('config.json')
  const [edit] = f.editProjectConfig.mock.calls[0]!
  expect(JSON.parse(edit('{}', {}))).toEqual({ worlds: ['./worlds/*'] })
  expect(edit('{"worlds":[]}', { worlds: [] })).toBe('{"worlds":[]}')
  expect(f.first.fs.writeText).not.toHaveBeenCalledWith('config.json', expect.anything())

  f.editProjectConfig.mockRejectedValueOnce(new Error('config.json has unsaved changes.'))
  await expect(f.createWorld({ ...input, name: 'other' })).rejects.toThrow(
    'config.json has unsaved changes.'
  )
})

it('creates an empty jigsaw structure', async () => {
  const f = fixture()
  const directory = 'BP/worldgen/structures'
  await expect(createJigsaw(f.target, { directory, name: 'Not/valid' })).rejects.toThrow(
    'lowercase'
  )
  const path = `${directory}/ruined_tower.json`
  expect(await createJigsaw(f.target, { directory, name: 'ruined_tower' })).toBe(path)
  expect(f.first.fs.writeBytes).toHaveBeenCalledExactlyOnceWith(
    path,
    new TextEncoder().encode('{}\n')
  )
})

it('creates a structure as one plan', async () => {
  const f = fixture()
  const path = 'BP/structures/house.mcstructure'
  expect(await createStructure(f.target, structure, 'BP')).toBe(path)
  expect(f.first.fs.writeBytes).toHaveBeenCalledExactlyOnceWith(path, new Uint8Array([1]))
  expect(f.first.session.applyChanges).toHaveBeenCalledWith([{ path, kind: 'upsert' }])
})

it('does not replace a structure that is only open in an editor', async () => {
  const f = fixture()
  const path = 'BP/structures/house.mcstructure'
  f.documents.openInBackground({ path, content: '', dirty: true, preview: false })
  await expect(createStructure(f.target, structure, 'BP')).rejects.toThrow(
    `A structure already exists at ${path}.`
  )
  expect(f.first.fs.writeBytes).not.toHaveBeenCalled()
})
