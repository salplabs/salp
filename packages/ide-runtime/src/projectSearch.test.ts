import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
const { request, runtime } = vi.hoisted(() => ({ request: vi.fn(), runtime: vi.fn() }))
vi.mock('./runtimeKind', () => ({ detectRuntimeKind: runtime }))
vi.mock('./tauriServiceTransport', () => ({ tauriServiceRequest: request }))
vi.mock('./languageOps', () => ({
  languageService: () => ({ request, isClosed: () => false })
}))
import { createProjectSearch } from './projectSearch'
import type { SearchMatchColumns } from '@salplabs/protocol'

function emptySearchMatchColumns(): SearchMatchColumns {
  return {
    paths: [],
    pathIndex: [],
    line: [],
    column: [],
    endColumn: [],
    preview: [],
    previewStartColumn: [],
    previewTruncatedEnd: []
  }
}

beforeEach(() => {
  runtime.mockReturnValue('tauri')
})
afterEach(() => vi.resetAllMocks())

it('retains a native search session while sending fresh overlay snapshots per query', async () => {
  request.mockImplementation(async ({ request: req }) => {
    if (req.type === 'openSession') return { sessionId: 'search-1' }
    if (req.type === 'searchSession') return { matches: emptySearchMatchColumns() }
    if (req.type === 'closeSession') return {}
    throw new Error(req.type)
  })
  let source = 'one'
  const search = await createProjectSearch({
    rootPath: '/project',
    overlayPaths: () => ['BP/a.json'],
    readSource: async () => source
  })
  await search.find({ pattern: 'one' })
  source = 'two'
  await search.find({ pattern: 'two' }, { supersede: true })
  expect(request.mock.calls.map(([req]) => req.request.type)).toEqual([
    'openSession',
    'searchSession',
    'searchSession'
  ])
  expect(request.mock.calls[1]![0].request.supersede).toBe(false)
  expect(request.mock.calls[2]![0].request.supersede).toBe(true)
  expect(request.mock.calls[1]![0].request.supersedeGeneration).toBeUndefined()
  expect(request.mock.calls[2]![0].request.supersedeGeneration).toBe(1)
  expect(request.mock.calls[1]![0].request.overlays[0].source).toBe('one')
  expect(request.mock.calls[2]![0].request.overlays[0].source).toBe('two')
  await search.dispose?.()
  await expect(search.find({ pattern: 'late' })).rejects.toMatchObject({ code: 'closed' })
  expect(request.mock.calls.at(-1)![0].request).toEqual({
    type: 'closeSession',
    sessionId: 'search-1'
  })
})

function searchFixture(kind: 'tauri' | 'web') {
  runtime.mockReturnValue(kind)
  const sent: { pattern: string; supersede: boolean }[] = []
  let release!: (source: string) => void
  const readSource = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<string>(resolve => {
          release = resolve
        })
    )
    .mockResolvedValue('current overlay')
  const generations: (number | undefined)[] = []
  request.mockImplementation(async ({ request: req }) => {
    if (req.type === 'openSession') return { sessionId: 'search-1' }
    if (req.type === 'closeSession') return {}
    sent.push({ pattern: req.query.pattern, supersede: req.supersede })
    generations.push(req.supersedeGeneration)
    return { matches: emptySearchMatchColumns() }
  })
  return {
    sent,
    readSource,
    generations,
    release: () => release('earlier overlay'),
    create: () =>
      createProjectSearch({
        rootPath: '/project',
        directoryHandle: {} as FileSystemDirectoryHandle,
        overlayPaths: () => ['BP/a.json'],
        readSource
      })
  }
}

it.each(['tauri', 'web'] as const)(
  'keeps the latest %s search when older overlay preparation finishes late',
  async kind => {
    const fixture = searchFixture(kind)
    const search = await fixture.create()
    const older = search.find({ pattern: 'older' }, { supersede: true })
    const cancelled = expect(older).rejects.toMatchObject({
      name: 'HostFailure',
      code: 'cancelled'
    })
    await vi.waitFor(() => expect(fixture.readSource).toHaveBeenCalledOnce())
    await search.find({ pattern: 'newest' }, { supersede: true })
    fixture.release()
    await cancelled
    expect(fixture.sent).toEqual([{ pattern: 'newest', supersede: true }])
    expect(fixture.generations).toEqual([2])
    await search.dispose?.()
  }
)

it.each(['tauri', 'web'] as const)(
  'does not let an independent %s search supersede pending interactive preparation',
  async kind => {
    const fixture = searchFixture(kind)
    const search = await fixture.create()
    const interactive = search.find({ pattern: 'interactive' }, { supersede: true })
    await vi.waitFor(() => expect(fixture.readSource).toHaveBeenCalledOnce())
    await search.find({ pattern: 'agent' })
    fixture.release()
    await interactive
    expect(fixture.sent).toEqual([
      { pattern: 'agent', supersede: false },
      { pattern: 'interactive', supersede: true }
    ])
    expect(fixture.generations).toEqual([undefined, 1])
    await search.dispose?.()
  }
)

it.each(['tauri', 'web'] as const)(
  'keeps pending independent %s preparation when an interactive search starts',
  async kind => {
    const fixture = searchFixture(kind)
    const search = await fixture.create()
    const independent = search.find({ pattern: 'agent' })
    await vi.waitFor(() => expect(fixture.readSource).toHaveBeenCalledOnce())
    await search.find({ pattern: 'interactive' }, { supersede: true })
    fixture.release()
    await independent
    expect(fixture.sent).toEqual([
      { pattern: 'interactive', supersede: true },
      { pattern: 'agent', supersede: false }
    ])
    expect(fixture.generations).toEqual([1, undefined])
    await search.dispose?.()
  }
)

it('starts session open and every overlay read before any resolves, keeping overlay path order', async () => {
  runtime.mockReturnValue('tauri')
  const paths = ['BP/c.json', 'BP/a.json', 'BP/b.json']
  const resolvers = new Map<string, (source: string) => void>()
  let overlaysStarted = 0
  let sessionStarted = 0
  let sessionResolve!: (value: { sessionId: string }) => void
  const readSource = vi.fn(async (path: string) => {
    overlaysStarted += 1
    return new Promise<string>(resolve => resolvers.set(path, resolve))
  })
  request.mockImplementation(async ({ request: req }) => {
    if (req.type === 'openSession') {
      sessionStarted += 1
      return new Promise<{ sessionId: string }>(resolve => {
        sessionResolve = resolve
      })
    }
    if (req.type === 'closeSession') return {}
    if (req.type === 'searchSession') {
      expect(req.overlays.map((doc: { path: string }) => doc.path)).toEqual(paths)
      expect(req.overlays.map((doc: { source: string }) => doc.source)).toEqual(['c', 'a', 'b'])
      return {
        matches: {
          paths: ['BP/a.json'],
          pathIndex: [0],
          line: [1],
          column: [1],
          endColumn: [2],
          preview: ['a'],
          previewStartColumn: [0],
          previewTruncatedEnd: [false]
        } satisfies SearchMatchColumns
      }
    }
    throw new Error(req.type)
  })
  const search = await createProjectSearch({
    rootPath: '/project',
    overlayPaths: () => paths,
    readSource
  })
  const pending = search.find({ pattern: 'x' })
  await vi.waitFor(() => expect(sessionStarted + overlaysStarted).toBe(1 + paths.length))
  expect(sessionStarted).toBe(1)
  expect(overlaysStarted).toBe(paths.length)
  for (const path of [...paths].reverse()) resolvers.get(path)!(path.slice(-6, -5))
  sessionResolve({ sessionId: 'search-1' })
  await expect(pending).resolves.toEqual([
    { path: 'BP/a.json', line: 1, column: 1, endColumn: 2, preview: 'a' }
  ])
  await search.dispose?.()
})
