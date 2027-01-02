import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { LinkedLibraryEntry, ProjectCatalogEntry } from './contracts'

type FakeEntry = FakeDirectory | { kind: 'file'; name: string }

type FakeDirectory = {
  kind: 'directory'
  name: string
  children: Map<string, FakeEntry>
  entries: () => AsyncIterableIterator<[string, FakeEntry]>
  getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<FakeDirectory>
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<FakeEntry>
  isSameEntry: (other: FakeDirectory) => Promise<boolean>
  removeEntry: (name: string, options?: { recursive?: boolean }) => Promise<void>
}

const testState = vi.hoisted(() => ({
  metadata: { projects: [] as ProjectCatalogEntry[], libraries: [] as LinkedLibraryEntry[] },
  handles: new Map<string, FakeDirectory>(),
  opfsRoot: null as FakeDirectory | null,
  opfsError: null as Error | null,
  uncloneableHandles: false,
  sessionCalls: [] as unknown[][]
}))

vi.mock('./catalogStore', () => ({
  ensureHandlePermission: vi.fn(async () => 'granted' as const),
  getDirectoryHandle: vi.fn(async (id: string) => testState.handles.get(id) ?? null),
  loadCatalogMeta: vi.fn(async () => structuredClone(testState.metadata)),
  queryHandlePermission: vi.fn(async () => 'granted' as const),
  updateCatalogMeta: vi.fn(
    async (
      update: (metadata: typeof testState.metadata) => void,
      handles: Array<{ id: string; kind: string; handle: FakeDirectory }> = [],
      removedHandleIds: readonly string[] = []
    ) => {
      const metadata = structuredClone(testState.metadata)
      update(metadata)
      testState.metadata = metadata
      for (const id of removedHandleIds) testState.handles.delete(id)
      for (const record of handles) {
        const project = metadata.projects.find(project => project.id === record.id)
        if (
          record.kind === 'library' &&
          metadata.libraries.some(library => library.id === record.id)
        ) {
          testState.handles.set(record.id, record.handle)
        } else if (project && !(project.origin === 'opfs' && testState.uncloneableHandles)) {
          testState.handles.set(record.id, record.handle)
        }
      }
      return structuredClone(metadata)
    }
  )
}))

vi.mock('./webAdapter', () => ({
  openWebProjectSession: vi.fn(async (...args: unknown[]) => {
    testState.sessionCalls.push(args)
    return {
      build: vi.fn(),
      applyChanges: vi.fn(),
      flushCache: vi.fn(),
      setMode: vi.fn(async () => {}),
      configure: vi.fn(async () => {}),
      cancel: vi.fn(),
      dispose: vi.fn(async () => {})
    }
  }),
  scaffoldWebProject: vi.fn(async (handle: FakeDirectory) => {
    handle.children.set('config.json', fakeFile('config.json'))
  }),
  loadScaffoldCatalog: vi.fn(async () => ({
    packTypes: [],
    targetVersions: ['1.26.50', '1.26.60'],
    currentStable: '1.26.50',
    experimentalGameplay: [],
    individualFiles: []
  }))
}))

vi.mock('./languageOps', () => ({
  languageImportMcaddon: vi.fn(async (handle: FakeDirectory) => {
    handle.children.set('config.json', fakeFile('config.json'))
    return ['config.json']
  }),
  languageService: vi.fn((handle: FakeDirectory) => ({
    request: vi.fn(async ({ request }: { request: { type: string } }) => {
      if (request.type === 'adoptPacks') {
        handle.children.set('config.json', fakeFile('config.json'))
      }
      return { type: 'paths', paths: ['Ruby BP'] }
    })
  }))
}))

import {
  listWebCatalog,
  checkWebCatalogProject,
  takeWebStartup,
  beginWebStartup
} from './webCatalog'
import {
  createLibraryProject,
  createOpfsProject,
  importArchiveProject,
  linkProjectsLibrary,
  openCatalogProject,
  chooseProjectFolder,
  openDirectFolder,
  renameCatalogProject,
  removeCatalogProject,
  setCatalogProjectFavorite,
  unlinkProjectsLibrary
} from './webProjectHub'
import {
  ensureHandlePermission,
  getDirectoryHandle,
  loadCatalogMeta,
  queryHandlePermission,
  updateCatalogMeta
} from './catalogStore'
import { languageImportMcaddon } from './languageOps'
import { openWebProjectSession, scaffoldWebProject } from './webAdapter'

function fakeFile(name: string): FakeEntry {
  return { kind: 'file', name }
}

function fakeDirectory(name: string, entries: Record<string, FakeEntry> = {}): FakeDirectory {
  const children = new Map(Object.entries(entries))
  return {
    kind: 'directory',
    name,
    children,
    async *entries() {
      yield* children.entries()
    },
    async getDirectoryHandle(childName, options) {
      const existing = children.get(childName)
      if (existing?.kind === 'directory') {
        return existing
      }
      if (options?.create) {
        const created = fakeDirectory(childName)
        children.set(childName, created)
        return created
      }
      throw new DOMException(`Directory not found: ${childName}`, 'NotFoundError')
    },
    async getFileHandle(childName, options) {
      const existing = children.get(childName)
      if (existing?.kind === 'file') {
        return existing
      }
      if (options?.create) {
        const created = fakeFile(childName)
        children.set(childName, created)
        return created
      }
      throw new DOMException(`File not found: ${childName}`, 'NotFoundError')
    },
    async isSameEntry(other) {
      return this === other
    },
    async removeEntry(childName) {
      children.delete(childName)
    }
  }
}

function opfsRoot(...projects: FakeDirectory[]): FakeDirectory {
  return fakeDirectory('', {
    projects: fakeDirectory(
      'projects',
      Object.fromEntries(projects.map(project => [project.name, project]))
    )
  })
}

function catalogEntry(overrides: Partial<ProjectCatalogEntry> = {}): ProjectCatalogEntry {
  return {
    id: 'existing',
    name: 'Existing',
    origin: 'opfs',
    locationKey: 'opfs:projects/existing',
    lastOpenedAt: 10,
    createdAt: 10,
    permission: 'missing',
    valid: false,
    error: 'Handle missing',
    ...overrides
  }
}

function setBrowserStorage(): void {
  vi.stubGlobal('navigator', {
    locks: navigator.locks,
    storage: {
      getDirectory: async () => {
        if (testState.opfsError) {
          throw testState.opfsError
        }
        return testState.opfsRoot
      }
    }
  })
}

beforeEach(() => {
  testState.metadata = { projects: [], libraries: [] }
  testState.handles.clear()
  testState.opfsRoot = null
  testState.opfsError = null
  testState.uncloneableHandles = false
  testState.sessionCalls = []
  setBrowserStorage()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('opens a folder of packs once its setup is confirmed, and leaves it alone otherwise', async () => {
  const folder = fakeDirectory('Ruby', { 'Ruby BP': fakeDirectory('Ruby BP') })
  const open = async (create: boolean) =>
    openDirectFolder(
      await chooseProjectFolder(folder as unknown as FileSystemDirectoryHandle, async setup => {
        expect(setup).toEqual({ name: 'Ruby', packs: ['Ruby BP'] })
        return create
      })
    )
  await expect(open(false)).rejects.toMatchObject({ name: 'AbortError' })
  expect([...folder.children.keys()]).toEqual(['Ruby BP'])
  expect(await open(true)).toMatchObject({ name: 'Ruby' })
})

it('leaves a folder unchanged if its selection expires during confirmation', async () => {
  const folder = fakeDirectory('Ruby', { 'Ruby BP': fakeDirectory('Ruby BP') })
  const selection = new AbortController()
  const opening = chooseProjectFolder(
    folder as unknown as FileSystemDirectoryHandle,
    async () => {
      selection.abort()
      return true
    },
    selection.signal
  )
  await expect(opening).rejects.toMatchObject({ name: 'AbortError' })
  expect(folder.children.has('config.json')).toBe(false)
})

describe('OPFS project discovery', () => {
  it.each(['unavailable', 'rediscovered', 'missing'])(
    'only forgets a confirmed missing OPFS project (%s)',
    async status => {
      testState.uncloneableHandles = true
      const entry = catalogEntry({ name: 'Custom', favorite: true })
      testState.metadata.projects = [entry]
      const directory = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
      testState.opfsRoot = status === 'missing' ? opfsRoot() : opfsRoot(directory)
      if (status === 'unavailable') testState.opfsError = new Error('OPFS unavailable')
      const removal = removeCatalogProject(entry.id, false)
      if (status === 'missing') await removal
      else await expect(removal).rejects.toThrow()
      testState.opfsError = null
      const catalog = await listWebCatalog()
      if (status === 'missing') expect(catalog.projects).toEqual([])
      else
        expect(catalog.projects).toMatchObject([{ id: entry.id, name: 'Custom', favorite: true }])
    }
  )

  it('never opens or deletes a folder by handle without a valid OPFS location', async () => {
    const folder = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
    testState.opfsRoot = opfsRoot(folder)
    const entry = catalogEntry({ locationKey: 'opfs:existing' })
    testState.metadata.projects = [entry]
    testState.handles.set(entry.id, folder)
    await expect(removeCatalogProject(entry.id, true)).rejects.toThrow('Cannot verify')
    expect((await checkWebCatalogProject(entry)).entry.valid).toBe(false)
    const projects = await testState.opfsRoot.getDirectoryHandle('projects')
    expect(projects.children.get('existing')).toBe(folder)
  })

  it('still reads a saved handle if access to the OPFS root fails temporarily', async () => {
    const entry = catalogEntry()
    testState.metadata.projects = [entry]
    testState.handles.set(
      entry.id,
      fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
    )
    testState.opfsError = new Error('Temporarily unavailable')
    expect(await checkWebCatalogProject(entry)).toMatchObject({
      entry: { permission: 'granted', valid: true }
    })
    await expect(removeCatalogProject(entry.id, false)).rejects.toThrow('Temporarily unavailable')
  })

  it('can forget a deleted folder after a catalog write leaves a stale handle', async () => {
    const project = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
    testState.opfsRoot = opfsRoot(project)
    const entry = catalogEntry({ permission: 'granted', valid: true })
    testState.metadata.projects = [entry]
    testState.handles.set(entry.id, project)
    vi.mocked(updateCatalogMeta).mockRejectedValueOnce(new Error('Storage full'))
    await expect(removeCatalogProject(entry.id, true)).rejects.toThrow('Storage full')
    expect(testState.handles.get(entry.id)).toBe(project)
    project.children.clear()
    expect((await listWebCatalog()).projects).toMatchObject([
      { id: entry.id, permission: 'missing', valid: false }
    ])
    expect(await checkWebCatalogProject(entry)).toMatchObject({
      entry: { permission: 'missing' },
      handle: null
    })
    await removeCatalogProject(entry.id, false)
    expect(testState.handles.size).toBe(0)
    expect(testState.metadata.projects).toEqual([])
    expect((await createOpfsProject('existing')).id).not.toBe(entry.id)
  })

  it('keeps the catalog entry and handle when deletion fails', async () => {
    const project = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
    testState.opfsRoot = opfsRoot(project)
    const projects = await testState.opfsRoot.getDirectoryHandle('projects')
    const failure = new DOMException('File is open', 'NoModificationAllowedError')
    vi.spyOn(projects, 'removeEntry').mockRejectedValue(failure)
    const entry = catalogEntry({ favorite: true })
    testState.metadata.projects = [entry]
    testState.handles.set(entry.id, project)

    await expect(removeCatalogProject(entry.id, true)).rejects.toBe(failure)
    expect(testState.metadata.projects).toEqual([entry])
    expect(testState.handles.get(entry.id)).toBe(project)
    expect(projects.children.get(project.name)).toBe(project)
  })

  it('reports the reason a config cannot be checked', async () => {
    const project = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
    testState.opfsRoot = opfsRoot(project)
    vi.spyOn(project, 'getFileHandle').mockRejectedValue(
      new DOMException('Access revoked', 'NotAllowedError')
    )
    testState.metadata.projects = [catalogEntry()]
    expect(await checkWebCatalogProject(testState.metadata.projects[0]!)).toMatchObject({
      entry: { permission: 'unknown', error: 'Access revoked' },
      handle: null
    })
  })

  it.each([true, false])(
    'links one folder once across simultaneous requests (locks: %s)',
    async locks => {
      if (!locks) vi.stubGlobal('navigator', { storage: navigator.storage })
      const project = fakeDirectory('demo', { 'config.json': fakeFile('config.json') })
      const root = fakeDirectory('work', { projects: fakeDirectory('projects', { demo: project }) })
      const link = () => linkProjectsLibrary(root as unknown as FileSystemDirectoryHandle)
      await Promise.all([link(), link()])
      const catalog = await listWebCatalog()
      expect(catalog.libraries).toHaveLength(1)
      expect(catalog.projects).toHaveLength(1)
    }
  )

  it('does not duplicate a library on an inconclusive identity check', async () => {
    const demo = fakeDirectory('demo', { 'config.json': fakeFile('config.json') })
    const root = fakeDirectory('work', { projects: fakeDirectory('projects', { demo }) })
    const link = () => linkProjectsLibrary(root as unknown as FileSystemDirectoryHandle)
    const first = await link()
    const original = (await listWebCatalog()).projects[0]!
    vi.spyOn(root, 'isSameEntry').mockRejectedValueOnce(
      new DOMException('Unavailable', 'UnknownError')
    )
    await expect(link()).rejects.toThrow('Unavailable')
    expect((await link()).id).toBe(first.id)
    const catalog = await listWebCatalog()
    expect(catalog.libraries).toHaveLength(1)
    expect(catalog.projects.map(project => project.id)).toEqual([original.id])
  })

  it.each(['library', 'direct'])(
    'finds a known %s folder after an inconclusive comparison',
    async kind => {
      const folder = (name: string) =>
        fakeDirectory(name, { 'config.json': fakeFile('config.json') })
      const open = (directory: FakeDirectory) => {
        const handle = directory as unknown as FileSystemDirectoryHandle
        return kind === 'library' ? linkProjectsLibrary(handle) : openDirectFolder(handle)
      }
      const a = folder('A')
      const b = folder('B')
      const first = await open(a)
      await open(b)
      vi.spyOn(b, 'isSameEntry').mockRejectedValue(new DOMException('Unavailable', 'UnknownError'))
      expect((await open(a)).id).toBe(first.id)
    }
  )

  it('creates a project even when a different library has an unreadable project', async () => {
    const demo = fakeDirectory('demo', { 'config.json': fakeFile('config.json') })
    const root = fakeDirectory('B', { projects: fakeDirectory('projects', { demo }) })
    await linkProjectsLibrary(root as unknown as FileSystemDirectoryHandle)
    const { id } = await linkProjectsLibrary(
      fakeDirectory('A') as unknown as FileSystemDirectoryHandle
    )
    await listWebCatalog()
    vi.spyOn(demo, 'isSameEntry').mockRejectedValue(new DOMException('Unavailable', 'UnknownError'))
    expect(await createLibraryProject(id, 'demo')).toMatchObject({ libraryId: id })
  })

  it('does not publish a project if its library was unlinked during scaffolding', async () => {
    const root = fakeDirectory('work')
    const { id } = await linkProjectsLibrary(root as unknown as FileSystemDirectoryHandle)
    vi.mocked(scaffoldWebProject).mockImplementationOnce(async handle => {
      const project = handle as unknown as FakeDirectory
      project.children.set('config.json', fakeFile('config.json'))
      await unlinkProjectsLibrary(id)
      return { namespace: 'demo', packTypes: [] }
    })
    await expect(createLibraryProject(id, 'demo')).rejects.toThrow()
    expect(testState.metadata.projects).toEqual([])
    expect(testState.handles.size).toBe(0)
    const projects = await root.getDirectoryHandle('projects')
    expect(projects.children.has('demo')).toBe(true)
  })

  it('does not rediscover a partial OPFS project after recursive cleanup fails', async () => {
    testState.opfsRoot = opfsRoot()
    const projects = await testState.opfsRoot.getDirectoryHandle('projects')
    vi.spyOn(projects, 'removeEntry').mockRejectedValue(new Error('File still open'))
    vi.mocked(scaffoldWebProject).mockImplementationOnce(async handle => {
      const project = handle as unknown as FakeDirectory
      project.children.set('config.json', fakeFile('config.json'))
      throw new Error('Scaffold failed')
    })
    await expect(createOpfsProject('unfinished')).rejects.toThrow('Scaffold failed')
    expect(projects.children.has('unfinished')).toBe(true)
    expect((await listWebCatalog()).projects).toEqual([])
    expect(testState.handles.size).toBe(0)
  })

  it('does not leave an orphaned library handle after a failed catalog write', async () => {
    const root = fakeDirectory('work') as unknown as FileSystemDirectoryHandle
    vi.mocked(updateCatalogMeta).mockRejectedValueOnce(new Error('Storage full'))
    await expect(linkProjectsLibrary(root)).rejects.toThrow('Storage full')
    expect(testState.handles.size).toBe(0)
  })

  it.each([true, false])(
    'does not publish a relink without its handle when another tab unlinks (locks: %s)',
    async locks => {
      if (!locks) vi.stubGlobal('navigator', { storage: navigator.storage })
      const root = fakeDirectory('work') as unknown as FileSystemDirectoryHandle
      const { id } = await linkProjectsLibrary(root)
      const update = vi.mocked(updateCatalogMeta).getMockImplementation()!
      vi.mocked(updateCatalogMeta).mockImplementationOnce(async (...args) => {
        await unlinkProjectsLibrary(id)
        return update(...args)
      })
      const relinked = await linkProjectsLibrary(root)
      const { libraries } = await listWebCatalog()
      expect(libraries).toEqual([{ ...relinked, permission: 'granted' }])
      expect(testState.handles.get(relinked.id)).toBe(root)
      expect(relinked.id).not.toBe(id)
    }
  )

  it('retains the first discovered handle if a linked project permission query fails', async () => {
    const demo = fakeDirectory('demo', { 'config.json': fakeFile('config.json') })
    const root = fakeDirectory('work', { projects: fakeDirectory('projects', { demo }) })
    await linkProjectsLibrary(root as unknown as FileSystemDirectoryHandle)
    vi.mocked(queryHandlePermission)
      .mockResolvedValueOnce('granted')
      .mockRejectedValueOnce(new Error('Interrupted'))
    const { projects } = await listWebCatalog()
    expect(projects[0]?.permission).toBe('unknown')
    await expect(openCatalogProject(projects[0]!.id)).resolves.toMatchObject({ name: 'demo' })
  })

  it('keeps distinct same-named libraries and reuses an existing link and its projects', async () => {
    const library = (name: string) =>
      fakeDirectory('work', {
        projects: fakeDirectory('projects', {
          [name]: fakeDirectory(name, { 'config.json': fakeFile('config.json') })
        })
      }) as unknown as FileSystemDirectoryHandle
    const a = library('A')
    const first = await linkProjectsLibrary(a)
    const original = (await listWebCatalog()).projects[0]!
    const second = await linkProjectsLibrary(library('B'))
    expect.soft(second.locationKey).not.toBe(first.locationKey)
    expect.soft(second.name).not.toBe(first.name)
    expect.soft((await linkProjectsLibrary(a)).name).toBe(first.name)
    expect.soft((await listWebCatalog()).libraries).toHaveLength(2)
    expect.soft((await linkProjectsLibrary(a)).id).toBe(first.id)
    const catalog = await listWebCatalog()
    expect(catalog.projects).toHaveLength(2)
    expect(catalog.projects.find(project => project.name === 'A')?.id).toBe(original.id)
    await unlinkProjectsLibrary(first.id)
    expect((await listWebCatalog()).projects.map(project => project.name)).toEqual(['B'])
  })

  it('discovers a project without catalog metadata and makes it reopenable', async () => {
    const project = fakeDirectory('demo', { 'config.json': fakeFile('config.json') })
    testState.opfsRoot = opfsRoot(project)

    const catalog = await listWebCatalog()
    expect(catalog.projects).toHaveLength(1)
    expect(catalog.projects[0]).toMatchObject({
      name: 'demo',
      origin: 'opfs',
      locationKey: 'opfs:projects/demo',
      permission: 'granted',
      valid: true
    })

    const id = catalog.projects[0]!.id
    expect(testState.handles.get(id)).toBe(project)

    await openCatalogProject(id)
    expect(testState.sessionCalls[0]?.[0]).toBe(project)
  })

  it('only checks OPFS handles whose current location matches', async () => {
    testState.opfsRoot = opfsRoot()
    // A scan can discover the new directory between scaffolding and opening.
    vi.mocked(scaffoldWebProject).mockImplementationOnce(async handle => {
      const same = handle as unknown as FakeDirectory
      same.children.set('config.json', fakeFile('config.json'))
      testState.metadata.projects = [
        catalogEntry({ id: 'other', name: 'created' }),
        catalogEntry({ id: 'legacy', locationKey: 'opfs:legacy' }),
        catalogEntry({ id: 'same', locationKey: 'opfs:projects/created', favorite: true })
      ]
      testState.handles.set('same', same)
      return { namespace: 'created', packTypes: [] }
    })
    const opened = await createOpfsProject('created')
    expect(opened.id).toBe('same')
    expect(vi.mocked(getDirectoryHandle).mock.calls).toEqual([['same']])
    expect(testState.metadata.projects.find(p => p.id === opened.id)?.favorite).toBe(true)
  })

  it('creates and reopens an OPFS project when handles cannot be cloned', async () => {
    testState.opfsRoot = opfsRoot()
    testState.uncloneableHandles = true

    const opened = await createOpfsProject('created')
    expect(opened.origin).toBe('opfs')
    expect(testState.metadata.projects).toContainEqual(
      expect.objectContaining({
        id: opened.id,
        locationKey: 'opfs:projects/created'
      })
    )

    const catalog = await listWebCatalog()
    expect(catalog.projects).toHaveLength(1)
    expect(catalog.projects[0]!.id).toBe(opened.id)

    await openCatalogProject(opened.id)
    expect(testState.sessionCalls.at(-1)?.[0]).toBe(
      testState.opfsRoot!.children.get('projects')!.kind === 'directory'
        ? (testState.opfsRoot!.children.get('projects') as FakeDirectory).children.get('created')
        : undefined
    )
  })

  it.each([false, true])(
    'reserves a deleted path until the catalog removal commits (uncloneable: %s)',
    async uncloneable => {
      testState.uncloneableHandles = uncloneable
      testState.opfsRoot = opfsRoot()
      const { id } = await createOpfsProject('Example')
      await renameCatalogProject(id, 'Favorite')
      vi.mocked(updateCatalogMeta).mockRejectedValueOnce(new Error('transaction aborted'))
      await expect(removeCatalogProject(id, true)).rejects.toThrow('transaction aborted')
      await expect(createOpfsProject('Example')).rejects.toThrow('already exists')
      const imported = await importArchiveProject('Example.zip', new Uint8Array())
      expect(imported.locationKey).toBe('opfs:projects/Example (2)')
      expect(testState.metadata.projects.find(entry => entry.id === id)?.name).toBe('Favorite')
    }
  )

  it.each(['UnknownError', 'SecurityError'])(
    'says that a private window stores no files (%s)',
    async name => {
      testState.opfsError = new DOMException('The operation failed for an unknown reason', name)
      await expect(createOpfsProject('Example')).rejects.toThrow('open Salp in a normal window')
      expect((await listWebCatalog()).projects).toEqual([])
    }
  )

  it('reserves the project directory for only one concurrent creation', async () => {
    testState.opfsRoot = opfsRoot()
    const attempts = await Promise.allSettled([
      createOpfsProject('Example'),
      createOpfsProject('Example')
    ])
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(attempts.find(result => result.status === 'rejected')?.reason.message).toContain(
      'already exists'
    )
    expect(scaffoldWebProject).toHaveBeenCalledTimes(1)
  })

  it.each(['create', 'import'])('releases the name after a scan during a failed %s', async mode => {
    testState.opfsRoot = opfsRoot()
    vi.mocked(openWebProjectSession).mockImplementationOnce(async () => {
      expect((await listWebCatalog()).projects).toEqual([])
      throw new Error('Session failed')
    })
    await expect(
      mode === 'create'
        ? createOpfsProject('Example')
        : importArchiveProject('Example', new Uint8Array())
    ).rejects.toThrow('Session failed')
    expect(await createOpfsProject('Example')).toMatchObject({ name: 'Example' })
  })

  it.each(['create', 'import'])('does not publish a late scan of a failed %s', async mode => {
    testState.opfsRoot = opfsRoot()
    await linkProjectsLibrary(fakeDirectory('work') as unknown as FileSystemDirectoryHandle)
    const started = Promise.withResolvers<void>()
    const permission = Promise.withResolvers<PermissionState>()
    vi.mocked(queryHandlePermission).mockImplementationOnce(() => {
      started.resolve()
      return permission.promise
    })
    let scan: ReturnType<typeof listWebCatalog> | undefined
    vi.mocked(openWebProjectSession).mockImplementationOnce(async () => {
      scan = listWebCatalog()
      await started.promise
      throw new Error('Session failed')
    })
    await expect(
      mode === 'create'
        ? createOpfsProject('Example')
        : importArchiveProject('Example', new Uint8Array())
    ).rejects.toThrow('Session failed')
    permission.resolve('granted')
    await scan
    expect(await createOpfsProject('Example')).toMatchObject({ name: 'Example' })
  })

  it('still publishes healthy projects if a folder identity check fails', async () => {
    const bad = fakeDirectory('bad', { 'config.json': fakeFile('config.json') })
    const good = fakeDirectory('good', { 'config.json': fakeFile('config.json') })
    testState.opfsRoot = opfsRoot(bad, good)
    vi.spyOn(bad, 'isSameEntry').mockRejectedValue(new DOMException('Unavailable', 'UnknownError'))
    const { projects } = await listWebCatalog()
    expect(projects.some(project => project.name === 'good')).toBe(true)
  })

  it('discards an unpublished handle even if removing imported files fails', async () => {
    testState.opfsRoot = opfsRoot()
    const projects = await testState.opfsRoot.getDirectoryHandle('projects')
    vi.spyOn(projects, 'removeEntry').mockRejectedValue(new Error('File still open'))
    // Let the setup reservation commit, then fail publication.
    vi.mocked(updateCatalogMeta)
      .mockImplementationOnce(vi.mocked(updateCatalogMeta).getMockImplementation()!)
      .mockRejectedValueOnce(new Error('Storage full'))
    await expect(importArchiveProject('Example', new Uint8Array())).rejects.toThrow('Storage full')
    expect(testState.handles.size).toBe(0)
  })

  it('removes a half-made OPFS project so its name stays free', async () => {
    testState.opfsRoot = opfsRoot()
    vi.mocked(scaffoldWebProject).mockRejectedValueOnce(
      new DOMException('The object can not be cloned.', 'DataCloneError')
    )

    await expect(createOpfsProject('created')).rejects.toThrow('The object can not be cloned.')
    const projects = testState.opfsRoot.children.get('projects') as FakeDirectory
    expect(projects.children.has('created')).toBe(false)
    expect(testState.metadata.projects).toEqual([])

    const opened = await createOpfsProject('created')
    expect(opened.origin).toBe('opfs')
  })

  it('reuses existing metadata and does not duplicate a discovered project', async () => {
    testState.metadata = {
      projects: [
        catalogEntry({
          id: 'stable-id',
          name: 'Custom display name',
          locationKey: 'opfs:projects/demo'
        })
      ],
      libraries: []
    }
    const project = fakeDirectory('demo', { 'config.json': fakeFile('config.json') })
    testState.opfsRoot = opfsRoot(project)

    const catalog = await listWebCatalog()
    expect(catalog.projects).toHaveLength(1)
    expect(catalog.projects[0]).toMatchObject({
      id: 'stable-id',
      name: 'Custom display name',
      permission: 'granted',
      valid: true
    })
    expect(testState.handles.get('stable-id')).toBe(project)
  })

  it('ignores files and directories without config.json', async () => {
    const valid = fakeDirectory('valid', { 'config.json': fakeFile('config.json') })
    const missingConfig = fakeDirectory('missing-config', { 'README.md': fakeFile('README.md') })
    testState.opfsRoot = fakeDirectory('', {
      projects: fakeDirectory('projects', {
        notes: fakeFile('notes'),
        valid,
        missingConfig
      })
    })

    const catalog = await listWebCatalog()
    expect(catalog.projects.map(project => project.name)).toEqual(['valid'])
  })

  it('preserves stale entries while adding newly discovered projects', async () => {
    testState.metadata = {
      projects: [catalogEntry()],
      libraries: []
    }
    const recovered = fakeDirectory('new-project', { 'config.json': fakeFile('config.json') })
    testState.opfsRoot = opfsRoot(recovered)

    const catalog = await listWebCatalog()
    expect(catalog.projects).toHaveLength(2)
    expect(catalog.projects.find(project => project.id === 'existing')).toMatchObject({
      permission: 'missing',
      valid: false
    })
    expect(catalog.projects.find(project => project.name === 'new-project')).toMatchObject({
      permission: 'granted',
      valid: true
    })
  })

  it('keeps non-OPFS catalog entries available when OPFS is unavailable', async () => {
    const direct = fakeDirectory('direct', { 'config.json': fakeFile('config.json') })
    testState.metadata = {
      projects: [
        catalogEntry({
          id: 'direct-id',
          name: 'Direct',
          origin: 'fsa-direct',
          locationKey: 'fsa:direct'
        })
      ],
      libraries: []
    }
    testState.handles.set('direct-id', direct)
    testState.opfsError = new Error('OPFS unavailable')

    const catalog = await listWebCatalog()
    expect(catalog.projects).toHaveLength(1)
    expect(catalog.projects[0]).toMatchObject({
      id: 'direct-id',
      origin: 'fsa-direct',
      valid: true
    })
  })

  it('discovers existing projects inside a linked project folder', async () => {
    const project = fakeDirectory('linked-demo', { 'config.json': fakeFile('config.json') })
    const library = fakeDirectory('library-root', {
      projects: fakeDirectory('projects', { 'linked-demo': project })
    })
    testState.metadata = {
      projects: [],
      libraries: [
        {
          id: 'library-id',
          name: 'Library root',
          locationKey: 'library:Library root',
          createdAt: 20,
          lastUsedAt: 30,
          permission: 'granted'
        }
      ]
    }
    testState.handles.set('library-id', library)

    const catalog = await listWebCatalog()

    expect(catalog.projects).toHaveLength(1)
    expect(catalog.projects[0]).toMatchObject({
      name: 'linked-demo',
      origin: 'fsa-library',
      libraryId: 'library-id',
      locationKey: 'library:library-id/projects/linked-demo',
      permission: 'granted',
      valid: true
    })
    expect(testState.handles.get(catalog.projects[0]!.id)).toBe(project)
  })

  it('keeps linked projects when their config lookup fails during a scan', async () => {
    const project = fakeDirectory('demo', { 'config.json': fakeFile('config.json') })
    const root = fakeDirectory('work', { projects: fakeDirectory('projects', { demo: project }) })
    await linkProjectsLibrary(root as unknown as FileSystemDirectoryHandle)
    const original = (await listWebCatalog()).projects[0]!
    vi.spyOn(project, 'getFileHandle').mockRejectedValue(
      new DOMException('Access revoked', 'NotAllowedError')
    )
    const catalog = await listWebCatalog()
    expect(catalog.projects).toMatchObject([
      { id: original.id, permission: 'unknown', error: 'Access revoked' }
    ])
  })

  it.each([false, true])(
    'refuses to delete an OPFS folder that replaced a saved handle (scan: %s)',
    async scan => {
      const original = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
      const replacement = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
      testState.opfsRoot = opfsRoot(replacement)
      const entry = catalogEntry()
      testState.metadata.projects = [entry]
      testState.handles.set(entry.id, original)
      if (scan) await listWebCatalog()
      await expect(removeCatalogProject(entry.id, true)).rejects.toThrow()
      expect(testState.metadata.projects).toMatchObject([{ id: entry.id, name: entry.name }])
      const projects = await testState.opfsRoot.getDirectoryHandle('projects')
      expect(projects.children.get('existing')).toBe(replacement)
    }
  )

  it('keeps the identity of a linked project across scans before deleting', async () => {
    const project = () => fakeDirectory('demo', { 'config.json': fakeFile('config.json') })
    const projects = fakeDirectory('projects', { demo: project() })
    await linkProjectsLibrary(
      fakeDirectory('work', { projects }) as unknown as FileSystemDirectoryHandle
    )
    const { id } = (await listWebCatalog()).projects[0]!
    const replacement = project()
    projects.children.set('demo', replacement)
    await listWebCatalog()
    await expect(removeCatalogProject(id, true)).rejects.toThrow()
    expect(projects.children.get('demo')).toBe(replacement)
  })

  it.each([false, true])(
    'removes a project just once across tabs (uncloneable: %s)',
    async uncloneable => {
      testState.uncloneableHandles = uncloneable
      testState.opfsRoot = opfsRoot()
      const { id } = await createOpfsProject('Example')
      const projects = await testState.opfsRoot.getDirectoryHandle('projects')
      const remove = vi.spyOn(projects, 'removeEntry')
      await Promise.all([removeCatalogProject(id, true), removeCatalogProject(id, true)])
      expect(remove).toHaveBeenCalledTimes(1)
    }
  )

  it('removes metadata and the handle in one catalog transaction', async () => {
    testState.opfsRoot = opfsRoot()
    const { id } = await createOpfsProject('Example')
    vi.mocked(updateCatalogMeta).mockClear()
    await removeCatalogProject(id, true)
    expect(updateCatalogMeta).toHaveBeenCalledExactlyOnceWith(expect.any(Function), [], [id])
    expect(testState.metadata.projects).toEqual([])
    expect(testState.handles.has(id)).toBe(false)
  })

  it('does not delete a neighboring linked project named like a display label', async () => {
    const a = fakeDirectory('A', { 'config.json': fakeFile('config.json') })
    const b = fakeDirectory('B', { 'config.json': fakeFile('config.json') })
    const projects = fakeDirectory('projects', { A: a, B: b })
    testState.handles.set('library', fakeDirectory('root', { projects }))
    testState.handles.set('a', a)
    testState.metadata.projects = [
      catalogEntry({
        id: 'a',
        name: 'A',
        origin: 'fsa-library',
        libraryId: 'library',
        locationKey: 'library:library/projects/A'
      })
    ]

    await renameCatalogProject('a', 'B')
    await removeCatalogProject('a', true)
    expect(projects.children.get('B')).toBe(b)
    expect(projects.children.has('A')).toBe(false)
  })

  it('prunes stale linked projects after a successful folder scan', async () => {
    const currentProject = fakeDirectory('current-demo', { 'config.json': fakeFile('config.json') })
    const library = fakeDirectory('library-root', {
      projects: fakeDirectory('projects', { 'current-demo': currentProject })
    })
    testState.metadata = {
      projects: [
        catalogEntry({
          id: 'stale-project',
          name: 'stale-demo',
          origin: 'fsa-library',
          libraryId: 'library-id',
          locationKey: 'library:library-id/projects/stale-demo'
        })
      ],
      libraries: [
        {
          id: 'library-id',
          name: 'Library root',
          locationKey: 'library:Library root',
          createdAt: 20,
          lastUsedAt: 30,
          permission: 'granted'
        }
      ]
    }
    testState.handles.set('library-id', library)

    const catalog = await listWebCatalog()

    expect(catalog.projects.map(project => project.name)).toEqual(['current-demo'])
    expect(testState.metadata.projects.map(project => project.name)).toEqual(['current-demo'])
  })

  it('removes a linked project folder from the catalog without deleting its files', async () => {
    const project = fakeDirectory('linked-demo', { 'config.json': fakeFile('config.json') })
    const library = fakeDirectory('library-root', {
      projects: fakeDirectory('projects', { 'linked-demo': project })
    })
    testState.metadata = {
      projects: [
        catalogEntry({
          id: 'linked-project',
          name: 'linked-demo',
          origin: 'fsa-library',
          libraryId: 'library-id',
          locationKey: 'library:library-id/projects/linked-demo'
        })
      ],
      libraries: [
        {
          id: 'library-id',
          name: 'Library root',
          locationKey: 'library:Library root',
          createdAt: 20,
          lastUsedAt: 30,
          permission: 'granted'
        }
      ]
    }
    testState.handles.set('library-id', library)
    testState.handles.set('linked-project', project)

    const open = vi.mocked(openWebProjectSession).getMockImplementation()!
    vi.mocked(openWebProjectSession).mockImplementationOnce(async (...args) => {
      await unlinkProjectsLibrary('library-id')
      return open(...args)
    })
    await expect(openCatalogProject('linked-project')).rejects.toThrow('Project not found')
    const session = await vi.mocked(openWebProjectSession).mock.results.at(-1)!.value
    expect(session.dispose).toHaveBeenCalledOnce()

    expect(testState.metadata.projects).toEqual([])
    expect(testState.metadata.libraries).toEqual([])
    expect(testState.handles.has('library-id')).toBe(false)
    expect(testState.handles.has('linked-project')).toBe(false)
    expect((library.children.get('projects') as FakeDirectory).children.has('linked-demo')).toBe(
      true
    )
  })

  it('persists a project favorite in catalog metadata', async () => {
    testState.metadata = {
      projects: [catalogEntry({ favorite: false })],
      libraries: []
    }

    await setCatalogProjectFavorite('existing', true)

    expect(testState.metadata.projects[0]!.favorite).toBe(true)
  })
})

describe('catalog project reopen', () => {
  it.each([false, true])(
    'does not open a replacement folder through a delayed old ID (uncloneable: %s)',
    async uncloneable => {
      testState.opfsRoot = opfsRoot()
      testState.uncloneableHandles = uncloneable
      const { id } = await createOpfsProject('Example')
      const started = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      vi.spyOn(navigator.storage, 'getDirectory').mockImplementationOnce(async () => {
        started.resolve()
        await resume.promise
        return testState.opfsRoot as unknown as FileSystemDirectoryHandle
      })
      const pending = openCatalogProject(id)
      await started.promise
      await removeCatalogProject(id, true)
      const replacement = await createOpfsProject('Example')
      expect(replacement.id).not.toBe(id)
      resume.resolve()
      await expect(pending).rejects.toThrow()
      expect(testState.sessionCalls).toHaveLength(2)
    }
  )

  it.each([false, true])(
    'rejects an old ID if the folder is reused during config validation (uncloneable: %s)',
    async uncloneable => {
      const project = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
      testState.opfsRoot = opfsRoot(project)
      testState.uncloneableHandles = uncloneable
      const {
        projects: [entry]
      } = await listWebCatalog()
      const started = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      vi.spyOn(project, 'getFileHandle').mockImplementationOnce(async () => {
        started.resolve()
        await resume.promise
        return fakeFile('config.json')
      })
      const pending = openCatalogProject(entry!.id)
      await started.promise
      await removeCatalogProject(entry!.id, true)
      const replacement = await createOpfsProject('existing')
      resume.resolve()
      await expect(pending).rejects.toThrow()
      expect(testState.metadata.projects.map(project => project.id)).toEqual([replacement.id])
    }
  )

  it('discovers and reopens browser projects without Web Locks', async () => {
    vi.stubGlobal('navigator', { storage: navigator.storage })
    testState.opfsRoot = opfsRoot(
      fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
    )
    const {
      projects: [entry]
    } = await listWebCatalog()
    expect((await openCatalogProject(entry!.id)).id).toBe(entry!.id)
  })

  it('removes direct folder metadata without Web Locks', async () => {
    vi.stubGlobal('navigator', { storage: navigator.storage })
    testState.metadata.projects = [
      catalogEntry({ origin: 'fsa-direct', locationKey: 'fsa:existing' })
    ]
    await removeCatalogProject('existing', false)
    expect(testState.metadata.projects).toEqual([])
  })

  it('keeps a project removed while it opens out of the catalog', async () => {
    const project = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
    testState.opfsRoot = opfsRoot(project)
    testState.metadata.projects = [catalogEntry()]
    testState.handles.set('existing', project)
    const open = vi.mocked(openWebProjectSession).getMockImplementation()!
    vi.mocked(openWebProjectSession).mockImplementationOnce(async (...args) => {
      // Another tab removed the project folder while the session was starting.
      testState.opfsRoot = opfsRoot()
      await removeCatalogProject('existing', false)
      return open(...args)
    })
    vi.mocked(updateCatalogMeta).mockClear()

    await expect(openCatalogProject('existing')).rejects.toThrow()
    const session = await vi.mocked(openWebProjectSession).mock.results.at(-1)!.value
    expect(session.dispose).toHaveBeenCalledOnce()
    await Promise.all(vi.mocked(updateCatalogMeta).mock.results.map(result => result.value))

    expect(testState.metadata.projects).toEqual([])
    expect(testState.handles.size).toBe(0)
  })
})

describe('archive project import', () => {
  it('imports into an empty unique folder before publishing and opening the project', async () => {
    const existing = fakeDirectory('Example', { 'config.json': fakeFile('config.json') })
    testState.opfsRoot = opfsRoot(existing)
    const started = Promise.withResolvers<void>()
    const complete = Promise.withResolvers<void>()
    vi.mocked(languageImportMcaddon).mockImplementationOnce(async handle => {
      const directory = handle as unknown as FakeDirectory
      expect(directory.children.size).toBe(0)
      started.resolve()
      await complete.promise
      directory.children.set('config.json', fakeFile('config.json'))
      return ['config.json']
    })
    const bytes = new Uint8Array([1, 2, 3])
    const importing = importArchiveProject('Example.MCADDON', bytes, { mode: 'production' })
    await started.promise
    expect(testState.metadata.projects).toEqual([])
    expect(testState.sessionCalls).toEqual([])
    expect(scaffoldWebProject).not.toHaveBeenCalled()
    complete.resolve()
    const opened = await importing
    const projects = testState.opfsRoot.children.get('projects') as FakeDirectory
    expect(projects.children.get('Example')).toBe(existing)
    expect(languageImportMcaddon).toHaveBeenCalledWith(
      projects.children.get('Example (2)'),
      bytes,
      ''
    )
    expect(opened).toMatchObject({
      name: 'Example',
      locationKey: 'opfs:projects/Example (2)',
      origin: 'opfs',
      buildMode: 'production'
    })
    expect(testState.metadata.projects).toEqual([
      expect.objectContaining({ id: opened.id, valid: true })
    ])
    expect(testState.sessionCalls).toEqual([
      [projects.children.get('Example (2)'), { mode: 'production', lazy: true }]
    ])
  })

  it('keeps a successful project when a concurrent same-name import fails', async () => {
    testState.opfsRoot = opfsRoot()
    const published = Promise.withResolvers<void>()
    vi.mocked(languageImportMcaddon)
      .mockImplementationOnce(async handle => {
        const directory = handle as unknown as FakeDirectory
        directory.children.set('config.json', fakeFile('config.json'))
        return ['config.json']
      })
      .mockImplementationOnce(async () => {
        await published.promise
        throw new Error('Invalid archive')
      })

    const first = importArchiveProject('Example', new Uint8Array([1]))
    const second = importArchiveProject('Example', new Uint8Array([2]))
    const opened = await first
    published.resolve()
    await expect(second).rejects.toThrow('Invalid archive')
    const projects = testState.opfsRoot.children.get('projects') as FakeDirectory
    expect(projects.children.get('Example')).toBe(testState.handles.get(opened.id))
    const saved = await projects.getDirectoryHandle('Example')
    expect(saved.children.has('config.json')).toBe(true)
  })

  it('removes a failed import without changing existing projects or opening a session', async () => {
    const existing = fakeDirectory('Example', { 'config.json': fakeFile('config.json') })
    testState.opfsRoot = opfsRoot(existing)
    testState.metadata.projects = [catalogEntry({ locationKey: 'opfs:projects/Example' })]
    const before = structuredClone(testState.metadata)
    vi.mocked(languageImportMcaddon).mockImplementationOnce(async handle => {
      const directory = handle as unknown as FakeDirectory
      directory.children.set('partial.json', fakeFile('partial.json'))
      throw new Error('Archive contains an unsafe path')
    })
    await expect(importArchiveProject('Example', new Uint8Array())).rejects.toThrow('unsafe path')
    const projects = testState.opfsRoot.children.get('projects') as FakeDirectory
    expect([...projects.children.values()]).toEqual([existing])
    expect(testState.metadata).toEqual(before)
    expect(testState.sessionCalls).toEqual([])
  })

  it('removes imported files when the project session cannot open', async () => {
    testState.opfsRoot = opfsRoot()
    vi.mocked(openWebProjectSession).mockRejectedValueOnce(
      new Error('Could not initialize project')
    )
    await expect(importArchiveProject('Example', new Uint8Array())).rejects.toThrow(
      'Could not initialize project'
    )
    const projects = testState.opfsRoot.children.get('projects') as FakeDirectory
    expect(projects.children.size).toBe(0)
    expect(testState.metadata.projects).toEqual([])
  })

  it('disposes the new session and removes imported files if the catalog cannot save', async () => {
    testState.opfsRoot = opfsRoot()
    // Let the setup reservation commit, then fail publication.
    vi.mocked(updateCatalogMeta)
      .mockImplementationOnce(vi.mocked(updateCatalogMeta).getMockImplementation()!)
      .mockRejectedValueOnce(new Error('Storage full'))
    await expect(importArchiveProject('Example', new Uint8Array())).rejects.toThrow('Storage full')
    const session = await vi.mocked(openWebProjectSession).mock.results[0]!.value
    expect(session.dispose).toHaveBeenCalledOnce()
    expect(testState.handles.size).toBe(0)
    expect(testState.metadata.projects).toEqual([])
    const projects = testState.opfsRoot.children.get('projects') as FakeDirectory
    expect(projects.children.size).toBe(0)
  })
})

describe('progressive catalog reconciliation', () => {
  it.each(['opfs', 'fsa-library'] as const)(
    'checks %s projects in bounded batches and keeps directory order',
    async origin => {
      const gates = Array.from({ length: 11 }, () => Promise.withResolvers<void>())
      const checks = Array.from({ length: gates.length }, () => 0)
      const started: number[] = []
      const finished: number[] = []
      const projects = gates.map((gate, index) => {
        const config = fakeFile('config.json')
        const project = fakeDirectory(
          `project-${index}`,
          index === 3 ? {} : { 'config.json': config }
        )
        const getFile = project.getFileHandle
        project.getFileHandle = async (...args) => {
          checks[index] = checks[index]! + 1
          if (!started.includes(index)) {
            started.push(index)
            await gate.promise
            finished.push(index)
          }
          return getFile(...args)
        }
        return project
      })
      if (origin === 'opfs') {
        testState.opfsRoot = opfsRoot(...projects)
      } else {
        testState.metadata.libraries = [
          {
            id: 'linked',
            name: 'Library',
            locationKey: 'library:linked',
            createdAt: 1,
            lastUsedAt: 1,
            permission: 'granted'
          }
        ]
        testState.handles.set('linked', opfsRoot(...projects))
      }

      const scanning = listWebCatalog()
      try {
        await vi.waitFor(() => expect(started).toHaveLength(8))
        expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
        expect(finished).toEqual([])
        for (const gate of gates.slice(0, 8).reverse()) gate.resolve()
        await vi.waitFor(() => expect(started).toHaveLength(11))
        expect(finished).toEqual([7, 6, 5, 4, 3, 2, 1, 0])
      } finally {
        for (const gate of gates) gate.resolve()
        const catalog = await scanning
        expect(checks).toEqual(gates.map(() => 1))
        expect(catalog.projects.map(project => project.name)).toEqual(
          projects.filter((_, index) => index !== 3).map(project => project.name)
        )
      }
    }
  )

  it('stops admitting checks after discovery is aborted', async () => {
    const gate = Promise.withResolvers<void>()
    const started = vi.fn()
    testState.opfsRoot = opfsRoot(
      ...Array.from({ length: 9 }, (_, index) => {
        const project = fakeDirectory(`project-${index}`)
        project.getFileHandle = async () => {
          started()
          await gate.promise
          return fakeFile('config.json')
        }
        return project
      })
    )

    const controller = new AbortController()
    const scanning = listWebCatalog({ signal: controller.signal })
    const rejected = expect(scanning).rejects.toMatchObject({ name: 'AbortError' })
    try {
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(8))
    } finally {
      controller.abort()
      gate.resolve()
      await rejected
    }
    expect(started).toHaveBeenCalledTimes(8)
    expect(updateCatalogMeta).not.toHaveBeenCalled()
    expect(testState.handles.size).toBe(0)
  })

  it('publishes saved metadata before waiting for filesystem discovery', async () => {
    testState.metadata.projects = [catalogEntry({ id: 'saved' })]
    const storage = Promise.withResolvers<FakeDirectory>()
    const published = Promise.withResolvers<void>()
    vi.stubGlobal('navigator', { storage: { getDirectory: () => storage.promise } })
    const onMetadata = vi.fn(() => {
      published.resolve()
    })
    const scanning = listWebCatalog({ onMetadata })
    await published.promise
    expect(onMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        projects: [expect.objectContaining({ id: 'saved' })]
      })
    )
    storage.resolve(opfsRoot())
    await scanning
  })

  it('keeps renames, favorites, removals, and newly opened projects made during a scan', async () => {
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const demo = fakeDirectory('demo', { 'config.json': fakeFile('config.json') })
    const getFile = demo.getFileHandle
    demo.getFileHandle = async (...args) => {
      started.resolve()
      await gate.promise
      return getFile(...args)
    }
    testState.opfsRoot = opfsRoot(demo)
    testState.metadata.projects = [
      catalogEntry({ id: 'kept', locationKey: 'opfs:projects/demo' }),
      catalogEntry({ id: 'removed', origin: 'fsa-direct', locationKey: 'fsa:removed' })
    ]
    const scanning = listWebCatalog()
    await started.promise
    await renameCatalogProject('kept', 'New display name')
    await setCatalogProjectFavorite('kept', true)
    await removeCatalogProject('removed', false)
    const opened = await createOpfsProject('new-project')
    gate.resolve()
    const reconciled = await scanning
    expect(reconciled.projects.find(project => project.id === 'kept')).toMatchObject({
      name: 'New display name',
      favorite: true,
      permission: 'granted',
      valid: true
    })
    expect(reconciled.projects.some(project => project.id === 'removed')).toBe(false)
    expect(reconciled.projects.some(project => project.id === opened.id)).toBe(true)
    expect(testState.metadata).toEqual(reconciled)
  })

  it('does not resurrect an unlinked folder or persist its newly discovered handles', async () => {
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const project = fakeDirectory('late', { 'config.json': fakeFile('config.json') })
    const getFile = project.getFileHandle
    project.getFileHandle = async (...args) => {
      started.resolve()
      await gate.promise
      return getFile(...args)
    }
    const library = fakeDirectory('library', {
      projects: fakeDirectory('projects', { late: project })
    })
    testState.metadata.libraries = [
      {
        id: 'linked',
        name: 'Library',
        locationKey: 'library:linked',
        createdAt: 1,
        lastUsedAt: 1,
        permission: 'granted'
      }
    ]
    testState.handles.set('linked', library)
    const scanning = listWebCatalog()
    await started.promise
    await unlinkProjectsLibrary('linked')
    gate.resolve()
    const reconciled = await scanning
    expect(reconciled).toEqual({ projects: [], libraries: [] })
    expect([...testState.handles.values()]).not.toContain(project)
  })

  it('does not persist an older permission result after a newer scan completes', async () => {
    testState.metadata.projects = [
      catalogEntry({
        id: 'direct',
        origin: 'fsa-direct',
        permission: 'granted',
        valid: true,
        error: undefined
      })
    ]
    testState.handles.set(
      'direct',
      fakeDirectory('direct', { 'config.json': fakeFile('config.json') })
    )
    const permission = Promise.withResolvers<PermissionState>()
    const started = Promise.withResolvers<void>()
    vi.mocked(queryHandlePermission).mockImplementationOnce(() => {
      started.resolve()
      return permission.promise
    })
    const older = listWebCatalog()
    await started.promise
    const newer = await listWebCatalog()
    expect(newer.projects[0]?.permission).toBe('granted')
    permission.resolve('denied')
    await older
    expect(testState.metadata.projects[0]?.permission).toBe('granted')
  })

  it('revalidates permission when opening a project displayed from saved metadata', async () => {
    testState.metadata.projects = [
      catalogEntry({ id: 'direct', origin: 'fsa-direct', permission: 'granted', valid: true })
    ]
    testState.handles.set(
      'direct',
      fakeDirectory('direct', { 'config.json': fakeFile('config.json') })
    )
    vi.mocked(ensureHandlePermission).mockResolvedValueOnce('denied')
    await expect(openCatalogProject('direct')).rejects.toThrow(
      'Permission to access this folder was not granted'
    )
    expect(testState.sessionCalls).toEqual([])
  })
})

it('verifies one remembered project without requesting permission or discovering unrelated directories', async () => {
  const saved = catalogEntry({ id: 'remembered', origin: 'fsa-direct' })
  testState.handles.set(
    saved.id,
    fakeDirectory('remembered', { 'config.json': fakeFile('config.json') })
  )
  const storage = vi.fn()
  vi.stubGlobal('navigator', { storage: { getDirectory: storage } })
  await expect(checkWebCatalogProject(saved)).resolves.toMatchObject({
    entry: { id: saved.id, permission: 'granted', valid: true },
    handle: testState.handles.get(saved.id)
  })
  expect(ensureHandlePermission).not.toHaveBeenCalled()
  expect(storage).not.toHaveBeenCalled()
})

it('awaits priority metadata work before discovery and cancels an abandoned startup scan', async () => {
  const priority = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const storage = vi.fn(async () => opfsRoot())
  vi.stubGlobal('navigator', { storage: { getDirectory: storage } })
  const controller = new AbortController()
  const scan = listWebCatalog({
    signal: controller.signal,
    onMetadata: async () => {
      started.resolve()
      await priority.promise
    }
  })
  await started.promise
  expect(storage).not.toHaveBeenCalled()
  controller.abort()
  priority.resolve()
  await expect(scan).rejects.toMatchObject({ name: 'AbortError' })
  expect(storage).not.toHaveBeenCalled()
})

it.each([
  // Folders: handle and config once; permission during startup, then confirm the listing.
  { origin: 'fsa-direct', catalog: 2, handle: 1, permission: 2 },
  // Browser storage confirms the folder's identity, then once more after the session opened.
  { origin: 'opfs', catalog: 3, handle: 1, permission: 1 }
] as const)('reads the facts of a restored $origin project once', async expected => {
  const folder = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
  const config = vi.spyOn(folder, 'getFileHandle')
  testState.opfsRoot = opfsRoot(folder)
  testState.metadata.projects = [catalogEntry({ origin: expected.origin })]
  testState.handles.set('existing', folder)
  const load = vi.mocked(loadCatalogMeta)

  beginWebStartup('existing')
  const startup = takeWebStartup()!
  expect(takeWebStartup()).toBeNull()
  const metadata = Promise.withResolvers<void>()
  const idle = Promise.withResolvers<void>()
  const scan = listWebCatalog({
    metadata: startup.catalog,
    onMetadata: () => (metadata.resolve(), idle.promise)
  })
  await metadata.promise
  const checked = (await startup.project)!
  expect(checked).toMatchObject({ entry: { valid: true, permission: 'granted' }, handle: folder })
  const opened = await openCatalogProject('existing', undefined, checked)
  expect(opened.directoryHandle).toBe(folder)

  expect(load).toHaveBeenCalledTimes(expected.catalog)
  expect(getDirectoryHandle).toHaveBeenCalledTimes(expected.handle)
  expect(queryHandlePermission).toHaveBeenCalledTimes(expected.permission)
  expect(ensureHandlePermission).not.toHaveBeenCalled()
  expect(config).toHaveBeenCalledOnce()
  idle.resolve()
  await scan
})

it('checks a restored folder again after the session starts', async () => {
  const folder = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
  testState.metadata.projects = [
    catalogEntry({ origin: 'fsa-direct', locationKey: 'fsa:existing' })
  ]
  testState.handles.set('existing', folder)
  beginWebStartup('existing')
  const checked = (await takeWebStartup()!.project)!
  const open = vi.mocked(openWebProjectSession).getMockImplementation()!
  vi.mocked(openWebProjectSession).mockImplementationOnce(async (...args) => {
    await removeCatalogProject('existing', false)
    return open(...args)
  })
  await expect(openCatalogProject('existing', undefined, checked)).rejects.toThrow(
    'Project not found'
  )
  const session = await vi.mocked(openWebProjectSession).mock.results.at(-1)!.value
  expect(session.dispose).toHaveBeenCalledOnce()
})

it.each([
  {
    change: 'removed in another tab',
    take: () => void (testState.metadata.projects = []),
    error: 'Project not found in catalog.'
  },
  {
    change: 'no longer allowed',
    take: () => void vi.mocked(queryHandlePermission).mockResolvedValueOnce('prompt'),
    error: 'Permission to access this folder was not granted.'
  }
])('does not open a picked folder that was $change after the early check', async test => {
  const folder = fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
  testState.metadata.projects = [
    catalogEntry({ origin: 'fsa-direct', locationKey: 'fsa:existing' })
  ]
  testState.handles.set('existing', folder)
  beginWebStartup('existing')
  const checked = (await takeWebStartup()!.project)!
  test.take()
  await expect(openCatalogProject('existing', undefined, checked)).rejects.toThrow(test.error)
  const session = await vi.mocked(openWebProjectSession).mock.results.at(-1)!.value
  expect(session.dispose).toHaveBeenCalledOnce()
  expect(ensureHandlePermission).not.toHaveBeenCalled()
})

it('retains user metadata and distinguishes same-named folders across storage roots', async () => {
  const project = () => fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
  const saved = catalogEntry({ name: 'Renamed', favorite: true })
  testState.metadata.projects = [saved]
  const local = project()
  testState.opfsRoot = opfsRoot(local)
  const linked = project()
  const root = fakeDirectory('library', {
    projects: fakeDirectory('projects', { existing: linked })
  })
  const library = await linkProjectsLibrary(root as unknown as FileSystemDirectoryHandle)
  const { projects } = await listWebCatalog()
  expect(projects).toMatchObject([
    { id: saved.id, name: 'Renamed', favorite: true, createdAt: 10, lastOpenedAt: 10, valid: true },
    {
      name: 'existing',
      libraryId: library.id,
      createdAt: library.createdAt,
      lastOpenedAt: library.lastUsedAt
    }
  ])
  expect(testState.handles.get(saved.id)).toBe(local)
  expect(testState.handles.get(projects[1]!.id)).toBe(linked)
})

it('keeps the saved handle and display name when discovery finds a replacement folder', async () => {
  const saved = catalogEntry({ name: 'My project', favorite: true })
  const original = fakeDirectory('existing')
  testState.metadata.projects = [saved]
  testState.handles.set(saved.id, original)
  testState.opfsRoot = opfsRoot(
    fakeDirectory('existing', { 'config.json': fakeFile('config.json') })
  )

  const { projects } = await listWebCatalog()
  expect(projects).toMatchObject([
    {
      id: saved.id,
      name: saved.name,
      favorite: true,
      error: 'The project folder has been replaced.'
    }
  ])
  expect(testState.handles.get(saved.id)).toBe(original)
})
