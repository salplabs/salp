import { whenSettled } from '~/runtime/settled'
import { createLifetime } from '~/runtime/owner'
import { createSignal } from '@solidjs/signals'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  GitHistoryEntry,
  GitPublishOutcome,
  GitPublishPlan,
  GitStatus,
  ProjectFileSystem
} from '@salpland/ide-runtime/protocol'
import { captureOwnedOperation } from '@salpland/ide-core/workspace'
import type { SidebarHost, SidebarProjectOperation } from '~/shared/sidebarHost'
import type { AgentController } from '~/workbench/agent/useAgentSidebar'
import { useSearchPanel } from './search'
import { useSourceControlPanel } from './sourceControl'
import { useAgentPanel } from './agent'
import { bundledExtensions } from '../../../app/extensions/bundled'
import { useExtensionsPanel } from './extensions'
import { useWorldsPanel } from './worlds'
import { createUiExtensionHost } from '@salpland/ide-extension-api'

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
  const { model } = test.setup(() => useExtensionsPanel({ ...test.options, uiExtensions: ui }))
  await whenSettled()
  expect(model.snapshot().rows).toContainEqual(
    expect.objectContaining({
      key: 'bundled:vanilla',
      scope: 'bundled',
      icon: 'i-mdi-minecraft',
      enabled: true
    })
  )
  model.commands.enable('bundled:vanilla', false)
  await whenSettled()
  expect(ui.getSnapshot().extensions[0]?.enabled).toBe(false)
  ui.dispose()
})

const runtime = vi.hoisted(() => ({
  list: vi.fn(),
  listNative: vi.fn(),
  plan: vi.fn(),
  execute: vi.fn(),
  deleteWorld: vi.fn(),
  launch: vi.fn(),
  bds: {
    worlds: vi.fn(async () => ({ worlds: [], sources: [] })),
    selectWorld: vi.fn(async () => ({ worlds: [], sources: [] })),
    pushWorld: vi.fn(async () => ({ worlds: [], sources: [] })),
    deleteWorld: vi.fn(async () => ({ worlds: [], sources: [] }))
  }
}))
vi.mock('@salpland/ide-runtime/browser', () => ({
  listConfiguredWorlds: runtime.list,
  openMinecraftWorld: runtime.launch
}))
vi.mock('@salpland/ide-runtime/desktop', () => ({
  listNativeMinecraftWorlds: runtime.listNative,
  planNativeWorldSync: runtime.plan,
  executeNativeWorldSync: runtime.execute,
  deleteConfiguredWorld: runtime.deleteWorld,
  deleteInstalledWorld: runtime.deleteWorld,
  loadNativeWorldIcon: async () => null,
  nativeBdsServer: runtime.bds
}))
vi.mock('~/composables/useIdePrefs', () => ({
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
function fixture() {
  const workspace = createTestProjectWorkspace({
    revision: 0,
    projectPath: null as string | null,
    kind: 'web' as 'web' | 'tauri',
    fs: {
      exists: vi.fn(async () => false),
      readBytes: vi.fn(async () => new Uint8Array())
    } as unknown as ProjectFileSystem
  })
  const search = createSignal({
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
    loading: createSignal(false),
    error: createSignal(null),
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
    projectKey: 'same-project-id',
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
      return search[0]()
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
    withDirtyGuard: vi.fn(async (work: () => unknown) => {
      await work()

      return true
    }),
    captureProjectOperation(): SidebarProjectOperation {
      const admitted = workspace.currentProject()
      return {
        fs: admitted.fs,
        ...captureOwnedOperation({
          owner: admitted,
          generation: admitted.revision,
          isCurrent: () => workspace.currentProject() === admitted
        })
      }
    }
  } as unknown as SidebarHost
  const toast = { add: vi.fn() }
  const options = { host, toast, ownerRevision: () => workspace.project().revision }
  function setup<T>(factory: () => T) {
    const scope = createLifetime()

    scopes.push(scope)

    return { model: scope.run(factory)!, scope }
  }
  return { host, options, setup, workspace, search, git, status, extensions, toast }
}

describe('native sidebar bridges', () => {
  it('copies the full current line for a bounded search preview and retires pending copies', async () => {
    const test = fixture(),
      writeText = vi.fn(async () => {})
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      const fullLine = `${'prefix'.repeat(500)}😀needle tail`
      const readText = vi.fn(async () => `first\r\n${fullLine}\r\nlast`)
      test.host.readText = readText
      test.search[1](previous => ({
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
      const { model } = test.setup(() => useSearchPanel(test.options))
      await whenSettled()
      const row = model.snapshot().rows.find(row => row.type === 'match')!
      const copy = () =>
        model.commands
          .prepareMenu(row.key)
          .flat()
          .find(item => item.label === 'Copy Line')!
      model.commands.runMenu(copy().id)
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(fullLine))
      const pending = deferred<string>()
      readText.mockReturnValueOnce(pending.promise)
      model.commands.runMenu(copy().id)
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
    const scm = test.setup(() => useSourceControlPanel(test.options)).model
    expect(scm.snapshot().hasGit).toBe(true)
    expect(scm.snapshot().icons['a.json']).toEqual({ icon: 'file-code' })
    const unavailable = fixture()
    Object.defineProperty(unavailable.host, 'git', { value: undefined })
    expect(
      unavailable.setup(() => useSourceControlPanel(unavailable.options)).model.snapshot().hasGit
    ).toBe(false)
    const extensions = test.setup(() => useExtensionsPanel(test.options)).model
    extensions.commands.filter('no-match')
    await whenSettled()
    expect(extensions.snapshot()).toMatchObject({
      available: true,
      installedCount: 1 + bundledExtensions.filter(manifest => !manifest.contributes?.ui).length,
      rows: []
    })
    test.workspace.select(previous => ({ ...previous, kind: 'tauri', projectPath: '/project' }))
    await whenSettled()
    runtime.list.mockResolvedValue([{ name: 'World', path: '/project/worlds/World' }])
    runtime.listNative.mockResolvedValue({
      projectWorlds: [],
      minecraftRoots: ['/minecraft'],
      minecraftWorlds: []
    })
    const worlds = test.setup(() => useWorldsPanel(test.options)).model
    await vi.waitFor(() => expect(worlds.snapshot().listed).toBe(true))
    expect(worlds.snapshot()).toMatchObject({
      desktop: true,
      listed: true,
      total: 1,
      projectRoot: 'worlds',
      minecraftRoots: ['/minecraft'],
      canSync: true
    })
    expect(worlds.snapshot().rows[0]!.subtitle).toBe('worlds/World')
  })
  it('offers theme selection but no Disable action when build hooks keep running', async () => {
    const test = fixture()
    const record = test.extensions.records()[0]!
    Object.assign(record.manifest, { contributes: { loaders: [{ path: 'loader.js' }] } })
    test.extensions.records = () => [record]
    const { model } = test.setup(() => useExtensionsPanel(test.options))
    await whenSettled()
    const id = 'workspace:ext'
    expect(model.snapshot().rows.find(row => row.key === id)?.controllable).toBe(false)
    const labels = model.commands
      .prepareMenu(id)
      .flat()
      .map(item => item.label)
    expect(labels).toContain('Set Color Theme')
    expect(labels).not.toContain('Disable')
    model.commands.enable(id, false)
    expect(test.extensions.setEnabled).not.toHaveBeenCalled()

    // Previously disabled extensions must still be able to restore their themes.
    record.enabled = false
    const restore = model.commands
      .prepareMenu(id)
      .flat()
      .find(item => item.label === 'Enable Themes')
    expect(restore).toBeDefined()
    model.commands.runMenu(restore!.id)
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
    const { model } = test.setup(() => useWorldsPanel(test.options))
    await vi.waitFor(() => expect(model.snapshot().rows[0]?.path).toBe('/first/worlds/Demo'))
    model.commands.act('project:/first/worlds/Demo', 'export')
    await vi.waitFor(() => expect(model.snapshot().busy).toBe(true))
    test.workspace.select(previous => ({ ...previous, revision: 1, projectPath: '/second' }))
    await vi.waitFor(() => expect(model.snapshot().rows[0]?.path).toBe('/second/worlds/Demo'))
    model.commands.act('project:/second/worlds/Demo', 'delete')
    pending.resolve()
    await whenSettled()
    const confirmation = model.snapshot().confirmation!
    await model.commands.settle(confirmation.token, true)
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
    const { model } = test.setup(() => useWorldsPanel(test.options))
    await vi.waitFor(() => expect(runtime.bds.worlds).toHaveBeenCalledOnce())
    model.commands.refresh()
    await vi.waitFor(() => expect(model.snapshot().rows[0]?.active).toBe(true))
    older.resolve({ worlds: [{ ...world, active: false }], sources: [] })
    await older.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    await whenSettled()
    expect(model.snapshot().rows[0]?.active).toBe(true)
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
    const { model } = test.setup(() => useWorldsPanel(test.options))
    const key = 'server:/first/server/Flat'
    await vi.waitFor(() => expect(model.snapshot().rows[0]?.key).toBe(key))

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
    model.commands.act(key, 'open')
    await vi.waitFor(() => expect(model.snapshot().loading).toBe(true))
    expect.soft(runtime.bds.selectWorld).not.toHaveBeenCalled()
    expect.soft(model.snapshot().rows).toEqual([])
    pending.resolve()
    await vi.waitFor(() => expect(model.snapshot().error).toBe('Cannot read world roots'))
    model.commands.act(key, 'delete')
    await whenSettled()
    expect(model.snapshot().confirmation).toBeNull()
    expect(model.snapshot().rows).toEqual([])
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
    const worlds = test.setup(() => useWorldsPanel(test.options)).model
    await vi.waitFor(() =>
      expect(worlds.snapshot().rows.some(row => row.location === 'server')).toBe(true)
    )
    expect(worlds.snapshot()).toMatchObject({ serverAvailable: true, total: 3 })
    worlds.commands.openServer()
    expect(test.options.host.openServerPanel).toHaveBeenCalledOnce()
    const server = worlds.snapshot().rows.filter(row => row.location === 'server')
    expect(server.map(row => [row.name, row.active, row.subtitle])).toEqual([
      ['Test', true, 'Server world'],
      ['Flat', false, 'Flat Land']
    ])

    worlds.commands.act('server:/bds/worlds/Flat', 'open')
    await vi.waitFor(() => expect(runtime.bds.selectWorld).toHaveBeenCalledWith('/project', 'Flat'))

    worlds.commands.act('project:/project/worlds/World', 'pushServer')
    await whenSettled()
    const push = worlds.snapshot().confirmation!
    expect(push).toMatchObject({ kind: 'pushServer', action: 'Push' })
    await worlds.commands.settle(push.token, true)
    expect(runtime.bds.pushWorld).toHaveBeenCalledWith('/project', '/project/worlds/World', {
      replace: true
    })

    worlds.commands.act('server:/bds/worlds/Flat', 'delete')
    await whenSettled()
    await worlds.commands.settle(worlds.snapshot().confirmation!.token, true)
    expect(runtime.bds.deleteWorld).toHaveBeenCalledWith('/project', 'Flat')
    expect(runtime.deleteWorld).not.toHaveBeenCalled()
    runtime.bds.worlds.mockResolvedValue({ worlds: [], sources: [] })
  })
  it('rejects file and project replacements during the search debounce', async () => {
    vi.useFakeTimers()
    const test = fixture()
    const { model } = test.setup(() => useSearchPanel(test.options))
    model.commands.update({ query: 'old', replacement: 'replacement' })
    model.commands.search()
    await whenSettled()
    model.commands.update({ query: 'new' })
    model.commands.requestReplaceAll()
    model.commands.replaceFile('a.json')
    await whenSettled()
    expect.soft(model.snapshot().confirmReplace).toBeNull()
    expect(test.host.replace).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(280)
    model.commands.requestReplaceAll()
    await whenSettled()
    const token = model.snapshot().confirmReplace!.token
    model.commands.update({ caseSensitive: true })
    await model.commands.settleReplace(token, true)
    expect(test.host.replace).not.toHaveBeenCalled()
  })

  it('does not replace a new query in a file still displayed for the previous search', async () => {
    const test = fixture()
    const { model } = test.setup(() => useSearchPanel(test.options))
    model.commands.update({ query: 'old', replacement: 'replacement' })
    model.commands.search()
    await whenSettled()
    model.commands.update({ query: 'new' })
    model.commands.search()
    test.search[1](previous => ({ ...previous, loading: true }))
    await whenSettled()
    model.commands.replaceFile('a.json')
    await whenSettled()
    expect(test.host.replace).not.toHaveBeenCalled()
  })

  it('does not admit Replace All against results from a search that is still loading', async () => {
    const test = fixture()
    const { model } = test.setup(() => useSearchPanel(test.options))
    model.commands.update({ query: 'new query', replacement: 'replacement' })
    model.commands.search()
    test.search[1](previous => ({ ...previous, loading: true }))
    await whenSettled()
    model.commands.requestReplaceAll()
    await whenSettled()
    expect(model.snapshot().confirmReplace).toBeNull()
    expect(test.host.replace).not.toHaveBeenCalled()
    test.search[1](previous => ({ ...previous, loading: false }))
    await whenSettled()
    model.commands.requestReplaceAll()
    await whenSettled()
    expect(model.snapshot().confirmReplace?.count).toBe(1)
  })
  it('debounces Search, keeps exact replacement admission, and rejects project-switched confirmations and menus', async () => {
    vi.useFakeTimers()
    const test = fixture()
    const { model, scope } = test.setup(() => useSearchPanel(test.options))
    model.commands.update({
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
    model.commands.requestReplaceAll()
    await whenSettled()
    const token = model.snapshot().confirmReplace!.token
    model.commands.update({ replacement: 'later' })
    await model.commands.settleReplace(token, true)
    expect(test.host.replace).toHaveBeenCalledWith(
      expect.objectContaining({ pattern: 'old' }),
      'new',
      ['a.json']
    )
    model.commands.requestReplaceAll()
    await whenSettled()
    const stale = model.snapshot().confirmReplace!.token
    const menu = model.commands
      .prepareMenu(model.snapshot().rows[0]!.key)
      .flat()
      .find(item => item.label === 'Open')!
    test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))

    await whenSettled()
    await model.commands.settleReplace(stale, true)

    model.commands.runMenu(menu.id)
    expect(test.host.replace).toHaveBeenCalledTimes(1)

    expect(test.host.openFile).not.toHaveBeenCalled()
    model.commands.update({ query: 'not after dispose' })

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
    const { model } = test.setup(() => useSourceControlPanel(test.options))
    await vi.waitFor(() => expect(model.snapshot().history).toHaveLength(50))
    test.git.history.mockRejectedValueOnce(new Error('History unavailable'))
    model.commands.loadMore()
    await vi.waitFor(() => expect(model.snapshot().historyError).toBe('History unavailable'))
    expect(model.snapshot().history).toHaveLength(50)
    expect(model.snapshot().historyHasMore).toBe(true)
    model.commands.retryHistory()
    await vi.waitFor(() => expect(model.snapshot().history).toHaveLength(73))
    expect(model.snapshot().historyError).toBeNull()
    expect(test.git.history.mock.calls.map(call => call[1])).toEqual([51, 101, 101])
  })

  it('delegates SCM staging/diffs and invalidates discard/branch menu tickets on activation replacement', async () => {
    const test = fixture()
    const { model } = test.setup(() => useSourceControlPanel(test.options))
    await vi.waitFor(() => expect(model.snapshot().branches.length).toBe(2))
    const key = model.snapshot().rows.find(row => row.type === 'file')!.key
    model.commands.open(key)
    await vi.waitFor(() => expect(test.host.openDiff).toHaveBeenCalledOnce())
    model.commands.stage([key])

    await vi.waitFor(() => expect(test.git.stage).toHaveBeenCalledWith(['a.json']))
    await vi.waitFor(() => expect(model.snapshot().busy).toBe(false))
    model.commands.requestDiscard([key])
    await whenSettled()

    const token = model.snapshot().discard!.token
    const menu = model.commands
      .prepareMenu(key, [])
      .flat()
      .find(item => item.label === 'Open File')!
    test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))

    await whenSettled()
    await model.commands.settleDiscard(token, true)

    model.commands.runMenu(menu.id)
    expect(test.git.discard).not.toHaveBeenCalled()

    expect(test.host.openFile).not.toHaveBeenCalled()
    model.commands.branch('delete', 'main')

    expect(test.git.deleteBranch).not.toHaveBeenCalled()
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
    const { model } = test.setup(() => useSourceControlPanel(test.options))
    await vi.waitFor(() => expect(model.snapshot().branches.length).toBe(2))

    model.commands.act('push')
    await vi.waitFor(() => expect(model.snapshot().publish?.plan?.head).toBe('abc'))
    expect(test.git.push).not.toHaveBeenCalled()
    const token = model.snapshot().publish!.token
    expect(model.snapshot().publish!.remote).toBe('origin')
    model.commands.updatePublish(token, { remote: '' })
    await whenSettled()
    expect(model.snapshot().publish).toMatchObject({ remote: '', name: '' })
    model.commands.updatePublish(token, { remote: 'fork' })
    await model.commands.settlePublish(token, true)
    expect(test.git.publish).toHaveBeenLastCalledWith({
      remote: 'fork',
      newRemoteUrl: null,
      pushUrls: ['git@example.com:me/pack.git'],
      branch: 'main',
      head: 'abc'
    })
    expect(model.snapshot().publish).toMatchObject({
      stale: true,
      pending: false,
      remote: 'fork',
      plan: { head: 'def' }
    })

    const report = ' * [new branch]      main -> main'
    test.git.publish.mockResolvedValueOnce({ type: 'published', output: report })
    await model.commands.settlePublish(token, true)
    expect(test.git.publish).toHaveBeenLastCalledWith(expect.objectContaining({ head: 'def' }))
    expect(model.snapshot().publish).toBeNull()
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
    const { model } = test.setup(() => useSourceControlPanel(test.options))
    await vi.waitFor(() => expect(model.snapshot().branches.length).toBe(2))
    model.commands.act('publish')
    await vi.waitFor(() => expect(model.snapshot().publish?.plan).toBeTruthy())
    const token = model.snapshot().publish!.token
    model.commands.updatePublish(token, { remote: 'fork' })
    await model.commands.settlePublish(token, true)
    expect(model.snapshot().publish).toMatchObject({
      stale: true,
      remote: '',
      name: 'fork',
      url: '',
      reviewed: null
    })
    await model.commands.settlePublish(token, true)
    expect(test.git.publish).toHaveBeenCalledOnce()
  })

  it('reviews a new remote before publishing and closes with the kept-remote error', async () => {
    const test = fixture()
    const { model } = test.setup(() => useSourceControlPanel(test.options))
    await vi.waitFor(() => expect(model.snapshot().branches.length).toBe(2))
    model.commands.act('sync')
    await vi.waitFor(() => expect(model.snapshot().publish?.plan).toBeTruthy())
    const token = model.snapshot().publish!.token
    expect(model.snapshot().publish).toMatchObject({ remote: '', name: 'origin', reviewed: null })

    await model.commands.settlePublish(token, true)
    expect(test.git.publish).not.toHaveBeenCalled()
    model.commands.updatePublish(token, { url: ' /srv/pack.git ' })
    test.git.publishPlan.mockResolvedValue({
      branch: 'main',
      head: 'abc',
      subject: 'First',
      remotes: [],
      newRemote: { name: 'origin', pushUrls: ['/srv/pack.git'] }
    })
    await model.commands.reviewPublish(token)
    expect(test.git.publishPlan).toHaveBeenLastCalledWith({
      name: 'origin',
      url: '/srv/pack.git'
    })
    expect(model.snapshot().publish!.reviewed).toEqual({
      name: 'origin',
      pushUrls: ['/srv/pack.git']
    })
    model.commands.updatePublish(token, { name: 'upstream' })
    await whenSettled()
    expect(model.snapshot().publish!.reviewed).toBeNull()
    model.commands.updatePublish(token, { name: 'origin' })
    await model.commands.reviewPublish(token)

    const message = 'Added remote `origin`, but publishing failed. The remote was kept.'
    test.git.publish.mockRejectedValueOnce(new Error(message))
    await model.commands.settlePublish(token, true)
    expect(test.git.publish).toHaveBeenLastCalledWith({
      remote: 'origin',
      newRemoteUrl: '/srv/pack.git',
      pushUrls: ['/srv/pack.git'],
      branch: 'main',
      head: 'abc'
    })
    expect(model.snapshot().publish).toBeNull()
    expect(model.snapshot().error).toBe(message)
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
      const { model } = test.setup(() => useSourceControlPanel(test.options))
      await vi.waitFor(() => expect(model.snapshot().history).toHaveLength(1))
      const items = model.commands.prepareMenu('history:abcdef', []).flat()
      expect(items.map(item => item.label)).toEqual(['Copy Commit ID', 'Copy Commit Message'])
      model.commands.runMenu(items[0]!.id)
      await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith('abcdef'))
      const message = model.commands
        .prepareMenu('history:abcdef', [])
        .flat()
        .find(item => item.label === 'Copy Commit Message')!
      model.commands.runMenu(message.id)
      await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith('Restore commit actions'))
      const stale = model.commands.prepareMenu('history:abcdef', []).flat()[0]!
      test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))
      await whenSettled()
      model.commands.runMenu(stale.id)
      expect(writeText).toHaveBeenCalledTimes(2)
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('projects the existing Agent owner and cancels rename when project activation changes', async () => {
    const test = fixture()
    const renamingId = createSignal<string | null>(null)
    const threads = [
      {
        id: 'one',
        title: 'Thread',
        provider: 'codex',
        updatedAt: 1,
        messages: [{ role: 'assistant', text: 'Finished.' }]
      }
    ]
    const state = () => ({
      threads,
      activeThread: null,
      activeId: 'one',
      changesets: [],
      runs: {},
      statuses: {},
      reviewing: [],
      reviewLoading: false,
      reviewStorageError: null,
      threadStorageError: null,
      hostError: null,
      canEdit: true,
      description: 'Codex',
      pending: null,
      question: null,
      undoText: null,
      sections: {},
      renamingId: renamingId[0](),
      renameDraft: ''
    })
    const controller = {
      threads: () => threads,
      activeThread: () => null,
      activeId: () => 'one',
      changesets: () => [],
      running: () => false,
      runs: () => ({}),
      statuses: () => ({}),
      reviewing: () => [],
      reviewLoading: () => false,
      reviewStorageError: () => null,
      threadStorageError: () => null,
      hostError: () => null,
      canEdit: () => true,
      description: () => 'Codex',
      pending: () => null,
      question: () => null,
      undoText: () => null,
      renamingId: renamingId[0],
      renameDraft: () => '',
      read: state,
      snapshot: state,
      setRenameDraft: vi.fn(),
      changesetFor: vi.fn(() => null),
      openThread: vi.fn(),
      beginRename: vi.fn((id: string) => {
        renamingId[1](id)
      }),
      commitRename: vi.fn(),
      cancelRename: vi.fn(() => {
        renamingId[1](null)
      }),
      acceptChanges: vi.fn(),
      rejectChanges: vi.fn(),
      requestSummon: vi.fn()
    } as unknown as AgentController
    const { model, scope } = test.setup(() => useAgentPanel({ ...test.options, agent: controller }))
    expect(model.snapshot().done[0]).toMatchObject({
      title: 'Thread',
      outcome: 'Finished.',
      active: true
    })
    model.commands.open('missing')

    expect(controller.openThread).not.toHaveBeenCalled()
    model.commands.open('one')

    expect(controller.openThread).toHaveBeenCalledWith('one')
    model.commands.beginRename('one')

    test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))

    await whenSettled()
    expect(model.snapshot().rename).toBeNull()
    scope.dispose()

    model.commands.summon()

    expect(controller.requestSummon).not.toHaveBeenCalled()
  })

  it('keeps ExtensionHost refs intact and rejects stale deletion after the dirty guard hands off projects', async () => {
    const test = fixture()
    const gate = deferred<boolean>()
    let deleteWork!: () => unknown
    test.host.withDirtyGuard = vi.fn(async work => {
      deleteWork = work

      return gate.promise
    })
    const { model } = test.setup(() => useExtensionsPanel(test.options))
    model.commands.enable('workspace:ext', false)
    expect(test.extensions.setEnabled).toHaveBeenCalledWith(test.extensions.records()[0], false)
    model.commands.requestDelete('workspace:ext')
    await whenSettled()

    const token = model.snapshot().confirmation!.token
    const pending = model.commands.settleDelete(token, true)
    test.workspace.select(previous => ({ ...previous, revision: previous.revision + 1 }))

    await whenSettled()

    await deleteWork()

    gate.resolve(true)

    await pending
    expect(test.extensions.deleteExtension).not.toHaveBeenCalled()

    expect(model.snapshot().busy).toBe(false)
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
      const { model } = test.setup(() => useWorldsPanel(test.options))
      await vi.waitFor(() => expect(model.snapshot().listed).toBe(true))
      model.commands.act(
        push ? 'project:' + project.path : 'minecraft:' + installed.path,
        direction
      )
      await vi.waitFor(() => expect(runtime.plan).toHaveBeenCalled())
      await whenSettled()
      expect(test.toast.add).not.toHaveBeenCalled()
      expect(model.snapshot().confirmation).toMatchObject({
        kind: 'sync',
        action: 'Overwrite',
        plan
      })
      expect(runtime.execute).not.toHaveBeenCalled()
      expect(model.snapshot().busy).toBe(false)
      await model.commands.settle(model.snapshot().confirmation!.token, true)
      // The host gets what the user saw, so it can refuse other folders.
      expect(runtime.execute).toHaveBeenCalledExactlyOnceWith('/project', plan)
      expect(model.snapshot().confirmation).toBeNull()
    }
  )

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
    const { model } = test.setup(() => useWorldsPanel(test.options))
    await vi.waitFor(() => expect(model.snapshot().listed).toBe(true))
    const rows = () => model.snapshot().rows.map(row => [row.displayName, row.subtitle])
    expect(rows()).toEqual([
      ['Arena', 'b='],
      ['Zoo', 'a=']
    ])
    model.commands.act('minecraft:/minecraft/b=', 'open')
    await vi.waitFor(() => expect(runtime.launch).toHaveBeenLastCalledWith('b=', 'preview'))
    model.commands.filter('are')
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
    const { model, scope } = test.setup(() => useWorldsPanel(test.options))
    await vi.waitFor(() => expect(model.snapshot().rows.length).toBe(1))
    model.commands.act(model.snapshot().rows[0]!.key, 'push')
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
    expect(model.snapshot().confirmation).toBeNull()

    expect(runtime.execute).not.toHaveBeenCalled()
    scope.dispose()

    model.commands.refresh()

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
    test.workspace.currentProject().fs.exists = vi.fn(async () => true)
    try {
      const { model, scope } = test.setup(() => useWorldsPanel(test.options))
      await vi.waitFor(() => expect(model.snapshot().rows[0]?.preview).toBe('blob:world-1'))
      model.commands.refresh()
      await vi.waitFor(() => expect(model.snapshot().rows[0]?.preview).toBe('blob:world-2'))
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
    const worlds = test.setup(() => useWorldsPanel(test.options)).model
    await vi.waitFor(() => expect(started).toBe(3))
    server.resolve({
      worlds: [{ name: 'Server', path: '/bds/worlds/Server', active: true }],
      sources: []
    })
    configured.resolve([{ name: 'Project', path: '/project/worlds/Project' }])
    native.resolve({ projectWorlds: [], minecraftRoots: ['/minecraft'], minecraftWorlds: [] })
    await vi.waitFor(() => expect(worlds.snapshot().listed).toBe(true))
    expect(worlds.snapshot()).toMatchObject({
      total: 2,
      minecraftRoots: ['/minecraft'],
      serverAvailable: true
    })
    expect(worlds.snapshot().rows.map(row => [row.location, row.name])).toEqual([
      ['project', 'Project'],
      ['server', 'Server']
    ])
  })
})

it('restores Search drafts without executing searches or retaining replace admission, and clears pending debounce', async () => {
  vi.useFakeTimers()
  const test = fixture()
  const { model, scope } = test.setup(() => useSearchPanel(test.options))
  model.commands.update({ query: 'pending', replacement: 'new' })
  model.commands.restore({
    query: 'remembered',
    replacement: 'draft',
    include: 'BP/**',
    exclude: '*.lang',
    caseSensitive: true,
    wholeWord: false,
    regex: true,
    showReplace: true,
    showDetails: true
  })
  await whenSettled()
  await vi.advanceTimersByTimeAsync(500)
  expect(test.host.find).not.toHaveBeenCalled()
  expect(model.snapshot()).toMatchObject({
    query: 'remembered',
    replacement: 'draft',
    searched: false,
    confirmReplace: null
  })
  model.commands.requestReplaceAll()
  await whenSettled()
  expect(model.snapshot().confirmReplace).toBeNull()
  model.commands.update({ query: 'intentional' })
  await vi.advanceTimersByTimeAsync(280)
  expect(test.host.find).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pattern: 'intentional' })
  )
  model.commands.update({ query: 'queued again' })
  model.commands.clear()
  await vi.advanceTimersByTimeAsync(500)
  expect(test.host.find).toHaveBeenCalledOnce()
  expect(model.snapshot().query).toBe('')
  scope.dispose()
  model.commands.restore({
    query: 'retired',
    replacement: '',
    include: '',
    exclude: '',
    caseSensitive: false,
    wholeWord: false,
    regex: false,
    showReplace: false,
    showDetails: false
  })
  expect(model.snapshot().query).toBe('')
})
