import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { createWorld } from './worldCreation'

const request = vi.hoisted(() => vi.fn())
vi.mock('./languageOps', () => ({ languageService: () => ({ request }) }))
beforeEach(() => request.mockReset())

function memoryProject() {
  const files = new Map<string, string>()
  const binaryFiles = new Map<string, Uint8Array>()
  const directories = new Set<string>()
  return {
    files,
    binaryFiles,
    directories,
    async writeText(path: string, content: string) {
      files.set(path, content)
    },
    async writeBytes(path: string, bytes: Uint8Array) {
      binaryFiles.set(path, new Uint8Array(bytes))
    },
    async createDirectory(path: string) {
      const parts = path.split('/').filter(Boolean)
      let current = ''
      for (const part of parts) {
        current = current ? `${current}/${part}` : part
        directories.add(current)
      }
    },
    exists: async (path: string) => directories.has(path) || files.has(path)
  }
}

const options = { directory: 'worlds', name: 'sky', generator: 'void' } as const

const generatorTag = [3, 9, 0, ...new TextEncoder().encode('Generator')]
it.each([
  {
    name: 'sky',
    generator: 'void',
    contents: new Uint8Array([10, 0, 0, 0, 232, 0, 0, 0, ...generatorTag, 5, 0, 0, 0])
  },
  {
    name: 'flat',
    generator: 'superflat',
    contents: new Uint8Array([
      ...generatorTag,
      2,
      0,
      0,
      0,
      ...new TextEncoder().encode('FlatWorldLayers')
    ])
  }
] as const)(
  'creates an empty database and preserves the host metadata for $generator',
  async ({ name, generator, contents }) => {
    const project = memoryProject()
    request.mockResolvedValue({ type: 'levelDatCreated', contents })
    const path = `worlds/${name}`
    await expect(createWorld(project, { directory: 'worlds', name, generator })).resolves.toBe(path)
    expect(request).toHaveBeenCalledExactlyOnceWith({
      domain: 'world',
      request: { type: 'createLevelDat', levelName: name, generator }
    })
    expect(project.directories).toEqual(new Set(['worlds', path, `${path}/db`]))
    expect(project.files.get(`${path}/levelname.txt`)).toBe(name)
    expect(project.binaryFiles.get(`${path}/level.dat`)).toEqual(contents)
  }
)

it('can retry with the same name when level metadata creation fails', async () => {
  const project = memoryProject()
  request.mockRejectedValueOnce(new Error('Metadata unavailable'))
  await expect(createWorld(project, options)).rejects.toThrow('Metadata unavailable')
  expect(project.directories.size).toBe(0)
  expect(project.files.size).toBe(0)
  request.mockResolvedValueOnce({ contents: new Uint8Array([1]) })
  await expect(createWorld(project, options)).resolves.toBe('worlds/sky')
})

it('rejects unsafe or duplicate world names', async () => {
  const project = memoryProject()
  request.mockResolvedValue({ contents: new Uint8Array([1]) })
  await expect(createWorld(project, { ...options, name: '../outside' })).rejects.toThrow()
  await createWorld(project, options)
  await expect(createWorld(project, options)).rejects.toThrow(/already exists/)
  expect(request).toHaveBeenCalledOnce()
})

it('does not overwrite a world created while the host prepares level.dat', async () => {
  const project = memoryProject()
  request.mockImplementationOnce(async () => {
    await project.createDirectory('worlds/new')
    await project.writeText('worlds/new/levelname.txt', 'someone else')
    return { contents: new Uint8Array([1]) }
  })
  await expect(createWorld(project, { ...options, name: 'new' })).rejects.toThrow(/already exists/)
  expect(project.files.get('worlds/new/levelname.txt')).toBe('someone else')
  expect(project.binaryFiles.size).toBe(0)
  expect(project.directories.has('worlds/new/db')).toBe(false)
})
