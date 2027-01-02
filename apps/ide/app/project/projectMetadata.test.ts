import { afterEach, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createWorkspaceDocuments } from '../../test/workspace'
import {
  createTexturePaletteStore,
  TEXTURE_PALETTE_FILE
} from '~/workbench/creation/texturePalettes'
import { captureProjectOperation } from './projectOperation'
import { createVersionedJsonFile, projectMetadataIo } from './projectMetadata'

vi.mock('@salplabs/ide-runtime/browser/shell', async importOriginal => ({
  ...(await importOriginal<object>()),
  formatSource: (await import('../../test/formatSource')).formatSource
}))

const workspaces: ReturnType<typeof createWorkspaceDocuments>[] = []
afterEach(async () => {
  await Promise.all(workspaces.splice(0).map(documents => documents.dispose()))
})

function project(files: Record<string, string> = {}) {
  const documents = createWorkspaceDocuments()
  workspaces.push(documents)
  const folders = new Set<string>()
  const fs = {
    exists: vi.fn(async (path: string) => folders.has(path) || path in files),
    createDirectory: vi.fn(async (path: string) => {
      folders.add(path)
    }),
    readText: vi.fn(async (path: string) => {
      if (!(path in files)) throw new DOMException('Missing', 'NotFoundError')
      return files[path]!
    }),
    writeText: vi.fn(async (path: string, source: string) => {
      files[path] = source
    })
  }
  const opened = { id: 'project', fs } as unknown as OpenedProject
  return { operation: captureProjectOperation(() => opened, documents)!, fs, files }
}

it('creates every missing parent folder of a metadata file before writing it', async () => {
  const { operation, fs } = project()
  await projectMetadataIo(operation, 'salp/nested/file.json', 'nested').write('{}')
  expect(fs.createDirectory.mock.calls.map(([path]) => path)).toEqual(['salp', 'salp/nested'])
  expect(fs.writeText).toHaveBeenCalledExactlyOnceWith('salp/nested/file.json', '{}\n')
})

it('saves texture palettes through the project operation, creating salp/', async () => {
  const { operation, fs, files } = project()
  const refresh = vi.fn(async () => {})
  const store = createTexturePaletteStore(
    projectMetadataIo(operation, TEXTURE_PALETTE_FILE, 'texture-palette', refresh),
    () => 'warm'
  )
  await store.create('Warm', ['#ff0000'])
  expect(fs.createDirectory).toHaveBeenCalledExactlyOnceWith('salp')
  expect(JSON.parse(files[TEXTURE_PALETTE_FILE]!)).toEqual({
    version: 1,
    palettes: [{ id: 'warm', name: 'Warm', colors: ['#ff0000'] }]
  })
  expect(refresh).toHaveBeenCalledOnce()
})

it.each([
  [undefined, '\t'],
  ['{"salp":{"format":{"indent":4}}}', '    ']
])('writes metadata with the indent of the project config %s', async (config, indent) => {
  const { operation, files } = project(config ? { 'config.json': config } : {})
  await projectMetadataIo(operation, 'salp/file.json', 'file').write('{"a":1}')
  expect(files['salp/file.json']).toBe(`{\n${indent}"a": 1\n}\n`)
})

it('writes metadata it cannot format as it is', async () => {
  const { operation, files } = project()
  await projectMetadataIo(operation, 'salp/file.json', 'file').write('{"a":')
  expect(files['salp/file.json']).toBe('{"a":')
})

it('reads the last saved metadata before each queued edit, also after a failure', async () => {
  let source = '{"version":1,"values":[1]}'
  const write = vi.fn(async (next: string) => {
    source = next
  })
  const file = createVersionedJsonFile<number>(
    { read: async () => source, write },
    {
      label: 'Numbers',
      key: 'values',
      decode: entries => entries.map(Number)
    }
  )
  write.mockRejectedValueOnce(new Error('busy'))
  const append = (value: number) =>
    file.update(entries => ({ entries: [...entries, value], result: entries }))
  const failed = append(2)
  const first = append(3)
  const second = append(4)
  await expect(failed).rejects.toThrow('busy')
  expect(await first).toEqual([1])
  expect(await second).toEqual([1, 3])
  expect(await file.read()).toEqual([1, 3, 4])
})
