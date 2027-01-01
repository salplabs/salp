// @vitest-environment jsdom
import type { ExplorerHost } from '~/workbench/explorer/explorerHost'
import type { SourceControlHost } from '~/workbench/sourceControl/sourceControlHost'
import type { SearchHost } from '~/workbench/search/searchHost'
import type { WorldsHost } from '~/minecraft/worlds/worlds'
import type { ExtensionsHost } from '~/extensions/extensionsHost'
import { whenSettled } from '~/shared/settled'
import { createLatePart } from '~/shared/latePart'
import { createLifetime } from '~/shared/owner'
import { createSignal } from '@solidjs/signals'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  GitHistoryEntry,
  GitPublishOutcome,
  GitPublishPlan,
  GitStatus,
  ProjectFileSystem
} from '@salplabs/ide-runtime/protocol'
import { captureOwnedOperation } from '@salplabs/ide-core/workspace'
import type { SidebarHost, SidebarProjectOperation } from './sidebarHost'
import type { AgentController } from '~/workbench/agent/agentController'
import { createSearch } from '~/workbench/search/search'
import { createSourceControl } from '~/workbench/sourceControl/sourceControl'
import { followChanges } from '../../../test/testState'
import { createAgentThreads } from '~/workbench/agent/threads/agentThreads'
import { bundledExtensions } from '~/extensions/bundled'
import { createExtensions } from '~/extensions/extensions'
import { createPanels } from './panels'
import { createWorlds } from '~/minecraft/worlds/worlds'
import { createUiExtensionHost } from '@salplabs/ide-extension-api'

it('lists built-in UI extensions in Extensions and controls their existing lifetime', async () => {
  const test = fixture()
  const ui = createUiExtensionHost()
  ui.install(
    {
      id: 'vanilla',
      name: 'Vanilla packs',
      version: '1',
      icon: 'i-mdi-minecraft',
      contributes: { ui: { path: 'extension.ts' } }
    },
    () => {}
  )
  await ui.enable('vanilla')
  const { model } = test.setup(() => createExtensions({ ...test.options, uiExtensions: ui }))
  await whenSettled()
  expect(model.rows().bundled).toContainEqual(
    expect.objectContaining({
      key: 'bundled:vanilla',
      icon: 'i-mdi-minecraft',
      enabled: true
    })
  )
  model.enable('bundled:vanilla', false)
  await whenSettled()
  expect(ui.getSnapshot().extensions[0]?.enabled).toBe(false)
  ui.dispose()
})

const runtime = vi.hoisted(() => ({
  list: vi.fn(),
  listNative: vi.fn(),
  worldIcon: vi.fn(async (_project: string, _path: string) => null),
  plan: vi.fn(),
  execute: vi.fn(),
  deleteWorld: vi.fn(),
  launch: vi.fn(),
  bds: {
    worlds: vi.fn(async (): Promise<import('@salplabs/ide-runtime/protocol').BdsWorlds> => ({
      worlds: [],
      sources: []
    })),
    selectWorld: vi.fn(async () => ({ worlds: [], sources: [] })),
    pushWorld: vi.fn(async () => ({ worlds: [], sources: [] })),
    deleteWorld: vi.fn(async () => ({ worlds: [], sources: [] }))
  }
}))
vi.mock('@salplabs/ide-runtime/browser', () => ({
  listConfiguredWorlds: runtime.list,
  openMinecraftWorld: runtime.launch
}))
vi.mock('@salplabs/ide-runtime/desktop', () => ({
  listNativeWorlds: runtime.listNative,
  planNativeWorldSync: runtime.plan,
  executeNativeWorldSync: runtime.execute,
  deleteConfiguredWorld: runtime.deleteWorld,
  deleteInstalledWorld: runtime.deleteWorld,
  loadNativeWorldIcon: runtime.worldIcon,
  nativeBdsServer: runtime.bds
}))
vi.mock('~/settings/useIdePrefs', () => ({
  useIdePrefs: () => ({ worldSyncBackup: () => true })
}))
const scopes: ReturnType<typeof createLifetime>[] = []
afterEach(() => {
  scopes.splice(0).forEach(scope => scope.dispose())

  vi.useRealTimers()

  vi.clearAllMocks()

  localStorage.clear()
})
function deferred<T>() {
  let resolve!: (value: T) => void

  const promise = new Promise<T>(done => {
    resolve = done
  })

  return { promise, resolve }
}
const entry = {
  path: 'a.json',
  originalPath: null,
  directory: false,
  indexStatus: ' ',
  worktreeStatus: 'M',
  staged: false,
  unstaged: true,
  conflict: false,
  untracked: false
}
let projects = 0
function fixture() {
  // Panels remember their settings for each project.
  const projectKey = `project-${++projects}`
  const workspace = createTestProjectWorkspace({
    revision: 0,
    projectPath: null as string | null,
    kind: 'web' as 'web' | 'tauri',
    fs: {
      exists: vi.fn(async () => false),
      readBytes: vi.fn(async () => new Uint8Array())
    } as unknown as ProjectFileSystem
  })
  const [search, setSearch] = createSignal({
    loading: false,
    error: null as string | null,
    seed: null as string | null,
    includeSeed: null as string | null,
    matches: [{ path: 'a.json', line: 1, column: 1, endColumn: 4, preview: 'old value' }]
  })
  const status = {
    available: true,
    supported: true,
    isRepository: true,
    gitVersion: '2',
    projectRoot: '/',
    repositoryRoot: '/',
    message: null,
    branch: 'main',
    upstream: null,
    head: 'abc',
    ahead: 0,
    behind: 0,
    detached: false,
    mergeInProgress: false,
    rebaseInProgress: false,
    entries: [entry]
  } as GitStatus
  const git = {
    history: vi.fn(async (_path?: string, _limit = 50): Promise<GitHistoryEntry[]> => []),
    branches: vi.fn(async () => [
      { name: 'main', current: true, commit: 'abc', subject: 'First' },
      { name: 'other', current: false, commit: 'def', subject: 'Other' }
    ]),
    stage: vi.fn(async () => ({ output: '' })),
    unstage: vi.fn(async () => ({ output: '' })),
    discard: vi.fn(async () => ({ output: '' })),
    commit: vi.fn(async () => ({ output: '' })),
    checkout: vi.fn(async () => ({ output: '' })),
    createBranch: vi.fn(async () => ({ output: '' })),
    deleteBranch: vi.fn(async () => ({ output: '' })),
    diff: vi.fn(async () => ({ path: 'a.json', patch: '' })),
    push: vi.fn(async () => ({ output: '' })),
    publishPlan: vi.fn(async (): Promise<GitPublishPlan> => ({
      branch: 'main',
      head: 'abc',
      subject: 'First',
      remotes: [],
      newRemote: null
    })),
    publish: vi.fn(async (): Promise<GitPublishOutcome> => ({ type: 'published', output: '' }))
  }
  const extensions = {
    records: () => [
      {
        scope: 'workspace',
        directory: 'ext',
        enabled: true,
        manifest: { id: 'example', name: 'Example' },
        themes: [{ label: 'Dark', document: { mode: 'dark' } }],
        errors: []
      }
    ],
    loading: () => false,
    error: () => null,
    setEnabled: vi.fn(async () => {}),
    deleteExtension: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
    setTheme: vi.fn(),
    themeKey: vi.fn(() => 'theme')
  }
  const host = {
    get fs() {
      return workspace.project().fs
    },
    projectKey,
    get projectPath() {
      return workspace.project().projectPath
    },
    get runtimeKind() {
      return workspace.project().kind
    },
    worldRoots: ['worlds'],
    packRoots: {},
    refreshRevision: 0,
    get search() {
      return search()
    },
    focusRequest: null,
    get gitStatus() {
      return status
    },
    git,
    get extensionHost() {
      return extensions
    },
    resolveFileIcon: vi.fn(() => ({ icon: 'file-code' })),
    find: vi.fn(async () => {}),
    replace: vi.fn(async () => {}),
    clearSearch: vi.fn(),
    openMatch: vi.fn(),
    openFile: vi.fn(),
    revealInExplorer: vi.fn(),
    previewWorld: vi.fn(),
    createWorld: vi.fn(),
    createServerWorld: vi.fn(),
    openServerPanel: vi.fn(),
    exportWorld: vi.fn(async () => {}),
    exportWorldTemplate: vi.fn(async () => {}),
    refreshGitStatus: vi.fn(async () => status),
    worktreeChanged: vi.fn(async () => {}),
    openDiff: vi.fn(),
    applyMutation: vi.fn(async () => {}),
    unsavedEditsNow: vi.fn(),
    withDirtyGuard: vi.fn(async (work: () => unknown) => {
      await work()

      return true
    }),
    captureProjectOperation(): SidebarProjectOperation {
      const admitted = workspace.projectNow()
      return {
        fs: admitted.fs,
        ...captureOwnedOperation({
          isCurrent: () => workspace.projectNow() === admitted
        })
      }
    }
  } as unknown as SidebarHost &
    SearchHost &
    SourceControlHost &
    WorldsHost &
    ExtensionsHost &
    ExplorerHost
  const toast = { add: vi.fn() }
  const options = { host, toast, ownerRevision: () => workspace.project().revision }
  function setup<T>(factory: () => T) {
    const scope = createLifetime()

    scopes.push(scope)

    return { model: scope.run(factory)!, scope }
  }
  return { host, options, setup, workspace, setSearch, git, status, extensions, toast }
}

describe('sidebar panels', () => {
  it('loads the agent again when it shows again after a failure', async () => {
    const test = fixture()
    const load = vi.fn(async (): Promise<() => AgentController> => {
      throw new Error('offline')
    })
    const [visible, setVisible] = createSignal<string[]>(['agent'])
    const { model } = test.setup(() =>
      createPanels({
        ...test.options,
        sidebar: {
          host: test.host,
          explorer: test.host,
          search: test.host,
          sourceControl: test.host,
          worlds: test.host,
          extensions: test.host
        },
        agent: createLatePart(load),
        visible
      })
    )
    await vi.waitFor(() => expect(model.agent.error()).toBe('offline'))
    setVisible([])
    await whenSettled()
    expect(load).toHaveBeenCalledTimes(1)
    setVisible(['agent'])
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2))
  })
  it('copies the full current line for a bounded search preview and retires pending copies', async () => {
    const test = fixture(),
      writeText = vi.fn(async () => {})
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      const fullLine = `${'prefix'.repeat(500)}😀needle tail`
      const readText = vi.fn(async () => `first\r\n${fullLine}\r\nlast`)
      test.host.readText = readText
      test.setSearch(previous => ({
        ...previous,
        matches: [
          {
            path: 'a.json',
            line: 2,
            column: 3003,
            endColumn: 3009,
            preview: '😀needle tail',
            previewStartColumn: 3001
          }
        ]
      }))
      const { model } = test.setup(() => createSearch(test.options))
      await whenSettled()
      const row = model.rows().find(row => row.type === 'match')!
      const copy = () =>
        model
          .rowMenu(row.key)
          .flat()
          .find(item => item.label === 'Copy Line')!
      copy().onSelect!()
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(fullLine))
      const pending = deferred<string>()
      readText.mockReturnValueOnce(pending.promise)
      copy().onSelect!()
      test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))
      pending.resolve(`first\n${fullLine}`)
      await whenSettled()
      expect(writeText).toHaveBeenCalledTimes(1)
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })
  it('projects capabilities and installed counts from actual owners without inferring them from the runtime name', async () => {
    const test = fixture()
    const scm = test.setup(() => createSourceControl(test.options)).model
    expect(scm.hasGit()).toBe(true)
    expect(scm.icon('a.json', false)).toEqual({ icon: 'file-code' })
    const unavailable = fixture()
    Object.defineProperty(unavailable.host, 'git', { value: undefined })
    expect(unavailable.setup(() => createSourceControl(unavailable.options)).model.hasGit()).toBe(
      false
    )
    const extensions = test.setup(() => createExtensions(test.options)).model
    extensions.setFilter('no-match')
    await whenSettled()
    expect(extensions.available()).toBe(true)
    expect(extensions.installedCount()).toBe(
      1 + bundledExtensions.filter(manifest => !manifest.contributes?.ui).length
    )
    expect(extensions.rows()).toEqual({ bundled: [], workspace: [], global: [] })
    test.workspace.select(previous => ({ ...previous, kind: 'tauri', projectPath: '/project' }))
    await whenSettled()
    runtime.list.mockResolvedValue([{ name: 'World', path: '/project/worlds/World' }])
    runtime.listNative.mockResolvedValue({
      projectWorlds: [],
      minecraftRoots: ['/minecraft'],
      minecraftWorlds: []
    })
    const worlds = test.setup(() => createWorlds({ ...test.options, active: () => true })).model
    await vi.waitFor(() => expect(worlds.listed()).toBe(true))
    expect(worlds.desktop()).toBe(true)
    expect(worlds.total()).toBe(1)
    expect(worlds.projectRoot()).toBe('worlds')
    expect(worlds.minecraftFound()).toBe(true)
    expect(worlds.canSync()).toBe(true)
    expect(worlds.rows().project[0]!.subtitle).toBe('worlds/World')
  })
  it('offers theme selection but no Disable action when build hooks keep running', async () => {
    const test = fixture()
    const record = test.extensions.records()[0]!
    Object.assign(record.manifest, { contributes: { loaders: [{ path: 'loader.js' }] } })
    test.extensions.records = () => [record]
    const { model } = test.setup(() => createExtensions(test.options))
    await whenSettled()
    const id = 'workspace:ext'
    expect(model.rows().workspace.find(row => row.key === id)?.controllable).toBe(false)
    const labels = model
      .rowMenu(id)
      .flat()
      .map(item => item.label)
    expect(labels).toContain('Set Color Theme')
    expect(labels).not.toContain('Disable')
    model.enable(id, false)
    expect(test.extensions.setEnabled).not.toHaveBeenCalled()

    // Previously disabled extensions must still be able to restore their themes.
    record.enabled = false
    const restore = model
      .rowMenu(id)
      .flat()
      .find(item => item.label === 'Enable Themes')
    expect(restore).toBeDefined()
    restore!.onSelect!()
    expect(test.extensions.setEnabled).toHaveBeenCalledWith(record, true)
  })

  it('can confirm Delete in a new project while the previous world export is finishing', async () => {
    const test = fixture()
    test.workspace.select(previous => ({ ...previous, kind: 'tauri', projectPath: '/first' }))
    await whenSettled()
    runtime.list.mockImplementation(async (root: string) => [
      { name: 'Demo', path: root + '/worlds/Demo' }
    ])
    runtime.listNative.mockResolvedValue({
      projectWorlds: [],
      minecraftRoots: [],
      minecraftWorlds: []
    })
    runtime.bds.worlds.mockResolvedValue({ worlds: [], sources: [] })
    const pending = deferred<void>()
    vi.mocked(test.host.exportWorld).mockReturnValueOnce(pending.promise)
    const { model } = test.setup(() => createWorlds({ ...test.options, active: () => true }))
    await vi.waitFor(() => expect(model.rows().project[0]?.path).toBe('/first/worlds/Demo'))
    model.act(model.rows().project[0]!, 'export')
    await vi.waitFor(() => expect(model.busy()).toBe(true))
    test.workspace.select(previous => ({ ...previous, revision: 1, projectPath: '/second' }))
    await vi.waitFor(() => expect(model.rows().project[0]?.path).toBe('/second/worlds/Demo'))
    model.act(model.rows().project[0]!, 'delete')
    pending.resolve()
    await whenSettled()
    await model.settle(model.confirmation()!.id, true)
    expect(runtime.deleteWorld).toHaveBeenCalledExactlyOnceWith('/second', '/second/worlds/Demo')
  })

  it('keeps the newest server worlds when two refreshes finish out of order', async () => {
    const test = fixture()
    test.workspace.select(previous => ({ ...previous, kind: 'tauri', projectPath: '/project' }))
    await whenSettled()
    runtime.list.mockResolvedValue([])
    runtime.listNative.mockResolvedValue({
      projectWorlds: [],
      minecraftRoots: [],
      minecraftWorlds: []
    })
    const older = deferred<{
      worlds: { name: string; path: string; active: boolean }[]
      sources: never[]
    }>()
    const world = { name: 'Flat', path: '/server/Flat', active: true }
    runtime.bds.worlds
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce({ worlds: [world], sources: [] })
    const { model } = test.setup(() => createWorlds({ ...test.options, active: () => true }))
    await vi.waitFor(() => expect(runtime.bds.worlds).toHaveBeenCalledOnce())
    model.refresh()
    await vi.waitFor(() => expect(model.rows().server[0]?.active).toBe(true))
    older.resolve({ worlds: [{ ...world, active: false }], sources: [] })
    await older.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    await whenSettled()
    expect(model.rows().server[0]?.active).toBe(true)
  })

  it('retires server worlds when listing the replacement project fails', async () => {
    const test = fixture()
    test.workspace.select(previous => ({ ...previous, kind: 'tauri', projectPath: '/first' }))
    await whenSettled()
    runtime.list.mockResolvedValue([])
    runtime.listNative.mockResolvedValue({
      projectWorlds: [],
      minecraftRoots: [],
      minecraftWorlds: []
    })
    runtime.bds.worlds.mockResolvedValueOnce({
      worlds: [{ name: 'Flat', path: '/first/server/Flat', active: false }],
      sources: []
    })
    const { model } = test.setup(() => createWorlds({ ...test.options, active: () => true }))
    await vi.waitFor(() => expect(model.rows().server).toHaveLength(1))
    const row = model.rows().server[0]!

    const pending = deferred<void>()
    runtime.list.mockImplementation(async () => {
      await pending.promise
      throw new Error('Cannot read world roots')
    })
    test.workspace.select(previous => ({
      ...previous,
      projectPath: '/second',
      revision: previous.revision + 1
    }))
    await vi.waitFor(() => expect(model.loading()).toBe(true))
    model.act(row, 'open')
    expect.soft(runtime.bds.selectWorld).not.toHaveBeenCalled()
    expect.soft(model.total()).toBe(0)
    pending.resolve()
    await vi.waitFor(() => expect(model.error()).toBe('Cannot read world roots'))
    model.act(row, 'delete')
    await whenSettled()
    expect(model.confirmation()).toBeNull()
    expect(model.total()).toBe(0)
  })

  it('lists dedicated server worlds and pushes, selects and deletes them through the server', async () => {
    const test = fixture()
    test.workspace.select(previous => ({ ...previous, kind: 'tauri', projectPath: '/project' }))
    await whenSettled()
    runtime.list.mockResolvedValue([{ name: 'World', path: '/project/worlds/World' }])
    runtime.listNative.mockResolvedValue({
      projectWorlds: [],
      minecraftRoots: [],
      minecraftWorlds: []
    })
    runtime.bds.worlds.mockResolvedValue({
      worlds: [
        { name: 'Test', path: '/bds/worlds/Test', active: true },
        { name: 'Flat', path: '/bds/worlds/Flat', displayName: 'Flat Land', active: false }
      ],
      sources: []
    })
    const worlds = test.setup(() => createWorlds({ ...test.options, active: () => true })).model
    await vi.waitFor(() => expect(worlds.rows().server).toHaveLength(2))
    expect(worlds.serverAvailable()).toBe(true)
    expect(worlds.total()).toBe(3)
    worlds.openServer()
    expect(test.options.host.openServerPanel).toHaveBeenCalledOnce()
    const { project, server } = worlds.rows()
    expect(server.map(row => [row.name, row.active, row.subtitle])).toEqual([
      ['Test', true, 'Server world'],
      ['Flat', false, 'Flat Land']
    ])

    worlds.act(server[1]!, 'open')
    await vi.waitFor(() => expect(runtime.bds.selectWorld).toHaveBeenCalledWith('/project', 'Flat'))

    await vi.waitFor(() => expect(worlds.busy()).toBe(false))
    worlds.act(project[0]!, 'pushServer')
    await whenSettled()
    const push = worlds.confirmation()!
    expect(push.confirmLabel).toBe('Push')
    await worlds.settle(push.id, true)
    expect(runtime.bds.pushWorld).toHaveBeenCalledWith('/project', '/project/worlds/World', {
      replace: true
    })

    await whenSettled()
    worlds.act(server[1]!, 'delete')
    await whenSettled()
    await worlds.settle(worlds.confirmation()!.id, true)
    expect(runtime.bds.deleteWorld).toHaveBeenCalledWith('/project', 'Flat')
    expect(runtime.deleteWorld).not.toHaveBeenCalled()
    runtime.bds.worlds.mockResolvedValue({ worlds: [], sources: [] })
  })
  it('rejects file and project replacements during the search debounce', async () => {
    vi.useFakeTimers()
    const test = fixture()
    const { model } = test.setup(() => createSearch(test.options))
    model.update({ query: 'old', replacement: 'replacement' })
    await whenSettled()
    model.search()
    await whenSettled()
    model.update({ query: 'new' })
    await whenSettled()
    model.requestReplaceAll()
    model.replaceFile('a.json')
    await whenSettled()
    expect.soft(model.confirmation()).toBeNull()
    expect(test.host.replace).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(280)
    model.requestReplaceAll()
    await whenSettled()
    const { id } = model.confirmation()!
    model.update({ caseSensitive: true })
    await whenSettled()
    await model.settle(id, true)
    expect(test.host.replace).not.toHaveBeenCalled()
  })

  it('does not replace a new query in a file still displayed for the previous search', async () => {
    const test = fixture()
    const { model } = test.setup(() => createSearch(test.options))
    model.update({ query: 'old', replacement: 'replacement' })
    await whenSettled()
    model.search()
    await whenSettled()
    model.update({ query: 'new' })
    await whenSettled()
    model.search()
    test.setSearch(previous => ({ ...previous, loading: true }))
    await whenSettled()
    model.replaceFile('a.json')
    await whenSettled()
    expect(test.host.replace).not.toHaveBeenCalled()
  })

  it('does not admit Replace All against results from a search that is still loading', async () => {
    const test = fixture()
    const { model } = test.setup(() => createSearch(test.options))
    model.update({ query: 'new query', replacement: 'replacement' })
    await whenSettled()
    model.search()
    test.setSearch(previous => ({ ...previous, loading: true }))
    await whenSettled()
    model.requestReplaceAll()
    await whenSettled()
    expect(model.confirmation()).toBeNull()
    expect(test.host.replace).not.toHaveBeenCalled()
    test.setSearch(previous => ({ ...previous, loading: false }))
    await whenSettled()
    model.requestReplaceAll()
    await whenSettled()
    expect(model.confirmation()?.description).toContain('Replace 1 occurrences across 1 files')
  })
  it('debounces Search, keeps exact replacement admission, and rejects project-switched confirmations and menus', async () => {
    vi.useFakeTimers()
    const test = fixture()
    const { model, scope } = test.setup(() => createSearch(test.options))
    model.update({
      query: 'old',
      replacement: 'new',
      include: 'BP, RP/**, *.json',
      exclude: '**/generated/**, *.lang',
      regex: true
    })
    await whenSettled()

    await vi.advanceTimersByTimeAsync(280)
    expect(test.host.find).toHaveBeenCalledWith(
      expect.objectContaining({
        pattern: 'old',
        includeGlobs: ['BP/**', 'RP/**', '*.json'],
        excludeGlobs: ['**/generated/**', '*.lang'],
        regex: true
      })
    )
    model.requestReplaceAll()
    await whenSettled()
    const { id } = model.confirmation()!
    model.update({ replacement: 'later' })
    await model.settle(id, true)
    expect(test.host.replace).toHaveBeenCalledWith(
      expect.objectContaining({ pattern: 'old' }),
      'new',
      ['a.json']
    )
    model.requestReplaceAll()
    await whenSettled()
    const stale = model.confirmation()!.id
    const menu = model
      .rowMenu(model.rows()[0]!.key)
      .flat()
      .find(item => item.label === 'Open')!
    test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))

    await whenSettled()
    await model.settle(stale, true)

    menu.onSelect!()
    expect(test.host.replace).toHaveBeenCalledTimes(1)

    expect(test.host.openFile).not.toHaveBeenCalled()
    model.update({ query: 'not after dispose' })

    await whenSettled()

    scope.dispose()

    await vi.advanceTimersByTimeAsync(280)
    expect(test.host.find).toHaveBeenCalledTimes(1)
  })

  it('projects a failed history page without losing commits and delegates retry to the failed limit', async () => {
    const test = fixture()
    const commits = Array.from({ length: 73 }, (_, index) => ({
      hash: `h${index}`,
      shortHash: `h${index}`,
      author: 'Dev',
      authorEmail: '',
      date: '2026-10-25T00:00:00Z',
      subject: `Commit ${index}`,
      body: ''
    }))
    test.git.history.mockImplementation(async (_path, limit = 50) => commits.slice(0, limit))
    const { model } = test.setup(() => createSourceControl(test.options))
    await vi.waitFor(() => expect(model.history()).toHaveLength(50))
    test.git.history.mockRejectedValueOnce(new Error('History unavailable'))
    void model.loadMoreHistory()
    await vi.waitFor(() => expect(model.historyError()).toBe('History unavailable'))
    expect(model.history()).toHaveLength(50)
    expect(model.historyHasMore()).toBe(true)
    void model.retryHistory()
    await vi.waitFor(() => expect(model.history()).toHaveLength(73))
    expect(model.historyError()).toBeNull()
    expect(test.git.history.mock.calls.map(call => call[1])).toEqual([51, 101, 101])
  })

  it('delegates SCM staging/diffs and invalidates discard/branch menu tickets on activation replacement', async () => {
    const test = fixture()
    const { model } = test.setup(() => createSourceControl(test.options))
    await vi.waitFor(() => expect(model.branches().length).toBe(2))
    const key = model.rows().find(row => row.type === 'file')!.key
    model.open(key)
    await vi.waitFor(() => expect(test.host.openDiff).toHaveBeenCalledOnce())
    model.stageRows([key])

    await vi.waitFor(() => expect(test.git.stage).toHaveBeenCalledWith(['a.json']))
    await vi.waitFor(() => expect(model.busy()).toBe(false))
    model.discardRows([key])
    await whenSettled()

    const token = model.confirmation()!.id
    const menu = model
      .rowMenu(key, [])
      .flat()
      .find(item => item.label === 'Open File')!
    test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))

    await whenSettled()
    await model.settle(token, true)

    menu.onSelect!()
    expect(test.git.discard).not.toHaveBeenCalled()

    expect(test.host.openFile).not.toHaveBeenCalled()
  })

  it('asks before discarding without updating the rows or anything else', async () => {
    const test = fixture()
    const { model } = test.setup(() => createSourceControl(test.options))
    await vi.waitFor(() => expect(model.branches().length).toBe(2))
    const { rows, groups, busy, message, viewMode, confirmation, publishing } = model
    const changed = await followChanges({
      rows,
      groups,
      busy,
      message,
      viewMode,
      confirmation,
      publishing
    })
    const { key } = rows().find(row => row.type === 'file')!
    expect(await changed(() => model.discardRows([key]))).toEqual(['confirmation'])
    expect(await changed(() => model.setMessage('Fix pigs'))).toEqual(['message'])
    model.settle(confirmation()!.id, true)
    await vi.waitFor(() => expect(test.git.discard).toHaveBeenCalledWith(['a.json']))
  })

  it('publishes to the reviewed remote and refreshes a stale review instead of pushing', async () => {
    const test = fixture()
    const plan = (head: string): GitPublishPlan => ({
      branch: 'main',
      head,
      subject: 'First',
      remotes: [
        { name: 'fork', pushUrls: ['git@example.com:me/pack.git'] },
        { name: 'origin', pushUrls: ['https://example.com/team/pack.git'] }
      ],
      newRemote: null
    })
    test.git.publishPlan.mockResolvedValue(plan('abc'))
    test.git.publish.mockResolvedValueOnce({ type: 'stale', plan: plan('def') })
    const { model } = test.setup(() => createSourceControl(test.options))
    await vi.waitFor(() => expect(model.branches().length).toBe(2))

    void model.push()
    await vi.waitFor(() => expect(model.publishing()?.form.plan?.head).toBe('abc'))
    expect(test.git.push).not.toHaveBeenCalled()
    const publish = model.publishing()!
    expect(publish.form.remote).toBe('origin')
    publish.update({ remote: '' })
    await whenSettled()
    expect(publish.form).toMatchObject({ remote: '', name: '' })
    publish.update({ remote: 'fork' })
    await whenSettled()
    await publish.confirm()
    expect(test.git.publish).toHaveBeenLastCalledWith({
      remote: 'fork',
      newRemoteUrl: null,
      pushUrls: ['git@example.com:me/pack.git'],
      branch: 'main',
      head: 'abc'
    })
    expect(publish.form).toMatchObject({
      stale: true,
      pending: false,
      remote: 'fork',
      plan: { head: 'def' }
    })

    const report = ' * [new branch]      main -> main'
    test.git.publish.mockResolvedValueOnce({ type: 'published', output: report })
    await publish.confirm()
    expect(test.git.publish).toHaveBeenLastCalledWith(expect.objectContaining({ head: 'def' }))
    await whenSettled()
    expect(model.publishing()).toBeNull()
    expect(test.toast.add).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Published main', description: report })
    )
  })

  it('asks for a reviewed remote again instead of switching when it disappears', async () => {
    const test = fixture()
    const remotes = [
      { name: 'fork', pushUrls: ['git@example.com:me/pack.git'] },
      { name: 'origin', pushUrls: ['https://example.com/team/pack.git'] }
    ]
    test.git.publishPlan.mockResolvedValue({
      branch: 'main',
      head: 'abc',
      subject: 'First',
      remotes,
      newRemote: null
    })
    test.git.publish.mockResolvedValueOnce({
      type: 'stale',
      plan: {
        branch: 'main',
        head: 'abc',
        subject: 'First',
        remotes: [remotes[1]!],
        newRemote: null
      }
    })
    const { model } = test.setup(() => createSourceControl(test.options))
    await vi.waitFor(() => expect(model.branches().length).toBe(2))
    model.publishBranch()
    await vi.waitFor(() => expect(model.publishing()?.form.plan).toBeTruthy())
    const publish = model.publishing()!
    publish.update({ remote: 'fork' })
    await whenSettled()
    await publish.confirm()
    expect(publish.form).toMatchObject({
      stale: true,
      remote: '',
      name: 'fork',
      url: '',
      reviewed: null
    })
    await publish.confirm()
    expect(test.git.publish).toHaveBeenCalledOnce()
  })

  it('reviews a new remote before publishing and closes with the kept-remote error', async () => {
    const test = fixture()
    const { model } = test.setup(() => createSourceControl(test.options))
    await vi.waitFor(() => expect(model.branches().length).toBe(2))
    void model.sync()
    await vi.waitFor(() => expect(model.publishing()?.form.plan).toBeTruthy())
    const publish = model.publishing()!
    expect(publish.form).toMatchObject({ remote: '', name: 'origin', reviewed: null })

    await publish.confirm()
    expect(test.git.publish).not.toHaveBeenCalled()
    publish.update({ url: ' /srv/pack.git ' })
    await whenSettled()
    test.git.publishPlan.mockResolvedValue({
      branch: 'main',
      head: 'abc',
      subject: 'First',
      remotes: [],
      newRemote: { name: 'origin', pushUrls: ['/srv/pack.git'] }
    })
    await publish.confirm()
    expect(test.git.publishPlan).toHaveBeenLastCalledWith({
      name: 'origin',
      url: '/srv/pack.git'
    })
    expect(publish.form.reviewed).toEqual({
      name: 'origin',
      pushUrls: ['/srv/pack.git']
    })
    publish.update({ name: 'upstream' })
    await whenSettled()
    expect(publish.form.reviewed).toBeNull()
    publish.update({ name: 'origin' })
    await whenSettled()
    await publish.confirm()

    const message = 'Added remote `origin`, but publishing failed. The remote was kept.'
    test.git.publish.mockRejectedValueOnce(new Error(message))
    await publish.confirm()
    expect(test.git.publish).toHaveBeenLastCalledWith({
      remote: 'origin',
      newRemoteUrl: '/srv/pack.git',
      pushUrls: ['/srv/pack.git'],
      branch: 'main',
      head: 'abc'
    })
    await whenSettled()
    expect(model.publishing()).toBeNull()
    expect(model.error()).toBe(message)
  })

  it('retains commit-history copy actions and retires their menu after a project switch', async () => {
    const test = fixture(),
      writeText = vi.fn(async () => {})
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      test.git.history.mockResolvedValue([
        {
          hash: 'abcdef',
          shortHash: 'abc',
          author: 'Dev',
          authorEmail: '',
          date: '2026-10-25T00:00:00Z',
          subject: 'Restore commit actions',
          body: 'Details'
        }
      ])
      const { model } = test.setup(() => createSourceControl(test.options))
      await vi.waitFor(() => expect(model.history()).toHaveLength(1))
      const items = model.historyMenu('abcdef').flat()
      expect(items.map(item => item.label)).toEqual(['Copy Commit ID', 'Copy Commit Message'])
      items[0]!.onSelect!()
      await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith('abcdef'))
      const message = model
        .historyMenu('abcdef')
        .flat()
        .find(item => item.label === 'Copy Commit Message')!
      items[0]!.onSelect!()
      expect(writeText).toHaveBeenCalledOnce()
      message.onSelect!()
      await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith('Restore commit actions'))
      const stale = model.historyMenu('abcdef').flat()[0]!
      test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))
      await whenSettled()
      stale.onSelect!()
      expect(writeText).toHaveBeenCalledTimes(2)
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('projects the existing Agent owner and cancels rename when project activation changes', async () => {
    const test = fixture()
    const threads = [
      {
        id: 'one',
        title: 'Thread',
        provider: 'codex',
        updatedAt: 1,
        messages: [{ role: 'assistant', text: 'Finished.' }]
      }
    ]
    const cancelRename = vi.fn()
    const controller = {
      threads: { list: { value: threads } },
      runs: { all: { value: new Map() } },
      changes: { list: { value: [] } },
      states: { sections: () => ({}) },
      actions: { cancelRename }
    } as unknown as AgentController
    const { model, scope } = test.setup(() =>
      createAgentThreads({ ...test.options, agent: controller })
    )
    expect(model.sections().done).toMatchObject([{ thread: { title: 'Thread' }, level: 0 }])
    expect(model.count()).toBe(1)
    expect(cancelRename).not.toHaveBeenCalled()
    test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))
    await whenSettled()
    expect(cancelRename).toHaveBeenCalledOnce()

    model.setFilter('claude')
    await whenSettled()
    expect(model.sections().done).toEqual([])
    model.setFilter('codex')
    await whenSettled()
    expect(model.sections().done).toHaveLength(1)
    scope.dispose()
  })

  it('keeps ExtensionHost refs intact and rejects stale deletion after the dirty guard hands off projects', async () => {
    const test = fixture()
    const gate = deferred<boolean>()
    let deleteWork!: () => unknown
    test.host.withDirtyGuard = vi.fn(async work => {
      deleteWork = work

      return gate.promise
    })
    const { model } = test.setup(() => createExtensions(test.options))
    model.enable('workspace:ext', false)
    expect(test.extensions.setEnabled).toHaveBeenCalledWith(test.extensions.records()[0], false)
    const remove = model
      .rowMenu('workspace:ext')
      .flat()
      .find(item => item.label === 'Delete…')!
    remove.onSelect!()
    await whenSettled()

    const pending = model.settle(model.confirmation()!.id, true)
    test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))

    await whenSettled()

    await deleteWork()

    gate.resolve(true)

    await pending
    expect(test.extensions.deleteExtension).not.toHaveBeenCalled()

    expect(model.busy()).toBe(false)
  })

  it.each(['push', 'pull'] as const)(
    'shows the planned %s before overwriting an existing world',
    async direction => {
      const test = fixture()
      test.workspace.select(previous => ({ ...previous, kind: 'tauri', projectPath: '/project' }))
      await whenSettled()
      const project = { name: 'World', path: '/project/worlds/World' }
      const installed = { name: 'World', path: '/minecraft/World' }
      runtime.list.mockResolvedValue([project])
      runtime.listNative.mockResolvedValue({
        projectWorlds: [],
        minecraftRoots: ['/minecraft'],
        minecraftWorlds: [installed]
      })
      const push = direction === 'push'
      const plan = {
        direction,
        worldName: 'World',
        backup: true,
        destinationExists: true,
        source: push ? project.path : installed.path,
        destination: push ? installed.path : project.path
      }
      runtime.plan.mockResolvedValue(plan)
      const { model } = test.setup(() => createWorlds({ ...test.options, active: () => true }))
      await vi.waitFor(() => expect(model.listed()).toBe(true))
      model.act(model.rows()[push ? 'project' : 'minecraft'][0]!, direction)
      await vi.waitFor(() => expect(runtime.plan).toHaveBeenCalled())
      await whenSettled()
      expect(test.toast.add).not.toHaveBeenCalled()
      expect(model.confirmation()).toMatchObject({
        confirmLabel: 'Overwrite',
        description: expect.stringContaining(`${plan.source} → ${plan.destination}.`)
      })
      if (!push)
        expect(runtime.plan).toHaveBeenCalledWith(
          '/project',
          expect.objectContaining({ installedPath: installed.path })
        )
      expect(runtime.execute).not.toHaveBeenCalled()
      expect(model.busy()).toBe(false)
      await model.settle(model.confirmation()!.id, true)
      // The host gets what the user saw, so it can refuse other folders.
      expect(runtime.execute).toHaveBeenCalledExactlyOnceWith('/project', plan)
      expect(model.confirmation()).toBeNull()
    }
  )

  it('shows project worlds first, with all installed worlds available for search and pull', async () => {
    const test = fixture()
    test.workspace.select(previous => ({ ...previous, kind: 'tauri', projectPath: '/project' }))
    await whenSettled()
    runtime.list.mockResolvedValue([])
    runtime.listNative.mockResolvedValue({
      projectWorlds: [],
      minecraftRoots: ['/minecraft'],
      minecraftWorlds: [
        { name: 'A', path: '/minecraft/A', belongsToProject: false },
        { name: 'Z', path: '/preview/Z', belongsToProject: true, edition: 'preview' }
      ]
    })
    const { model } = test.setup(() => createWorlds({ ...test.options, active: () => true }))
    await vi.waitFor(() => expect(model.listed()).toBe(true))
    expect(runtime.listNative).toHaveBeenCalledWith('/project')
    const names = () => model.rows().minecraft.map(row => row.title)
    expect(names()).toEqual(['Z'])
    expect(runtime.worldIcon).not.toHaveBeenCalledWith('/project', '/minecraft/A')
    model.toggleAll()
    await whenSettled()
    expect(names()).toEqual(['Z', 'A'])
    await vi.waitFor(() =>
      expect(runtime.worldIcon).toHaveBeenCalledWith('/project', '/minecraft/A')
    )
    model.toggleAll()
    model.setFilter('a')
    await whenSettled()
    expect(names()).toEqual(['A'])
  })
  it('shows and opens installed worlds as Minecraft knows them', async () => {
    const test = fixture()
    test.workspace.select(previous => ({ ...previous, kind: 'tauri', projectPath: '/project' }))
    await whenSettled()
    const installed = (name: string, displayName: string, edition: 'stable' | 'preview') => ({
      name,
      path: `/minecraft/${name}`,
      displayName,
      edition
    })
    runtime.list.mockResolvedValue([])
    runtime.listNative.mockResolvedValue({
      projectWorlds: [],
      minecraftRoots: ['/minecraft'],
      minecraftWorlds: [installed('a=', 'Zoo', 'stable'), installed('b=', 'Arena', 'preview')]
    })
    const { model } = test.setup(() => createWorlds({ ...test.options, active: () => true }))
    await vi.waitFor(() => expect(model.listed()).toBe(true))
    const rows = () => model.rows().minecraft.map(row => [row.title, row.subtitle])
    expect(rows()).toEqual([
      ['Arena', 'b='],
      ['Zoo', 'a=']
    ])
    model.act(model.rows().minecraft[0]!, 'open')
    await vi.waitFor(() => expect(runtime.launch).toHaveBeenLastCalledWith('b=', 'preview'))
    model.setFilter('are')
    await whenSettled()
    expect(rows()).toEqual([['Arena', 'b=']])
  })

  it('drops a stale World sync plan and never executes it in a replacement project', async () => {
    const test = fixture()
    test.workspace.select(previous => ({ ...previous, kind: 'tauri', projectPath: '/first' }))
    await whenSettled()
    runtime.list.mockResolvedValue([{ name: 'World', path: '/first/worlds/World' }])
    runtime.listNative.mockResolvedValue({
      projectWorlds: [],
      minecraftRoots: ['/minecraft'],
      minecraftWorlds: []
    })
    const plan = deferred<unknown>()

    runtime.plan.mockReturnValue(plan.promise)
    const { model, scope } = test.setup(() => createWorlds({ ...test.options, active: () => true }))
    await vi.waitFor(() => expect(model.rows().project).toHaveLength(1))
    model.act(model.rows().project[0]!, 'push')
    await vi.waitFor(() =>
      expect(runtime.plan).toHaveBeenCalledWith(
        '/first',
        expect.objectContaining({ direction: 'push', backup: true })
      )
    )
    test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))

    test.workspace.select(previous => ({ ...previous, projectPath: '/second' }))

    await whenSettled()
    plan.resolve({
      direction: 'push',
      source: '/first',
      destination: '/minecraft',
      destinationExists: true
    })
    await Promise.resolve()

    await whenSettled()
    expect(model.confirmation()).toBeNull()

    expect(runtime.execute).not.toHaveBeenCalled()
    scope.dispose()

    model.refresh()

    expect(runtime.execute).not.toHaveBeenCalled()
  })
  it('revokes streamed World thumbnails on refresh and disposal', async () => {
    const test = fixture()
    const createDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
    const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
    let serial = 0
    const create = vi.fn(() => `blob:world-${++serial}`)
    const revoke = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke })
    runtime.list.mockResolvedValue([{ name: 'World', path: 'worlds/World' }])
    test.workspace.projectNow().fs.exists = vi.fn(async () => true)
    try {
      const { model, scope } = test.setup(() =>
        createWorlds({ ...test.options, active: () => true })
      )
      await vi.waitFor(() => expect(model.preview(model.rows().project[0]!)).toBe('blob:world-1'))
      model.refresh()
      await vi.waitFor(() => expect(model.preview(model.rows().project[0]!)).toBe('blob:world-2'))
      expect(revoke).toHaveBeenCalledWith('blob:world-1')
      scope.dispose()
      expect(revoke).toHaveBeenCalledWith('blob:world-2')
      expect(create).toHaveBeenCalledTimes(2)
    } finally {
      if (createDescriptor) Object.defineProperty(URL, 'createObjectURL', createDescriptor)
      else Reflect.deleteProperty(URL, 'createObjectURL')
      if (revokeDescriptor) Object.defineProperty(URL, 'revokeObjectURL', revokeDescriptor)
      else Reflect.deleteProperty(URL, 'revokeObjectURL')
    }
  })

  it('starts native, configured, and server world listings before any resolves', async () => {
    const test = fixture()
    test.workspace.select(previous => ({ ...previous, kind: 'tauri', projectPath: '/project' }))
    await whenSettled()
    const native = deferred<{
      projectWorlds: never[]
      minecraftRoots: string[]
      minecraftWorlds: never[]
    }>()
    const configured = deferred<{ name: string; path: string }[]>()
    const server = deferred<{
      worlds: { name: string; path: string; active: boolean }[]
      sources: never[]
    }>()
    let started = 0
    runtime.listNative.mockImplementation(async () => {
      started += 1
      return native.promise
    })
    runtime.list.mockImplementation(async () => {
      started += 1
      return configured.promise
    })
    runtime.bds.worlds.mockImplementation(async () => {
      started += 1
      return server.promise
    })
    const worlds = test.setup(() => createWorlds({ ...test.options, active: () => true })).model
    await vi.waitFor(() => expect(started).toBe(3))
    server.resolve({
      worlds: [{ name: 'Server', path: '/bds/worlds/Server', active: true }],
      sources: []
    })
    configured.resolve([{ name: 'Project', path: '/project/worlds/Project' }])
    native.resolve({ projectWorlds: [], minecraftRoots: ['/minecraft'], minecraftWorlds: [] })
    await vi.waitFor(() => expect(worlds.listed()).toBe(true))
    expect(worlds.total()).toBe(2)
    expect(worlds.rows()).toMatchObject({
      project: [{ name: 'Project' }],
      minecraft: [],
      server: [{ name: 'Server' }]
    })
  })
})

it('keeps the search of each project and never runs a remembered one by itself', async () => {
  vi.useFakeTimers()
  const test = fixture()
  const first = test.setup(() => createSearch(test.options))
  first.model.update({ query: 'pending', regex: true, replacement: 'new' })
  await whenSettled()
  first.scope.dispose()
  const { model } = test.setup(() => createSearch(test.options))
  await vi.advanceTimersByTimeAsync(500)
  expect(test.host.find).not.toHaveBeenCalled()
  expect(model.settings).toMatchObject({ query: 'pending', regex: true, replacement: 'new' })
  expect(model.searched()).toBe(false)
  model.requestReplaceAll()
  await whenSettled()
  expect(model.confirmation()).toBeNull()

  model.update({ query: 'intentional' })
  await vi.advanceTimersByTimeAsync(280)
  expect(test.host.find).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pattern: 'intentional' })
  )
  model.update({ query: 'queued again' })
  model.clear()
  await vi.advanceTimersByTimeAsync(500)
  expect(test.host.find).toHaveBeenCalledOnce()
  expect(model.settings.query).toBe('')

  const other = fixture()
  expect(other.setup(() => createSearch(other.options)).model.settings.regex).toBe(false)
})

it('folds and dismisses files without making the rows of the others again', async () => {
  const test = fixture()
  const at = (path: string, line: number) => ({
    path,
    line,
    column: 1,
    endColumn: 4,
    preview: 'old value'
  })
  test.setSearch(search => ({
    ...search,
    matches: [at('a.json', 1), at('b.json', 1), at('b.json', 2)]
  }))
  const { model } = test.setup(() => createSearch(test.options))
  await whenSettled()
  const [fileA, matchA, ...ofB] = model.rows()
  model.toggle('a.json')
  await whenSettled()
  expect(model.expanded('a.json')).toBe(false)
  const folded = model.rows()
  expect(folded).toHaveLength(4)
  for (const [index, row] of [fileA, ...ofB].entries()) expect(folded[index]).toBe(row)
  model.toggle('a.json')
  model.dismiss('b.json')
  await whenSettled()
  expect(model.rows()).toHaveLength(2)
  expect(model.rows()[1]).toBe(matchA)
  expect([model.resultCount(), model.fileCount()]).toEqual([1, 1])
})

it('lists worlds while they show, and a picture reaches only its own row', async () => {
  runtime.list.mockResolvedValue([{ name: 'World', path: 'worlds/World' }])
  const test = fixture()
  const picture = deferred<boolean>()
  // jsdom's own blobs have no URLs in Vitest.
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:picture')
  test.workspace.projectNow().fs.exists = vi.fn(() => picture.promise)
  const [active, show] = createSignal(false)
  const { model } = test.setup(() => createWorlds({ ...test.options, active }))
  await whenSettled()
  expect(runtime.list).not.toHaveBeenCalled()
  show(true)
  await vi.waitFor(() => expect(model.rows().project).toHaveLength(1))
  const rows = model.rows()
  picture.resolve(true)
  await vi.waitFor(() => expect(model.preview(rows.project[0]!)).toBe('blob:picture'))
  expect(model.rows()).toBe(rows)
  show(false)
  await whenSettled()
  expect(runtime.list).toHaveBeenCalledOnce()
})

it('accepts a confirmed replacement only once before the view updates', async () => {
  const test = fixture()
  const { model } = test.setup(() => createSearch(test.options))
  model.update({ query: 'old', replacement: 'new' })
  await whenSettled()
  model.search()
  await whenSettled()
  await vi.waitFor(() => expect(model.searched()).toBe(true))
  model.requestReplaceAll()
  await whenSettled()
  const id = model.confirmation()!.id
  await Promise.all([model.settle(id, true), model.settle(id, true)])
  expect(test.host.replace).toHaveBeenCalledOnce()
})
