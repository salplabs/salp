// @vitest-environment jsdom
import { taskProgress } from '~/shell/taskProgress'
import { flush } from '@solidjs/signals'
import { flushPromises, mountOwner } from '../../test/owner'
import { opfsEntry as entry } from '../../test/projectCatalog'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type {
  OpenedProject,
  ProjectCatalogEntry,
  ScaffoldCatalog,
  ScaffoldOptions
} from '@salplabs/ide-runtime/protocol'
import { PROTOCOL_VERSION } from '@salplabs/ide-runtime/protocol'
import { decodeFrame, encodeFrame } from '@salplabs/protocol'
import { prebootNativeWorkspace } from '@salplabs/ide-runtime/desktop/startup'
import { useFolderSetupPrompt } from './useFolderSetupPrompt'
import { useProjectWorkspace } from './useProjectWorkspace'
import { createWorkspaceDocuments } from '../../test/workspace'
import type { ProjectCommands, ProjectClosing } from './activeProject'
import { captureProjectOperation } from './projectOperation'

const ports = vi.hoisted(() => ({
  runtime: 'web' as 'web' | 'tauri',
  catalog: vi.fn(),
  capabilities: vi.fn(),
  projects: vi.fn(),
  openCatalog: vi.fn(),
  removeCatalog: vi.fn(),
  inspect: vi.fn(),
  favorite: vi.fn(),
  recent: vi.fn(),
  libraries: vi.fn(),
  favorites: vi.fn(),
  prewarmed: vi.fn(),
  exists: vi.fn(),
  list: vi.fn(),
  readText: vi.fn(),
  openSession: vi.fn(),
  importArchive: vi.fn(),
  createOpfs: vi.fn(),
  importMcaddon: vi.fn(),
  scaffold: vi.fn(),
  findPacks: vi.fn(),
  adoptPacks: vi.fn(),
  importParent: '/imports',
  pickImport: vi.fn(),
  importExists: vi.fn(),
  createDirectory: vi.fn(),
  remove: vi.fn(),
  saveRecent: vi.fn(),
  setNativeFavorite: vi.fn(),
  markStartup: vi.fn(),
  scheduleIdleBuildWasmPrefetch: vi.fn()
}))
vi.mock('@salplabs/ide-runtime/browser/hub', async original => ({
  ...(await original<typeof import('@salplabs/ide-runtime/browser/hub')>()),
  detectRuntimeKind: () => ports.runtime,
  createHostRuntimePorts: () => ({
    kind: ports.runtime,
    projectSession: { open: ports.openSession }
  }),
  createProjectSessionPort: () => ({ open: ports.openSession }),
  setCatalogProjectFavorite: ports.favorite,
  loadScaffoldCatalog: ports.catalog,
  loadCapabilities: ports.capabilities,
  listWebCatalog: ports.projects,
  openCatalogProject: ports.openCatalog,
  removeCatalogProject: ports.removeCatalog,
  checkWebCatalogProject: ports.inspect,
  importArchiveProject: ports.importArchive,
  createOpfsProject: ports.createOpfs,
  // Prefetch no-ops under Vitest; stub so the mount path stays explicit.
  scheduleIdleBuildWasmPrefetch: ports.scheduleIdleBuildWasmPrefetch
}))

vi.mock('@salplabs/ide-runtime/browser', async original => ({
  ...(await original<typeof import('@salplabs/ide-runtime/browser')>()),
  importProjectMcaddon: ports.importMcaddon
}))

vi.mock('~/shared/startupMarks', () => ({
  STARTUP_MARKS: { catalogReady: 'catalog-ready' },
  markStartup: ports.markStartup
}))

const catalog: ScaffoldCatalog = {
  projectTypes: [],
  reservedNamespaces: [],
  packTypes: [],
  targetVersions: [],
  currentStable: '',
  experimentalGameplay: [],
  individualFiles: []
}
const checked = (entry: ProjectCatalogEntry) => ({
  entry,
  handle: entry.valid && entry.permission === 'granted' ? {} : null,
  checkedAt: Date.now()
})
const mounted: Array<ReturnType<typeof mountOwner>> = []
beforeEach(() => {
  vi.resetAllMocks()
  ports.runtime = 'web'
  ports.recent.mockResolvedValue([])
  ports.libraries.mockResolvedValue([])
  ports.favorites.mockResolvedValue([])
  ports.exists.mockResolvedValue(true)
  ports.list.mockResolvedValue([])
  ports.readText.mockResolvedValue('{}')
  ports.projects.mockResolvedValue({ projects: [], libraries: [] })
  ports.inspect.mockImplementation(async entry => checked({ ...entry, valid: true }))
  ports.importParent = '/imports'
  ports.pickImport.mockImplementation(async () => ports.importParent)
  ports.importExists.mockResolvedValue(false)
  ports.createDirectory.mockResolvedValue(undefined)
  ports.remove.mockResolvedValue(undefined)
  ports.importMcaddon.mockResolvedValue([])
})
afterEach(() => {
  vi.unstubAllGlobals()
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
})

type Workspace = ReturnType<ReturnType<typeof useProjectWorkspace>['activate']>
const openProjects = new WeakMap<Workspace, ProjectCommands>()

function setup({
  openProject = createWorkspaceDocuments().activeProject,
  guard = (_, __, select) => select((_, commit) => commit()),
  ...options
}: Partial<Parameters<typeof useProjectWorkspace>[0]> & { guard?: ProjectClosing['guard'] } = {}) {
  let workspace!: Workspace
  mounted.push(
    mountOwner(() => {
      workspace = useProjectWorkspace({ openProject, ...options }).activate({
        guard,
        reportCleanup: vi.fn()
      })
    })
  )
  openProjects.set(
    workspace,
    openProject.activate({
      guard: (_, __, select) => select((_, commit) => commit()),
      reportCleanup: vi.fn()
    })
  )
  return workspace
}

/** What components show, once Solid has settled. */
function shown(workspace: Workspace) {
  flush()
  return {
    catalogProjects: workspace.catalogProjects(),
    libraries: workspace.libraries(),
    catalog: workspace.catalog(),
    catalogBusy: workspace.catalogBusy(),
    scaffoldCatalog: workspace.scaffoldCatalog(),
    loading: workspace.loading(),
    error: workspace.error(),
    buildMode: workspace.buildMode(),
    buildProfile: workspace.buildProfile()
  }
}

/** Opens a project that is ready. */
const activate = (workspace: Workspace, project: OpenedProject) =>
  openProjects.get(workspace)!.change({ prepare: () => project })

it('loads project listings on mount without initializing WASM for creation metadata', async () => {
  const workspace = setup()
  await flushPromises()
  expect(ports.projects).toHaveBeenCalledOnce()
  expect(ports.catalog).not.toHaveBeenCalled()
  expect(ports.capabilities).not.toHaveBeenCalled()
  expect(shown(workspace).catalogBusy).toBe(false)
  expect(shown(workspace).scaffoldCatalog).toBeNull()
  // Hub ready → idle-prefetch build WASM (worker path; mocked here).
  expect(ports.scheduleIdleBuildWasmPrefetch).toHaveBeenCalledOnce()
})

it('shares a demanded catalog load and retains successful creation metadata', async () => {
  let resolve!: (value: ScaffoldCatalog) => void
  ports.catalog.mockImplementation(
    () =>
      new Promise<ScaffoldCatalog>(done => {
        resolve = done
      })
  )
  const workspace = setup()
  const first = workspace.ensureScaffoldCatalog()
  expect(workspace.ensureScaffoldCatalog()).toBe(first)
  resolve(catalog)
  await expect(first).resolves.toEqual(catalog)
  await expect(workspace.ensureScaffoldCatalog()).resolves.toEqual(catalog)
  expect(ports.catalog).toHaveBeenCalledOnce()
  expect(ports.capabilities).not.toHaveBeenCalled()
})

it('reports the same creation error again after a retry', async () => {
  let fail!: (cause: Error) => void
  ports.catalog
    .mockRejectedValueOnce(new Error('Catalog unavailable'))
    .mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
  const workspace = setup()
  await expect(workspace.ensureScaffoldCatalog()).rejects.toThrow('Catalog unavailable')
  expect(workspace.error()).toBe('Catalog unavailable')
  const retry = workspace.ensureScaffoldCatalog()
  await flushPromises()
  expect(workspace.error()).toBeNull()
  fail(new Error('Catalog unavailable'))
  await expect(retry).rejects.toThrow('Catalog unavailable')
  expect(workspace.error()).toBe('Catalog unavailable')
})

it('allows creation metadata to retry after failure while keeping project listings usable', async () => {
  ports.catalog
    .mockRejectedValueOnce(new Error('Catalog unavailable'))
    .mockResolvedValueOnce(catalog)
  const workspace = setup()
  await expect(workspace.ensureScaffoldCatalog()).rejects.toThrow('Catalog unavailable')
  await expect(workspace.ensureScaffoldCatalog()).resolves.toEqual(catalog)
  await flushPromises()
  expect(ports.catalog).toHaveBeenCalledTimes(2)
  expect(shown(workspace).catalogBusy).toBe(false)
})

type Catalog = { projects: ProjectCatalogEntry[]; libraries: [] }

it('shows deletion failures and keeps the browser project in the library', async () => {
  ports.projects.mockResolvedValue({ projects: [entry('saved')], libraries: [] })
  ports.removeCatalog.mockRejectedValue(new Error('File is open'))
  const workspace = setup()
  await flushPromises()
  await workspace.removeFromCatalog('saved', true)
  await flushPromises()
  expect(shown(workspace).error).toBe('File is open')
  expect(shown(workspace).catalogProjects).toEqual([entry('saved')])
})

it('refreshes permission and validity after opening a saved browser folder', async () => {
  const saved = { ...entry('saved'), origin: 'fsa-direct' as const, locationKey: 'fsa:saved' }
  ports.projects
    .mockResolvedValueOnce({
      projects: [{ ...saved, permission: 'prompt', valid: false }],
      libraries: []
    })
    .mockResolvedValueOnce({
      projects: [{ ...saved, permission: 'granted', valid: true }],
      libraries: []
    })
  ports.openCatalog.mockResolvedValueOnce({ ...preparedProject('saved'), ...saved })
  const workspace = setup()
  await flushPromises()
  expect(shown(workspace).catalogProjects[0]?.permission).toBe('prompt')

  await workspace.openProject('saved')
  await flushPromises()
  expect(workspace.projectNow()?.id).toBe('saved')
  expect(shown(workspace).catalogProjects[0]).toMatchObject({
    permission: 'granted',
    valid: true
  })
  expect(ports.projects).toHaveBeenCalledTimes(2)
})

it('publishes saved browser cards before scanning finishes and keeps readiness tied to the scan', async () => {
  const scan = Promise.withResolvers<Catalog>()
  ports.projects.mockImplementation(({ onMetadata }) => {
    onMetadata({ projects: [entry('saved')], libraries: [] })
    return scan.promise
  })
  const workspace = setup()
  await flushPromises()
  expect(shown(workspace).catalogProjects.map(project => project.id)).toEqual(['saved'])
  expect(shown(workspace).catalog).toBe('refreshing')
  expect(shown(workspace).catalogBusy).toBe(true)
  expect(shown(workspace).loading).toBe(false)
  expect(ports.markStartup).not.toHaveBeenCalled()
  scan.resolve({ projects: [entry('saved'), entry('discovered')], libraries: [] })
  await flushPromises()
  expect(shown(workspace).catalogProjects.map(project => project.id)).toEqual([
    'saved',
    'discovered'
  ])
  expect(shown(workspace).catalogBusy).toBe(false)
  expect(ports.markStartup).toHaveBeenCalledWith('catalog-ready')
})

it('keeps the initial metadata state pending until saved browser metadata arrives', async () => {
  const scan = Promise.withResolvers<Catalog>()
  ports.projects.mockReturnValue(scan.promise)
  const workspace = setup()
  expect(shown(workspace).catalog).toBe('loading')
  expect(shown(workspace).catalogBusy).toBe(true)
  expect(shown(workspace).loading).toBe(false)
  scan.resolve({ projects: [], libraries: [] })
  await flushPromises()
  expect(shown(workspace).catalog).toBe('idle')
  expect(shown(workspace).catalogBusy).toBe(false)
})

it.each(['success', 'failure'] as const)(
  'ignores an older browser scan %s after a newer refresh',
  async outcome => {
    const oldScan = Promise.withResolvers<Catalog>()
    const newScan = Promise.withResolvers<Catalog>()
    ports.projects.mockReturnValueOnce(oldScan.promise).mockReturnValueOnce(newScan.promise)
    const workspace = setup()
    const refresh = workspace.refreshCatalog()
    newScan.resolve({ projects: [entry('latest')], libraries: [] })
    await refresh
    if (outcome === 'success') oldScan.resolve({ projects: [entry('stale')], libraries: [] })
    else oldScan.reject(new Error('Stale failure'))
    await flushPromises()
    expect(shown(workspace).catalogProjects.map(project => project.id)).toEqual(['latest'])
    expect(shown(workspace).catalogBusy).toBe(false)
    expect(shown(workspace).error).toBeNull()
  }
)

it('retains saved browser cards after a scan fails and permits a later refresh', async () => {
  ports.projects.mockImplementationOnce(async ({ onMetadata }) => {
    onMetadata({ projects: [entry('saved')], libraries: [] })
    throw new Error('Folder unavailable')
  })
  const workspace = setup()
  await flushPromises()
  expect(shown(workspace).catalogProjects).toEqual([entry('saved')])
  expect(shown(workspace).error).toBe('Folder unavailable')
  expect(shown(workspace).catalog).toBe('idle')
  expect(shown(workspace).catalogBusy).toBe(false)
  ports.projects.mockResolvedValue({ projects: [entry('recovered')], libraries: [] })
  await workspace.refreshCatalog()
  expect(shown(workspace).catalogProjects).toEqual([entry('recovered')])
  expect(shown(workspace).error).toBeNull()
})

it('preserves foreground failures when a background refresh succeeds', async () => {
  const scan = Promise.withResolvers<Catalog>()
  ports.projects.mockReturnValue(scan.promise)
  ports.catalog.mockRejectedValue(new Error('Creation unavailable'))
  const workspace = setup()
  await expect(workspace.ensureScaffoldCatalog()).rejects.toThrow('Creation unavailable')
  scan.resolve({ projects: [entry('saved')], libraries: [] })
  await flushPromises()
  expect(shown(workspace).error).toBe('Creation unavailable')
})

it('invalidates scans during foreground edits and refreshes without blocking the edit', async () => {
  const oldScan = Promise.withResolvers<Catalog>()
  const refreshScan = Promise.withResolvers<Catalog>()
  const save = Promise.withResolvers<undefined>()
  ports.projects
    .mockImplementationOnce(({ onMetadata }) => {
      onMetadata({ projects: [entry('saved')], libraries: [] })
      return oldScan.promise
    })
    .mockReturnValueOnce(refreshScan.promise)
  ports.favorite.mockReturnValue(save.promise)
  const workspace = setup()
  const toggle = workspace.toggleFavorite('saved')
  oldScan.resolve({ projects: [entry('stale')], libraries: [] })
  await flushPromises()
  expect(shown(workspace).catalogProjects).toEqual([entry('saved')])
  expect(ports.projects).toHaveBeenCalledOnce()
  save.resolve(undefined)
  await toggle
  expect(shown(workspace).catalogProjects[0]?.favorite).toBe(true)
  expect(ports.projects).toHaveBeenCalledTimes(2)
  expect(shown(workspace).catalogBusy).toBe(true)
  refreshScan.resolve({ projects: [{ ...entry('saved'), favorite: true }], libraries: [] })
  await flushPromises()
  expect(shown(workspace).catalogProjects[0]?.favorite).toBe(true)
})

it('ignores browser scan completion after unmount', async () => {
  const scan = Promise.withResolvers<Catalog>()
  ports.projects.mockReturnValue(scan.promise)
  const workspace = setup()
  mounted.pop()!.unmount()
  scan.resolve({ projects: [entry('late')], libraries: [] })
  await flushPromises()
  expect(shown(workspace).catalogProjects).toEqual([])
  expect(ports.markStartup).not.toHaveBeenCalled()
  expect(ports.scheduleIdleBuildWasmPrefetch).not.toHaveBeenCalled()
})

function nativeCatalog() {
  // Exercise the dynamically imported desktop adapter through its host boundary.
  vi.stubGlobal('__TAURI_INTERNALS__', {
    invoke: async (command: string, args?: unknown) => {
      if (command === 'pick_native_import_directory' || command === 'pick_project_directory')
        return ports.pickImport()
      if (command === 'take_startup_snapshot') return encodeFrame(await ports.prewarmed()).buffer
      // Service requests arrive as `salp_dispatch` frames and are answered as frames.
      const request = decodeFrame<Parameters<typeof nativeService>[0]>(args as Uint8Array)
      return encodeFrame(await nativeService(request)).buffer
    }
  })
  async function nativeService(request: {
    domain: string
    request: {
      type: string
      path?: string
      rootPath?: string
      entry?: unknown
      favorite?: boolean
    }
  }) {
    const { domain, request: payload } = request
    switch (payload.type) {
      case 'protocolInfo':
        return {
          domain,
          response: { type: 'protocolInfo', protocolVersion: PROTOCOL_VERSION, capabilities: [] }
        }
      case 'listRecent':
        return { domain, response: { type: 'recent', projects: await ports.recent() } }
      case 'listLibraries':
        return { domain, response: { type: 'libraries', libraries: await ports.libraries() } }
      case 'listFavorites':
        return { domain, response: { type: 'favorites', paths: await ports.favorites() } }
      case 'pathExists':
        return {
          domain,
          response: {
            type: 'exists',
            exists: await (payload.rootPath === ports.importParent
              ? ports.importExists(payload.path)
              : ports.exists(payload.path, payload.rootPath))
          }
        }
      case 'listEntries':
        return { domain, response: { type: 'entries', entries: await ports.list(payload.path) } }
      case 'readText':
        return { domain, response: { type: 'text', contents: await ports.readText(payload.path) } }
      case 'scaffold':
        await ports.scaffold()
        return {
          domain,
          response: {
            type: 'scaffolded',
            namespace: 'example',
            packTypes: ['behaviorPack']
          }
        }
      case 'findPacks':
        await ports.findPacks()
        return { domain, response: { type: 'paths', paths: ['Ruby BP'] } }
      case 'adoptPacks':
        await ports.adoptPacks(payload)
        return { domain, response: { type: 'paths', paths: ['config.json'] } }
      case 'saveRecent':
        await ports.saveRecent(payload.entry)
        return { domain, response: { type: 'empty' } }
      case 'removeRecent':
        return { domain, response: { type: 'empty' } }
      case 'setFavorite':
        await ports.setNativeFavorite(payload.path, payload.favorite)
        return { domain, response: { type: 'empty' } }
      case 'createDirectory':
        await ports.createDirectory(payload.rootPath, payload.path)
        return { domain, response: { type: 'empty' } }
      case 'removePath':
        await ports.remove(payload.rootPath, payload.path)
        return { domain, response: { type: 'empty' } }
      default:
        throw new Error(`Unexpected native request: ${payload.type}`)
    }
  }
  ports.runtime = 'tauri'
  ports.recent.mockResolvedValue([
    {
      id: 'native',
      name: 'Saved native project',
      path: '/library/projects/demo',
      createdAt: 1,
      lastOpenedAt: 2
    }
  ])
  ports.libraries.mockResolvedValue([
    { id: 'library', name: 'Library', path: '/library', createdAt: 1, lastUsedAt: 2 }
  ])
  ports.favorites.mockResolvedValue(['/library/projects/demo'])
}

it('publishes native recents before permission and directory checks finish', async () => {
  nativeCatalog()
  const permission = Promise.withResolvers<boolean>()
  const scan = Promise.withResolvers<Array<{ kind: string; name: string; path: string }>>()
  ports.exists.mockReturnValue(permission.promise)
  ports.list.mockReturnValue(scan.promise)
  const workspace = setup()
  await vi.dynamicImportSettled()
  await flushPromises()
  expect(shown(workspace).error).toBeNull()
  expect(shown(workspace).catalog).toBe('refreshing')
  expect(shown(workspace).catalogBusy).toBe(true)
  expect(shown(workspace).catalogProjects[0]).toMatchObject({
    id: 'native',
    favorite: true,
    libraryId: 'library',
    permission: 'unknown'
  })
  expect(shown(workspace).catalogProjects[0]?.valid).toBeUndefined()
  expect(shown(workspace).libraries[0]?.permission).toBe('unknown')
  expect(ports.list).not.toHaveBeenCalled()
  permission.resolve(true)
  await flushPromises()
  expect(ports.list).toHaveBeenCalledWith('projects')
  expect(shown(workspace).catalogProjects[0]?.name).toBe('Saved native project')
  scan.resolve([{ kind: 'directory', name: 'demo', path: 'projects/demo' }])
  await flushPromises()
  expect(shown(workspace).catalogProjects).toHaveLength(1)
  expect(shown(workspace).catalogProjects[0]).toMatchObject({
    id: 'native',
    name: 'Saved native project',
    favorite: true,
    valid: true,
    permission: 'granted'
  })
  expect(shown(workspace).catalogBusy).toBe(false)
  expect(ports.scheduleIdleBuildWasmPrefetch).not.toHaveBeenCalled()
})

it('reconciles a missing native library without dropping saved projects', async () => {
  nativeCatalog()
  ports.exists.mockResolvedValue(false)
  const workspace = setup()
  await flushPromises()
  expect(shown(workspace).catalogProjects[0]).toMatchObject({
    id: 'native',
    permission: 'missing',
    valid: false,
    error: 'Project folder is missing.'
  })
  expect(shown(workspace).libraries[0]?.permission).toBe('missing')
  expect(ports.list).not.toHaveBeenCalled()
  expect(shown(workspace).catalogBusy).toBe(false)
})

it('checks selected native project access while the catalog scan is still pending', async () => {
  nativeCatalog()
  const permission = Promise.withResolvers<boolean>()
  // Only the linked library check stays pending; the opened folder itself exists.
  ports.exists.mockImplementation((_path: string, root: string) =>
    root === '/library/projects/demo' ? Promise.resolve(true) : permission.promise
  )
  ports.openSession.mockRejectedValue(new Error('Permission denied'))
  const workspace = setup()
  await flushPromises()
  await workspace.openProject('native')
  expect(ports.openSession).toHaveBeenCalledWith(
    { kind: 'native', path: '/library/projects/demo' },
    { mode: 'debug' }
  )
  expect(workspace.projectNow()).toBeNull()
  expect(shown(workspace).error).toBe('Permission denied')
  expect(ports.saveRecent).not.toHaveBeenCalled()
  permission.resolve(true)
  await flushPromises()
})

it('marks a standalone native recent missing when its folder was deleted', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  ports.exists.mockImplementation(
    async (_path: string, root: string) => root !== '/library/projects/demo'
  )
  const workspace = setup()
  await flushPromises()
  expect(shown(workspace).catalogProjects[0]).toMatchObject({
    id: 'native',
    permission: 'missing',
    valid: false,
    error: 'Project folder is missing.'
  })
})

it('restores the remembered native project without repeating folder checks or the catalog scan', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  const session = { dispose: vi.fn(async () => {}), configure: vi.fn(async () => {}) }
  ports.openSession.mockResolvedValueOnce(session)
  const workspace = setup({ initialProjectId: 'native' })
  await expect(workspace.initialProjectPlan).resolves.toMatchObject({ id: 'native', valid: true })
  // The restore checked `config.json`; opening right after trusts that check.
  expect(ports.exists).toHaveBeenCalledExactlyOnceWith('config.json', '/library/projects/demo')
  await workspace.openProject('native')
  expect(workspace.projectNow()?.id).toBe('native')
  expect(ports.exists).not.toHaveBeenCalledWith('', '/library/projects/demo')
  await flushPromises()
  // Activating a listed project only reorders the recents in memory.
  expect(ports.recent).toHaveBeenCalledOnce()
  expect(shown(workspace).catalogProjects[0]?.lastOpenedAt).toBeGreaterThan(2)
})

it('restores from the folders the shell verified at launch without asking again', async () => {
  nativeCatalog()
  const recent = await ports.recent()
  ports.recent.mockClear()
  ports.prewarmed.mockResolvedValue({
    catalog: { recent, libraries: [], favorites: [] },
    selected: { id: 'native', path: '/library/projects/demo', recovery: null }
  })
  prebootNativeWorkspace('native')
  const workspace = setup({ initialProjectId: 'native' })
  await expect(workspace.initialProjectPlan).resolves.toMatchObject({ id: 'native', valid: true })
  expect(ports.exists).not.toHaveBeenCalledWith('config.json', '/library/projects/demo')
  expect(ports.recent).not.toHaveBeenCalled()
  await flushPromises()
})

it('refuses to open a native project whose folder was deleted after the scan', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  const workspace = setup()
  await flushPromises()
  expect(shown(workspace).catalogProjects[0]?.permission).toBe('granted')
  ports.exists.mockResolvedValue(false)
  await workspace.openProject('native')
  expect(ports.openSession).not.toHaveBeenCalled()
  expect(workspace.projectNow()).toBeNull()
  expect(shown(workspace).error).toContain('was moved or deleted')
  expect(shown(workspace).catalogProjects[0]).toMatchObject({
    permission: 'missing',
    valid: false
  })
})

it('points a missing standalone project at its new folder and moves its favorite', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  ports.exists.mockImplementation(
    async (_path: string, root: string) => root !== '/library/projects/demo'
  )
  const workspace = setup()
  await flushPromises()
  expect(shown(workspace).catalogProjects[0]?.permission).toBe('missing')
  ports.pickImport.mockResolvedValue('/moved/demo')
  ports.recent.mockResolvedValue([
    {
      id: 'native',
      name: 'Saved native project',
      path: '/moved/demo',
      createdAt: 1,
      lastOpenedAt: 2
    }
  ])
  ports.favorites.mockResolvedValue(['/moved/demo'])
  await workspace.locateProject('native')
  await flushPromises()
  expect(ports.saveRecent).toHaveBeenCalledWith({
    id: 'native',
    name: 'Saved native project',
    path: '/moved/demo',
    createdAt: 1,
    lastOpenedAt: 2
  })
  expect(ports.setNativeFavorite).toHaveBeenCalledWith('/moved/demo', true)
  expect(ports.setNativeFavorite).toHaveBeenCalledWith('/library/projects/demo', false)
  expect(shown(workspace).catalogProjects[0]).toMatchObject({
    id: 'native',
    locationKey: '/moved/demo',
    permission: 'granted',
    valid: true
  })
})

it('closes the open native project when its folder is gone after the window regains focus', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  const session = { dispose: vi.fn(async () => {}), configure: vi.fn(async () => {}) }
  ports.openSession.mockResolvedValueOnce(session)
  const workspace = setup()
  await flushPromises()
  await workspace.openProject('native')
  expect(workspace.projectNow()?.id).toBe('native')
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(workspace.projectNow()?.id).toBe('native')
  ports.exists.mockResolvedValue(false)
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(session.dispose).toHaveBeenCalled()
  expect(workspace.projectNow()).toBeNull()
  expect(shown(workspace).error).toContain('was moved or deleted')
  expect(shown(workspace).catalogProjects[0]?.permission).toBe('missing')
})

it('keeps a project open when the user declines closing it and does not ask again', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  const session = { dispose: vi.fn(async () => {}), configure: vi.fn(async () => {}) }
  ports.openSession.mockResolvedValueOnce(session)
  const closeMissingProject = vi.fn(async () => false)
  const workspace = setup({
    guard: (_, __, select) =>
      select((target, commit) => (target === 'missing' ? closeMissingProject() : commit()))
  })
  await flushPromises()
  await workspace.openProject('native')
  ports.exists.mockResolvedValue(false)
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(closeMissingProject).toHaveBeenCalledTimes(1)
  expect(session.dispose).not.toHaveBeenCalled()
  expect(workspace.projectNow()?.id).toBe('native')
  expect(shown(workspace).error).toContain('was moved or deleted')
})

it('keeps the open project when the folder check itself fails', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  const session = { dispose: vi.fn(async () => {}), configure: vi.fn(async () => {}) }
  ports.openSession.mockResolvedValueOnce(session)
  const workspace = setup()
  await flushPromises()
  await workspace.openProject('native')
  ports.exists.mockRejectedValue(new Error('volume busy'))
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(session.dispose).not.toHaveBeenCalled()
  expect(workspace.projectNow()?.id).toBe('native')
})

it('keeps the favorite when a missing project is located at its original path', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  ports.exists.mockResolvedValue(false)
  const workspace = setup()
  await flushPromises()
  ports.exists.mockResolvedValue(true)
  ports.pickImport.mockResolvedValue('/library/projects/demo')
  await workspace.locateProject('native')
  await flushPromises()
  expect(ports.saveRecent).toHaveBeenCalled()
  expect(ports.setNativeFavorite).not.toHaveBeenCalled()
})

it('refuses to locate a project in a folder without config.json or used by another project', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  ports.recent.mockResolvedValue([
    {
      id: 'native',
      name: 'Saved native project',
      path: '/library/projects/demo',
      createdAt: 1,
      lastOpenedAt: 2
    },
    { id: 'other', name: 'Other', path: '/other', createdAt: 1, lastOpenedAt: 1 }
  ])
  ports.exists.mockImplementation(async (_path: string, root: string) => root === '/other')
  const workspace = setup()
  await flushPromises()
  ports.pickImport.mockResolvedValue('/plain')
  await workspace.locateProject('native')
  expect(shown(workspace).error).toContain('no config.json')
  ports.pickImport.mockResolvedValue('/other')
  await workspace.locateProject('native')
  expect(shown(workspace).error).toContain('"Other" already uses that folder')
  expect(ports.saveRecent).not.toHaveBeenCalled()
})

it('switches the build mode in place without replacing the project or its documents', async () => {
  nativeCatalog()
  const session = { dispose: vi.fn(async () => {}), configure: vi.fn(async () => {}) }
  ports.openSession.mockResolvedValueOnce(session)
  const documents = createWorkspaceDocuments()
  const workspace = setup({ openProject: documents.activeProject })
  await flushPromises()
  await workspace.openProject('native')
  await flushPromises()
  const opened = workspace.projectNow()
  const projectChanged = vi.fn()
  const stop = workspace.subscribeProjectChange(projectChanged)
  documents.openInBackground({ path: 'shared.json', content: '{}' })
  const resource = documents.getResource('shared.json')!
  await resource.commit('{"dirty":true}', { allowInvalid: true })

  await workspace.setBuildProfile('release', 'production')
  expect(session.configure).toHaveBeenCalledWith({ profile: 'release' })
  expect(ports.openSession).toHaveBeenCalledOnce()
  expect(session.dispose).not.toHaveBeenCalled()
  expect(projectChanged).not.toHaveBeenCalled()
  expect(workspace.projectNow()).toBe(opened)
  expect(workspace.projectNow()?.buildMode).toBe('production')
  expect(shown(workspace).buildMode).toBe('production')
  expect(shown(workspace).loading).toBe(false)
  expect(documents.getResource('shared.json')).toBe(resource)
  stop()
  await workspace.clear()
})

it('keeps the active mode when the session cannot switch', async () => {
  nativeCatalog()
  const session = {
    dispose: vi.fn(async () => {}),
    configure: vi.fn(async () => {
      throw new Error('Cannot switch mode')
    })
  }
  ports.openSession.mockResolvedValueOnce(session)
  const workspace = setup()
  await flushPromises()
  await workspace.openProject('native')
  const active = workspace.projectNow()?.session
  await expect(workspace.setBuildProfile('release', 'production')).rejects.toThrow(
    'Cannot switch mode'
  )
  expect(shown(workspace).buildMode).toBe('debug')
  expect(shown(workspace).error).toBe('Cannot switch mode')
  expect(workspace.projectNow()?.session).toBe(active)
  await workspace.clear()
})

it('revokes project operations on unmount and drains canonical resources before releasing the session', async () => {
  nativeCatalog()
  const session = { dispose: vi.fn(async () => {}) }
  ports.openSession.mockResolvedValue(session)
  const documents = createWorkspaceDocuments()
  const workspace = setup({ openProject: documents.activeProject })
  await flushPromises()
  await workspace.openProject('native')
  documents.openInBackground({ path: 'shared.json', content: '{}' })
  const resource = documents.getResource('shared.json')!
  await resource.flush()
  const controller = documents.controller
  const operation = captureProjectOperation(() => workspace.projectNow(), documents)!
  const draining = Promise.withResolvers<undefined>()
  vi.spyOn(resource, 'flush').mockReturnValue(draining.promise)

  mounted.pop()!.unmount()
  expect(workspace.projectNow()).toBeNull()
  expect(operation.isCurrent()).toBe(false)
  await flushPromises()
  expect(session.dispose).not.toHaveBeenCalled()
  draining.resolve(undefined)
  await flushPromises()
  expect(controller.sources.active).toBe(false)
  expect(documents.resources.list()).toEqual([])
  expect(session.dispose).toHaveBeenCalledOnce()
})

it('releases a prepared project that finishes opening after unmount', async () => {
  nativeCatalog()
  const session = { dispose: vi.fn(async () => {}) }
  const preparing = Promise.withResolvers<typeof session>()
  ports.openSession.mockReturnValue(preparing.promise)
  const workspace = setup()
  await flushPromises()
  const opening = workspace.openProject('native')
  await vi.waitFor(() => expect(ports.openSession).toHaveBeenCalledOnce())
  mounted.pop()!.unmount()
  preparing.resolve(session)
  await opening
  expect(workspace.projectNow()).toBeNull()
  expect(session.dispose).toHaveBeenCalledOnce()
})

function preparedProject(id: string): OpenedProject {
  return {
    id,
    name: id,
    origin: 'opfs',
    locationKey: `opfs:projects/${id}`,
    buildMode: 'debug',
    fs: {} as OpenedProject['fs'],
    session: { dispose: vi.fn(async () => {}) } as unknown as OpenedProject['session']
  }
}

it('keeps the current project open while a browser archive imports, then activates and lists the new project', async () => {
  const current = preparedProject('current')
  const imported = preparedProject('imported')
  const ready = Promise.withResolvers<OpenedProject>()
  ports.importArchive.mockReturnValueOnce(ready.promise)
  ports.projects.mockResolvedValue({ projects: [entry('current')], libraries: [] })
  const workspace = setup()
  await flushPromises()
  await activate(workspace, current)
  const bytes = new Uint8Array([1, 2, 3])
  const importing = workspace.importArchive('Example.brproject', async () => bytes)
  await vi.waitFor(() => expect(ports.importArchive).toHaveBeenCalledOnce())
  expect(ports.importArchive).toHaveBeenCalledWith('Example.brproject', bytes, {
    mode: 'debug'
  })
  expect(workspace.projectNow()).toBe(current)
  expect(current.session.dispose).not.toHaveBeenCalled()
  expect(shown(workspace).loading).toBe(true)
  ports.projects.mockResolvedValue({
    projects: [entry('imported'), entry('current')],
    libraries: []
  })
  ready.resolve(imported)
  expect(await importing).toBe(imported)
  await flushPromises()
  expect(workspace.projectNow()).toBe(imported)
  expect(current.session.dispose).toHaveBeenCalledOnce()
  expect(imported.session.dispose).not.toHaveBeenCalled()
  expect(shown(workspace).catalogProjects.map(project => project.id)).toEqual([
    'imported',
    'current'
  ])
  expect(shown(workspace).loading).toBe(false)
  expect(shown(workspace).error).toBeNull()
})

it('stops loading when creating the first browser project fails', async () => {
  ports.createOpfs.mockRejectedValueOnce(new Error('OPFS project "test" already exists.'))
  ports.projects.mockResolvedValue({ projects: [], libraries: [] })
  const workspace = setup()
  await flushPromises()
  const result = await workspace.createBrowserProject({ name: 'test' } as ScaffoldOptions)
  expect(result).toMatchObject({ kind: 'failed', message: 'OPFS project "test" already exists.' })
  expect(workspace.projectNow()).toBeNull()
  expect(shown(workspace).loading).toBe(false)
})

it('keeps loading while another load is still running after a create fails', async () => {
  const pending = Promise.withResolvers<OpenedProject>()
  ports.createOpfs
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(new Error('OPFS project "test" already exists.'))
  ports.projects.mockResolvedValue({ projects: [], libraries: [] })
  const workspace = setup()
  await flushPromises()
  const first = workspace.createBrowserProject({ name: 'first' } as ScaffoldOptions)
  await vi.waitFor(() => expect(ports.createOpfs).toHaveBeenCalledOnce())
  await workspace.createBrowserProject({ name: 'test' } as ScaffoldOptions)
  expect(shown(workspace).loading).toBe(true)
  pending.resolve(preparedProject('first'))
  await first
  expect(shown(workspace).loading).toBe(false)
})

it.each(['failure', 'cancel'] as const)(
  'preserves the active browser project after archive import %s',
  async outcome => {
    const current = preparedProject('current')
    const cause =
      outcome === 'cancel'
        ? new DOMException('Cancelled', 'AbortError')
        : new Error('Invalid archive')
    ports.importArchive.mockRejectedValueOnce(cause)
    ports.projects.mockResolvedValue({ projects: [entry('current')], libraries: [] })
    const workspace = setup()
    await flushPromises()
    await activate(workspace, current)
    const importing = workspace.importArchive('Example.mcaddon', async () => new Uint8Array())
    if (outcome === 'failure') await expect(importing).rejects.toBe(cause)
    else await expect(importing).resolves.toBeNull()
    await flushPromises()
    expect(workspace.projectNow()).toBe(current)
    expect(current.session.dispose).not.toHaveBeenCalled()
    expect(shown(workspace).catalogProjects.map(project => project.id)).toEqual(['current'])
    expect(shown(workspace).error).toBe(outcome === 'failure' ? 'Invalid archive' : null)
    expect(shown(workspace).loading).toBe(false)
  }
)

it('disposes a browser archive candidate if the workspace closes before import finishes', async () => {
  const current = preparedProject('current')
  const imported = preparedProject('imported')
  const ready = Promise.withResolvers<OpenedProject>()
  ports.importArchive.mockReturnValueOnce(ready.promise)
  const workspace = setup()
  await flushPromises()
  await activate(workspace, current)
  const importing = workspace.importArchive('Example.mcpack', async () => new Uint8Array())
  await vi.waitFor(() => expect(ports.importArchive).toHaveBeenCalledOnce())
  await workspace.clear()
  ready.resolve(imported)
  expect(await importing).toBeNull()
  expect(workspace.projectNow()).toBeNull()
  expect(current.session.dispose).toHaveBeenCalledOnce()
  expect(imported.session.dispose).toHaveBeenCalledOnce()
})

it('keeps Unix projects with literal backslashes separate from nested paths', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  ports.pickImport.mockResolvedValue('/library\\projects/demo')
  ports.openSession.mockResolvedValueOnce({ dispose: vi.fn(async () => {}) })
  const workspace = setup()
  await flushPromises()
  await workspace.openFolder()
  expect(ports.saveRecent).toHaveBeenCalledWith(
    expect.objectContaining({
      id: expect.not.stringMatching(/^native$/),
      path: '/library\\projects/demo'
    })
  )
})

it('leaves a native project removed while it opens out of the recent projects', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  const session = Promise.withResolvers<{ dispose(): Promise<void> }>()
  ports.openSession.mockReturnValueOnce(session.promise)
  const workspace = setup()
  await flushPromises()
  const opening = workspace.openProject('native')
  await vi.waitFor(() => expect(ports.openSession).toHaveBeenCalledOnce())
  await workspace.removeFromCatalog('native')
  session.resolve({ dispose: vi.fn(async () => {}) })
  await opening
  await flushPromises()
  expect(workspace.projectNow()).toBeNull()
  expect(ports.saveRecent).not.toHaveBeenCalled()
})

it('preserves the active project when the native archive destination picker is cancelled', async () => {
  nativeCatalog()
  ports.pickImport.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'))
  const current = preparedProject('current')
  const workspace = setup()
  await flushPromises()
  await activate(workspace, current)
  await expect(
    workspace.importArchive('Example.mcaddon', async () => new Uint8Array())
  ).resolves.toBeNull()
  expect(workspace.projectNow()).toBe(current)
  expect(current.session.dispose).not.toHaveBeenCalled()
  expect(ports.createDirectory).not.toHaveBeenCalled()
  expect(ports.importMcaddon).not.toHaveBeenCalled()
  expect(ports.openSession).not.toHaveBeenCalled()
  expect(ports.saveRecent).not.toHaveBeenCalled()
  expect(shown(workspace).error).toBeNull()
  expect(shown(workspace).loading).toBe(false)
})

it.each([
  ['/imports', '/imports/Example (3)'],
  ['C:\\Imports', 'C:\\Imports\\Example (3)'],
  ['/', '/Example (3)'],
  ['/tmp/a\\b', '/tmp/a\\b/Example (3)']
])(
  'creates a unique native archive project beneath %s and activates it after import',
  async (parent, path) => {
    nativeCatalog()
    ports.importParent = parent
    ports.importExists.mockImplementation(async path => ['Example', 'Example (2)'].includes(path))
    const complete = Promise.withResolvers<string[]>()
    ports.importMcaddon.mockReturnValueOnce(complete.promise)
    const current = preparedProject('current')
    const session = { dispose: vi.fn(async () => {}) }
    ports.openSession.mockResolvedValueOnce(session)
    ports.saveRecent.mockImplementationOnce(async recent =>
      ports.recent.mockResolvedValue([recent])
    )
    const workspace = setup()
    await flushPromises()
    await activate(workspace, current)
    const bytes = new Uint8Array([1, 2, 3])
    const importing = workspace.importArchive('Example.mcaddon', async () => bytes)
    await vi.waitFor(() => expect(ports.importMcaddon).toHaveBeenCalledOnce())
    expect(ports.importExists.mock.calls.map(call => call[0])).toEqual([
      'Example',
      'Example (2)',
      'Example (3)'
    ])
    expect(ports.createDirectory).toHaveBeenCalledExactlyOnceWith(parent, 'Example (3)')
    expect(ports.importMcaddon).toHaveBeenCalledExactlyOnceWith({ rootPath: path, bytes })
    expect(
      taskProgress.tasks().find(task => task.label === 'Import Example.mcaddon')
    ).toMatchObject({ detail: 'Extracting archive into a new project' })
    expect(ports.openSession).not.toHaveBeenCalled()
    expect(workspace.projectNow()).toBe(current)
    expect(current.session.dispose).not.toHaveBeenCalled()
    complete.resolve(['config.json'])
    const activated = await importing
    await flushPromises()
    expect(ports.openSession).toHaveBeenCalledExactlyOnceWith(
      { kind: 'native', path },
      { mode: 'debug' }
    )
    expect(ports.saveRecent).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Example (3)', path })
    )
    expect(
      taskProgress.tasks().some(task => task.label === 'Import Example.mcaddon' && !task.error)
    ).toBe(false)
    expect(workspace.projectNow()).toMatchObject({
      name: 'Example (3)',
      origin: 'native',
      locationKey: path,
      session
    })
    expect(activated).toBe(workspace.projectNow())
    expect(shown(workspace).catalogProjects).toContainEqual(
      expect.objectContaining({ name: 'Example (3)', locationKey: path })
    )
    expect(current.session.dispose).toHaveBeenCalledOnce()
    expect(session.dispose).not.toHaveBeenCalled()
    expect(ports.remove).not.toHaveBeenCalled()
    expect(shown(workspace).loading).toBe(false)
  }
)

it('removes only the new native destination and keeps the active project when archive import fails', async () => {
  nativeCatalog()
  ports.importExists.mockImplementation(async path => path === 'Example')
  ports.importMcaddon.mockRejectedValueOnce(new Error('Unsafe archive path'))
  const current = preparedProject('current')
  const workspace = setup()
  await flushPromises()
  await activate(workspace, current)
  await expect(
    workspace.importArchive('Example.mcaddon', async () => new Uint8Array())
  ).rejects.toThrow('Unsafe archive path')
  expect(ports.createDirectory).toHaveBeenCalledExactlyOnceWith('/imports', 'Example (2)')
  expect(ports.remove).toHaveBeenCalledExactlyOnceWith('/imports', 'Example (2)')
  expect(ports.openSession).not.toHaveBeenCalled()
  expect(ports.saveRecent).not.toHaveBeenCalled()
  expect(workspace.projectNow()).toBe(current)
  expect(current.session.dispose).not.toHaveBeenCalled()
  expect(shown(workspace).error).toBe('Unsafe archive path')
  expect(shown(workspace).loading).toBe(false)
})

it('releases an imported native session if saving its catalog identity fails before activation', async () => {
  nativeCatalog()
  const current = preparedProject('current')
  const session = { dispose: vi.fn(async () => {}) }
  ports.openSession.mockResolvedValueOnce(session)
  ports.saveRecent.mockRejectedValueOnce(new Error('Cannot save recent projects'))
  const workspace = setup()
  await flushPromises()
  await activate(workspace, current)
  await expect(
    workspace.importArchive('Example.mcaddon', async () => new Uint8Array())
  ).rejects.toThrow('Cannot save recent projects')
  expect(session.dispose).toHaveBeenCalledOnce()
  expect(workspace.projectNow()).toBe(current)
  expect(current.session.dispose).not.toHaveBeenCalled()
  expect(ports.remove).not.toHaveBeenCalled()
  expect(shown(workspace).error).toBe('Cannot save recent projects')
  expect(shown(workspace).loading).toBe(false)
})

it('publishes project departure synchronously before session release can await', async () => {
  nativeCatalog()
  const gate = Promise.withResolvers<undefined>()
  const session = { dispose: vi.fn(() => gate.promise) }
  ports.openSession.mockResolvedValue(session)
  const workspace = setup()
  await flushPromises()
  await workspace.openProject('native')
  const previous = workspace.projectNow()!
  const changed = vi.fn()
  const stop = workspace.subscribeProjectChange(changed)
  try {
    const closing = workspace.clear()
    expect(workspace.projectNow()).toBeNull()
    expect(changed).toHaveBeenCalledExactlyOnceWith(previous, null)
    expect(session.dispose).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(session.dispose).toHaveBeenCalledOnce())
    gate.resolve(undefined)
    await closing
  } finally {
    gate.resolve(undefined)
    stop()
  }
})

it('resolves an absent remembered workspace before catalog metadata arrives', async () => {
  const scan = Promise.withResolvers<Catalog>()
  ports.projects.mockReturnValue(scan.promise)
  const workspace = setup({ initialProjectId: null })
  await expect(workspace.initialProjectPlan).resolves.toBeNull()
  expect(shown(workspace).catalog).toBe('loading')
  expect(shown(workspace).catalogBusy).toBe(true)
  expect(ports.inspect).not.toHaveBeenCalled()
  scan.resolve({ projects: [], libraries: [] })
  await flushPromises()
})

it('verifies only the remembered browser project before unrelated catalog discovery', async () => {
  const check = Promise.withResolvers<ReturnType<typeof checked>>()
  const scan = Promise.withResolvers<Catalog>()
  const discovery = vi.fn()
  const saved = entry('remembered')
  ports.inspect.mockReturnValue(check.promise)
  ports.projects.mockImplementation(async ({ onMetadata }) => {
    await onMetadata({ projects: [saved, entry('unrelated')], libraries: [] })
    discovery()
    return scan.promise
  })
  const workspace = setup({ initialProjectId: saved.id })
  await flushPromises()
  expect(ports.inspect).toHaveBeenCalledExactlyOnceWith(saved)
  expect(discovery).not.toHaveBeenCalled()
  check.resolve(checked({ ...saved, valid: true }))
  await expect(workspace.initialProjectPlan).resolves.toMatchObject({
    id: 'remembered',
    valid: true
  })
  // It waits until the restored project leaves the main thread idle.
  await vi.waitFor(() => expect(discovery).toHaveBeenCalledOnce())
  expect(shown(workspace).catalogBusy).toBe(true)
  scan.resolve({ projects: [saved, entry('unrelated')], libraries: [] })
  await flushPromises()
})

it('restores a browser project from one check and leaves the running scan alone', async () => {
  const saved = entry('remembered')
  const scan = Promise.withResolvers<Catalog>()
  let signal: AbortSignal | undefined
  ports.projects.mockImplementation(async options => {
    signal = options.signal
    await options.onMetadata({ projects: [saved], libraries: [] })
    return scan.promise
  })
  const session = { dispose: vi.fn(async () => {}) }
  ports.openCatalog.mockImplementation(async id => ({
    ...saved,
    id,
    fs: {},
    session,
    buildMode: 'debug'
  }))
  const workspace = setup({ initialProjectId: saved.id })
  await workspace.initialProjectPlan
  await workspace.openProject(saved.id)
  await flushPromises()
  expect(ports.inspect).toHaveBeenCalledOnce()
  expect(ports.openCatalog).toHaveBeenCalledExactlyOnceWith(
    saved.id,
    { mode: 'debug' },
    await ports.inspect.mock.results[0]!.value
  )
  expect(ports.projects).toHaveBeenCalledOnce()
  expect(signal!.aborted).toBe(false)
  expect(shown(workspace).catalogProjects[0]!.lastOpenedAt).toBeGreaterThan(saved.lastOpenedAt)
  scan.resolve({ projects: [saved], libraries: [] })
  await flushPromises()

  expect(shown(workspace).catalogProjects[0]!.lastOpenedAt).toBeGreaterThan(saved.lastOpenedAt)

  // The user opening it again is a new question.
  await workspace.openProject(saved.id)
  await flushPromises()
  expect(ports.openCatalog).toHaveBeenLastCalledWith(saved.id, { mode: 'debug' }, undefined)
  expect(ports.projects).toHaveBeenCalledTimes(2)
})

it('reads a browser project again if its check is from long before the restore', async () => {
  const saved = entry('remembered')
  ports.inspect.mockResolvedValue({
    ...checked({ ...saved, valid: true }),
    checkedAt: Date.now() - 6_000
  })
  ports.projects.mockImplementation(async ({ onMetadata }) => {
    const metadata = { projects: [saved], libraries: [] }
    await onMetadata(metadata)
    return metadata
  })
  const workspace = setup({ initialProjectId: saved.id })
  await workspace.initialProjectPlan
  await workspace.openProject(saved.id)
  expect(ports.openCatalog).toHaveBeenCalledExactlyOnceWith(saved.id, { mode: 'debug' }, undefined)
})

it('does not restore a saved grant that now requires a user gesture', async () => {
  const saved = entry('remembered')
  ports.inspect.mockResolvedValue(checked({ ...saved, permission: 'prompt', valid: true }))
  ports.projects.mockImplementation(async ({ onMetadata }) => {
    const metadata = { projects: [saved], libraries: [] }
    await onMetadata(metadata)
    return metadata
  })
  const workspace = setup({ initialProjectId: saved.id })
  await expect(workspace.initialProjectPlan).resolves.toBeNull()
  expect(ports.openSession).not.toHaveBeenCalled()
})

function nativeFolderChoices() {
  nativeCatalog()
  ports.pickImport.mockResolvedValueOnce('/packs/Ruby').mockResolvedValueOnce('/packs/Other')
  ports.exists.mockImplementation(async (_path, root) => root !== '/packs/Ruby')
  ports.openSession.mockResolvedValue({ dispose: vi.fn(async () => {}) })
}

it('ignores packs found after another folder was chosen', async () => {
  nativeFolderChoices()
  const scan = Promise.withResolvers<void>()
  ports.findPacks.mockReturnValueOnce(scan.promise)
  const confirmFolderSetup = vi.fn(async () => true)
  const workspace = setup({ confirmFolderSetup })
  await flushPromises()
  const first = workspace.openFolder()
  await vi.waitFor(() => expect(ports.findPacks).toHaveBeenCalledOnce())
  await workspace.openFolder()
  scan.resolve()
  await first
  expect(confirmFolderSetup).not.toHaveBeenCalled()
  expect(ports.adoptPacks).not.toHaveBeenCalled()
  expect(ports.openSession).toHaveBeenCalledOnce()
  expect(shown(workspace).error).toBeNull()
})

it('dismisses the setup question when another folder opens', async () => {
  nativeFolderChoices()
  const prompt = mountOwner(useFolderSetupPrompt)
  mounted.push(prompt)
  const workspace = setup({ confirmFolderSetup: prompt.value.ask })
  await flushPromises()
  const first = workspace.openFolder()
  await vi.waitFor(() => expect(prompt.value.requestNow()?.name).toBe('Ruby'))
  await workspace.openFolder()
  expect(prompt.value.requestNow()).toBeNull()
  await first
  expect(ports.adoptPacks).not.toHaveBeenCalled()
})

it('asks before making a picked folder of packs a project', async () => {
  nativeCatalog()
  ports.pickImport.mockResolvedValue('/packs/Ruby')
  ports.exists.mockImplementation(async (_path, root) => root !== '/packs/Ruby')
  ports.openSession.mockResolvedValue({ dispose: vi.fn(async () => {}) })
  const confirmFolderSetup = vi.fn(async () => false)
  const workspace = setup({ confirmFolderSetup })
  await flushPromises()
  await workspace.openFolder()
  expect(confirmFolderSetup).toHaveBeenCalledExactlyOnceWith(
    { name: 'Ruby', packs: ['Ruby BP'] },
    expect.any(AbortSignal)
  )
  expect(ports.adoptPacks).not.toHaveBeenCalled()
  expect(ports.openSession).not.toHaveBeenCalled()
  expect(shown(workspace).error).toBeNull()

  confirmFolderSetup.mockResolvedValue(true)
  await workspace.openFolder()
  expect(ports.adoptPacks).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ rootPath: '/packs/Ruby', name: 'Ruby' })
  )
  expect(ports.openSession).toHaveBeenCalledOnce()
})

it('tracks native project scaffolding only after the destination picker returns', async () => {
  nativeCatalog()
  const picked = Promise.withResolvers<string>(),
    scaffolded = Promise.withResolvers<void>()
  ports.pickImport.mockReturnValueOnce(picked.promise)
  ports.scaffold.mockReturnValueOnce(scaffolded.promise)
  ports.openSession.mockResolvedValueOnce({ dispose: vi.fn(async () => {}) })
  const workspace = setup()
  await flushPromises()
  const creating = workspace.createNativeProject({
    name: 'Created example',
    packTypes: ['behaviorPack'],
    behaviorPackDependsOnResourcePack: false,
    resourcePackDependsOnBehaviorPack: false,
    description: '',
    author: '',
    targetVersion: '1.26.50',
    experimentalGameplay: {},
    individualFiles: [],
    addManifestMetadata: false,
    bdsProject: false
  })
  await vi.waitFor(() => expect(ports.pickImport).toHaveBeenCalled())
  expect(taskProgress.tasks().some(task => task.label === 'Create Created example')).toBe(false)
  picked.resolve('/projects/new')
  await vi.waitFor(() => expect(ports.scaffold).toHaveBeenCalledOnce())
  expect(taskProgress.tasks().find(task => task.label === 'Create Created example')).toMatchObject({
    detail: 'Scaffolding project files'
  })
  scaffolded.resolve()
  await creating
  await flushPromises()
  expect(taskProgress.tasks().some(task => task.label === 'Create Created example')).toBe(false)
})

it('switches the open session to a profile in place and keeps the old one when it cannot', async () => {
  nativeCatalog()
  const session = {
    dispose: vi.fn(async () => {}),
    configure: vi.fn(async (configuration: { profile?: string }) => {
      if (configuration.profile === 'broken') throw new Error('Unknown profile `broken`')
    })
  }
  ports.openSession.mockResolvedValueOnce(session)
  const workspace = setup()
  await flushPromises()
  await workspace.openProject('native')
  const opened = workspace.projectNow()

  await workspace.setBuildProfile('dist', 'production')
  expect(session.configure).toHaveBeenCalledWith({ profile: 'dist' })
  expect(ports.openSession).toHaveBeenCalledOnce()
  expect(workspace.projectNow()).toBe(opened)
  expect(shown(workspace).buildProfile).toBe('dist')
  expect(shown(workspace).buildMode).toBe('production')
  expect(workspace.projectNow()?.buildMode).toBe('production')

  await expect(workspace.setBuildProfile('broken', 'debug')).rejects.toThrow('Unknown profile')
  expect(shown(workspace).buildProfile).toBe('dist')
  expect(shown(workspace).buildMode).toBe('production')
  await workspace.clear()
})

it('keeps the open project when the user wants to stay after the next one has loaded', async () => {
  nativeCatalog()
  const first = { dispose: vi.fn(async () => {}) }
  const second = { dispose: vi.fn(async () => {}) }
  ports.openSession.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const confirmReplace = vi.fn(async () => true)
  const workspace = setup({
    guard: (_, __, select) => select(async (_, commit) => (await confirmReplace()) && commit())
  })
  await flushPromises()
  await workspace.openProject('native')
  const opened = workspace.projectNow()
  expect(opened).not.toBeNull()
  confirmReplace.mockResolvedValueOnce(false)
  await workspace.openProject('native')
  expect(shown(workspace)).toMatchObject({ loading: false, error: null })
  expect(workspace.projectNow()).toBe(opened)
  expect(first.dispose).not.toHaveBeenCalled()
  expect(second.dispose).toHaveBeenCalledOnce()
})

it.each(['folder', 'new project', 'import'])(
  'still opens a slow project if the picker for a %s is cancelled meanwhile',
  async kind => {
    nativeCatalog()
    const session = Promise.withResolvers<{ dispose: () => Promise<void> }>()
    ports.openSession.mockReturnValueOnce(session.promise)
    ports.pickImport.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'))
    const workspace = setup()
    await flushPromises()
    const opening = workspace.openProject('native')
    await vi.waitFor(() => expect(ports.openSession).toHaveBeenCalledOnce())
    if (kind === 'folder') await workspace.openFolder()
    else if (kind === 'import')
      await workspace.importArchive('a.mcaddon', async () => new Uint8Array())
    else await workspace.createNativeProject({ name: 'New' } as never)
    expect(ports.pickImport).toHaveBeenCalledOnce()
    session.resolve({ dispose: vi.fn(async () => {}) })
    await opening
    expect(workspace.projectNow()?.id).toBe('native')
  }
)

it('ignores a folder picked after the window closes', async () => {
  nativeCatalog()
  const picked = Promise.withResolvers<string>()
  ports.pickImport.mockReturnValueOnce(picked.promise)
  ports.openSession.mockResolvedValueOnce({ dispose: vi.fn(async () => {}) })
  const workspace = setup()
  await flushPromises()
  const opening = workspace.openFolder()
  await vi.waitFor(() => expect(ports.pickImport).toHaveBeenCalledOnce())
  mounted.pop()!.unmount()
  picked.resolve('/packs/late')
  await opening
  expect(ports.openSession).not.toHaveBeenCalled()
  expect(workspace.projectNow()).toBeNull()
})

it('keeps the mode a native session opened with if the current project changes meanwhile', async () => {
  nativeCatalog()
  const workspace = setup()
  await flushPromises()
  const first = preparedProject('first')
  first.session.configure = vi.fn(async () => {})
  await activate(workspace, first)
  const pending = Promise.withResolvers<{ dispose(): Promise<void> }>()
  ports.openSession.mockReturnValueOnce(pending.promise)
  ports.pickImport.mockResolvedValueOnce('/packs/next')
  const opening = workspace.openFolder()
  await vi.waitFor(() => expect(ports.openSession).toHaveBeenCalledOnce())
  expect(ports.openSession.mock.calls[0]![1]).toEqual({ mode: 'debug' })
  await workspace.setBuildProfile('ship', 'production')
  pending.resolve({ dispose: vi.fn(async () => {}) })
  await opening
  expect(workspace.projectNow()?.buildMode).toBe('debug')
})

it('shows only the profile applied to the newly opened project', async () => {
  const workspace = setup()
  const first = preparedProject('first')
  first.session.configure = vi.fn(async () => {})
  await activate(workspace, first)
  await workspace.setBuildProfile('ship', 'production')
  expect(shown(workspace).buildProfile).toBe('ship')
  await activate(workspace, preparedProject('next'))
  expect(shown(workspace)).toMatchObject({ buildProfile: 'dev', buildMode: 'debug' })
})

it('asks before reading an archive or showing a folder picker', async () => {
  nativeCatalog()
  const read = vi.fn(async () => new Uint8Array())
  const before = vi.fn(async () => false)
  const workspace = setup({
    guard: before
  })
  await workspace.openFolder()
  await workspace.importArchive('example.mcaddon', read)
  expect(before).toHaveBeenCalledTimes(2)
  expect(read).not.toHaveBeenCalled()
  expect(ports.pickImport).not.toHaveBeenCalled()
  expect(ports.importArchive).not.toHaveBeenCalled()
})
it('cancels removing an open project before its files leave the catalog', async () => {
  ports.projects.mockResolvedValue({ projects: [entry('saved')], libraries: [] })
  const opened = preparedProject('saved')
  const workspace = setup({
    guard: (_, __, select) => select(async () => false)
  })
  await flushPromises()
  await activate(workspace, opened)
  await workspace.removeFromCatalog('saved', true)
  expect(ports.removeCatalog).not.toHaveBeenCalled()
  expect(workspace.projectNow()).toBe(opened)
  expect(opened.session.dispose).not.toHaveBeenCalled()
})

it('blocks reopening during disposal and deletion, then restores the project on failure', async () => {
  ports.projects.mockResolvedValue({ projects: [entry('saved')], libraries: [] })
  const workspace = setup()
  await flushPromises()
  const opened = preparedProject('saved')
  const disposed = Promise.withResolvers<void>()
  const removed = Promise.withResolvers<void>()
  vi.mocked(opened.session.dispose).mockReturnValue(disposed.promise)
  ports.removeCatalog.mockReturnValue(removed.promise)
  ports.openCatalog.mockResolvedValue(preparedProject('saved'))
  await activate(workspace, opened)
  const removal = workspace.removeFromCatalog('saved', true)
  await vi.waitFor(() => expect(opened.session.dispose).toHaveBeenCalledOnce())
  const reopening = workspace.openProject('saved')
  disposed.resolve()
  await vi.waitFor(() => expect(ports.removeCatalog).toHaveBeenCalledWith('saved', true))
  await Promise.all([reopening, workspace.openProject('saved')])
  removed.reject(new Error('File is open'))
  await removal
  expect(ports.openCatalog).toHaveBeenCalledOnce()
  expect(workspace.projectNow()?.id).toBe('saved')
  expect(shown(workspace).error).toBe('File is open')
  await workspace.openProject('saved')
  expect(ports.openCatalog).toHaveBeenCalledTimes(2)
})

it('rejects a catalog candidate that finishes preparing after its files were deleted', async () => {
  const workspace = setup()
  const ready = Promise.withResolvers<OpenedProject>()
  ports.openCatalog.mockReturnValue(ready.promise)
  const opening = workspace.openProject('saved')
  await workspace.removeFromCatalog('saved', true)
  const stale = preparedProject('saved')
  ready.resolve(stale)
  await opening
  expect(workspace.projectNow()).toBeNull()
  expect(stale.session.dispose).toHaveBeenCalledOnce()
})

it('keeps a newer selection when deletion of the previous project fails', async () => {
  const workspace = setup()
  const removed = Promise.withResolvers<void>()
  ports.removeCatalog.mockReturnValue(removed.promise)
  await activate(workspace, preparedProject('saved'))
  const removal = workspace.removeFromCatalog('saved', true)
  await vi.waitFor(() => expect(ports.removeCatalog).toHaveBeenCalledOnce())
  const next = preparedProject('other')
  await activate(workspace, next)
  removed.reject(new Error('File is open'))
  await removal
  expect(ports.openCatalog).not.toHaveBeenCalled()
  expect(workspace.projectNow()).toBe(next)
})

it('ignores a late catalog failure after a different project opens', async () => {
  const workspace = setup()
  const pending = Promise.withResolvers<OpenedProject>()
  ports.openCatalog.mockReturnValueOnce(pending.promise)
  const opening = workspace.openProject('old')
  const next = preparedProject('next')
  await activate(workspace, next)
  pending.reject(new Error('Old project unavailable'))
  await opening
  expect(workspace.projectNow()).toBe(next)
  expect(shown(workspace).error).toBeNull()
})

it('does not retry the removed project after a newer selection already failed', async () => {
  const workspace = setup()
  const removed = Promise.withResolvers<void>()
  ports.removeCatalog.mockReturnValue(removed.promise)
  await activate(workspace, preparedProject('saved'))
  const removal = workspace.removeFromCatalog('saved', true)
  await vi.waitFor(() => expect(ports.removeCatalog).toHaveBeenCalledOnce())
  ports.openCatalog.mockRejectedValueOnce(new Error('Cannot open other project'))
  await workspace.openProject('other')
  removed.reject(new Error('File is open'))
  await removal
  expect(ports.openCatalog).toHaveBeenCalledOnce()
  expect(workspace.projectNow()).toBeNull()
})

it('skips the native destination picker when a newer selection supersedes an archive read', async () => {
  nativeCatalog()
  const workspace = setup()
  await flushPromises()
  const bytes = Promise.withResolvers<Uint8Array>()
  ports.pickImport.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'))
  const importing = workspace.importArchive('old.mcaddon', () => bytes.promise)
  await activate(workspace, preparedProject('next'))
  bytes.resolve(new Uint8Array())
  expect(await importing).toBeNull()
  expect(ports.pickImport).not.toHaveBeenCalled()
})

it('stops a superseded native open after its folder check', async () => {
  nativeCatalog()
  ports.libraries.mockResolvedValue([])
  const workspace = setup()
  await flushPromises()
  const exists = Promise.withResolvers<boolean>()
  ports.exists.mockClear().mockReturnValueOnce(exists.promise)
  ports.openSession.mockResolvedValue({ dispose: vi.fn(async () => {}) })
  const opening = workspace.openProject('native')
  await vi.waitFor(() => expect(ports.exists).toHaveBeenCalledOnce())
  await activate(workspace, preparedProject('next'))
  exists.resolve(true)
  await opening
  expect(ports.openSession).not.toHaveBeenCalled()
})
