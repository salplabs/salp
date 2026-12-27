import { describe, expect, it } from 'vite-plus/test'
import type { FsEntry, ProjectFileSystem } from './contracts'
import { createWorldLevelDat } from './levelDat'
import { createWorld, createVoidWorld, type WorldGenerator } from './worldCreation'

function containsBytes(bytes: Uint8Array, needle: Uint8Array): boolean {
  return [...bytes].some((_, offset) =>
    needle.every((value, index) => bytes[offset + index] === value)
  )
}

function memoryProject(): ProjectFileSystem & {
  files: Map<string, string>
  binaryFiles: Map<string, Uint8Array>
  directories: Set<string>
} {
  const files = new Map<string, string>()
  const binaryFiles = new Map<string, Uint8Array>()
  const directories = new Set<string>()
  return {
    files,
    binaryFiles,
    directories,
    list: async (path = ''): Promise<FsEntry[]> =>
      [...directories]
        .filter(
          entry =>
            entry.startsWith(path ? `${path}/` : '') &&
            entry.slice(path ? `${path}/`.length : 0).split('/').length === 1
        )
        .map(entry => ({
          name: entry.slice(entry.lastIndexOf('/') + 1),
          path: entry,
          kind: 'directory' as const
        })),
    readText: async path => files.get(path) ?? '',
    readBytes: async path => binaryFiles.get(path) ?? new Uint8Array(),
    writeText: async (path, content) => {
      files.set(path, content)
    },
    writeBytes: async (path, bytes) => {
      binaryFiles.set(path, new Uint8Array(bytes))
    },
    createFile: async (path, content = '') => {
      files.set(path, content)
    },
    createDirectory: async path => {
      const parts = path.split('/').filter(Boolean)
      let current = ''
      for (const part of parts) {
        current = current ? `${current}/${part}` : part
        directories.add(current)
      }
    },
    remove: async () => undefined,
    rename: async () => undefined,
    copy: async () => undefined,
    exists: async path => directories.has(path) || files.has(path)
  }
}

describe('void world creation', () => {
  it('creates an empty database directory and void level metadata', async () => {
    const project = memoryProject()
    const createLevelDat = async (name: string, generator: WorldGenerator) =>
      createWorldLevelDat(name, generator)
    await expect(
      createVoidWorld(project, { directory: 'worlds', name: 'sky' }, createLevelDat)
    ).resolves.toBe('worlds/sky')
    expect(project.directories).toEqual(new Set(['worlds', 'worlds/sky', 'worlds/sky/db']))
    expect(project.files.get('worlds/sky/levelname.txt')).toBe('sky')
    const levelDat = project.binaryFiles.get('worlds/sky/level.dat')
    expect(levelDat?.slice(0, 8)).toEqual(new Uint8Array([10, 0, 0, 0, 232, 0, 0, 0]))
    const generatorTag = new Uint8Array([
      3, 9, 0, 71, 101, 110, 101, 114, 97, 116, 111, 114, 5, 0, 0, 0
    ])
    expect(containsBytes(levelDat!, generatorTag)).toBe(true)
  })

  it('can retry with the same name when level metadata creation fails', async () => {
    const project = memoryProject()
    const options = { directory: 'worlds', name: 'sky' }
    await expect(
      createVoidWorld(project, options, async () => {
        throw new Error('Metadata unavailable')
      })
    ).rejects.toThrow('Metadata unavailable')
    expect(project.directories.size).toBe(0)
    expect(project.files.size).toBe(0)
    await expect(createVoidWorld(project, options, async () => new Uint8Array([1]))).resolves.toBe(
      'worlds/sky'
    )
  })

  it('rejects unsafe or duplicate world names', async () => {
    const project = memoryProject()
    const createLevelDat = async (name: string, generator: WorldGenerator) =>
      createWorldLevelDat(name, generator)
    await expect(
      createVoidWorld(project, { directory: 'worlds', name: '../outside' }, createLevelDat)
    ).rejects.toThrow()
    await createVoidWorld(project, { directory: 'worlds', name: 'sky' }, createLevelDat)
    await expect(
      createVoidWorld(project, { directory: 'worlds', name: 'sky' }, createLevelDat)
    ).rejects.toThrow(/already exists/)
  })

  it('creates a standard superflat world through the metadata factory', async () => {
    const project = memoryProject()
    const createLevelDat = async (name: string, generator: WorldGenerator) =>
      createWorldLevelDat(name, generator)
    await expect(
      createWorld(
        project,
        {
          directory: 'worlds',
          name: 'flat',
          generator: 'superflat'
        },
        createLevelDat
      )
    ).resolves.toBe('worlds/flat')
    const levelDat = project.binaryFiles.get('worlds/flat/level.dat')
    const generatorTag = new Uint8Array([
      3, 9, 0, 71, 101, 110, 101, 114, 97, 116, 111, 114, 2, 0, 0, 0
    ])
    const flatLayersTag = new TextEncoder().encode('FlatWorldLayers')
    expect(containsBytes(levelDat!, generatorTag)).toBe(true)
    expect(containsBytes(levelDat!, flatLayersTag)).toBe(true)
  })
})
