import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { createSignal, flush, type Accessor } from 'solid-js'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { GitPublishPlan, GitStatus } from '@salplabs/ide-runtime/protocol'
import { createPublish } from '~/workbench/sourceControl/publish'
import type { SidebarHost } from '../sidebarHost'
import type { SourceControl } from '~/workbench/sourceControl/sourceControl'
import type { TurnChangeset } from '~/workbench/agent/changes/changeset'
import type { AgentRunView } from '~/workbench/agent/threads/run'
import type { AgentThread } from '~/workbench/agent/threads/threads'
import type { Panels } from '../panels'
import { createThreadSummary, type AgentThreads } from '~/workbench/agent/threads/agentThreads'
import type { ExtensionRow } from '~/extensions/extensions'
import type { SearchRow } from '~/workbench/search/search'
import type { WorldRow, Worlds } from '~/minecraft/worlds/worlds'
import { testModel } from '../../../../test/testState'
import { SidebarProvider } from './SidebarContext'
import { lazyPanel } from './lazyPanel'
import { SidebarPanel, preloadPanel } from './SidebarPanel'
import { ScmBranchPicker } from '~/workbench/sourceControl/ui/ScmBranchPicker'
import type { PanelId } from '../panelContracts'
import { sidebarPanelIds } from '../sidebarPanes'
import { latePart } from '../../../../test/latePart'

vi.mock('~/workbench/agent/threads/projection', async original => ({
  ...(await original<object>()),
  projectReview: () => ({ title: 'Cow', verification: { label: 'No new problems' } })
}))
beforeAll(async () => {
  await Promise.all(sidebarPanelIds.map(preloadPanel))
})

const base = { revision: 1, loading: false, error: null }
const status: GitStatus = {
  available: true,
  isRepository: true,
  supported: true,
  projectRoot: '/',
  repositoryRoot: '/',
  gitVersion: '2',
  branch: 'main',
  upstream: null,
  head: 'abc',
  ahead: 0,
  behind: 0,
  detached: false,
  mergeInProgress: false,
  rebaseInProgress: false,
  entries: [],
  message: null
}
const thread = {
  id: 'one',
  title: 'My thread',
  messages: [{ role: 'assistant', text: 'Finished.' }],
  updatedAt: 0
} as AgentThread
const node = (patch: Partial<AgentThread> = {}, level = 0, children = 0) => ({
  thread: { ...thread, ...patch },
  level,
  children
})
type Statuses = ReturnType<AgentThreads['agent']['states']['statuses']>

/** What the panels show, as plain values. */
const initial = () => ({
  search: {
    ...base,
    settings: {
      query: '',
      replacement: '',
      include: '',
      exclude: '',
      caseSensitive: false,
      wholeWord: false,
      regex: false,
      showReplace: false,
      showDetails: false
    },
    searched: true,
    rows: [
      { type: 'file', key: 'f:a.json', path: 'a.json', count: 1 },
      {
        type: 'match',
        key: 'm:a',
        path: 'a.json',
        match: { path: 'a.json', line: 1, column: 1, endColumn: 4, preview: 'old value' }
      }
    ] as SearchRow[],
    fileCount: 1,
    resultCount: 1,
    confirmation: null
  },
  agent: {
    revision: 1,
    filter: '',
    count: 1,
    running: 0,
    sections: {
      pinned: [],
      needsYou: [],
      working: [],
      snoozed: [],
      archived: [],
      done: [node()]
    } as ReturnType<AgentThreads['sections']>,
    changes: {} as Record<string, TurnChangeset>,
    statuses: {} as Statuses,
    runs: {} as Record<string, Partial<AgentRunView>>,
    renaming: null as { id: string; title: string } | null,
    hostError: null as string | null,
    canEdit: true
  },
  worlds: {
    ...base,
    listed: true,
    total: 1,
    projectRoot: 'worlds',
    minecraftFound: false,
    available: true,
    desktop: false,
    canCreate: true,
    canSync: false,
    busy: false,
    serverAvailable: false,
    filter: '',
    rows: {
      project: [
        {
          key: 'project:World',
          location: 'project',
          name: 'World',
          title: 'World',
          path: 'worlds/World',
          subtitle: 'worlds/World'
        }
      ] as WorldRow[],
      minecraft: [] as WorldRow[],
      server: [] as WorldRow[]
    },
    confirmation: null
  },
  extensions: {
    ...base,
    busy: null as string | null,
    catalogError: null as string | null,
    stale: false,
    scriptsBlocked: false,
    filter: '',
    rows: {
      project: [] as ExtensionRow[],
      global: [] as ExtensionRow[],
      available: [
        {
          key: 'available:example',
          id: 'example',
          section: 'available',
          name: 'Example extension',
          description: 'A theme',
          icon: 'puzzle',
          iconUrl: null,
          version: '1.0.0',
          action: 'add',
          target: undefined,
          off: false,
          errors: [],
          installed: null
        }
      ] as ExtensionRow[]
    },
    confirmation: null
  }
})
type State = ReturnType<typeof initial>

function source<T>(value: T) {
  const [read] = createSignal<T>(() => value)
  return read
}
const menu = () => vi.fn((_key: string | null) => [])
function fixture(configure?: (state: State, scm: SourceControl) => void) {
  const sourceControl = {
    revision: source(1),
    refreshing: source(false),
    error: source(null),
    hasGit: () => true,
    supported: source(true),
    busy: () => false,
    status: source(status),
    groups: source({
      merge: [],
      staged: [],
      changes: []
    }),
    rows: source([]),
    history: () => [],
    branches: source([]),
    message: () => '',
    canCommit: source(false),
    historyLoading: () => false,
    historyError: () => null,
    historyHasMore: () => false,
    viewMode: source('list'),
    confirmation: () => null,
    publishing: source(null),
    refresh: vi.fn(),
    setMessage: vi.fn(),
    commit: vi.fn(),
    publishBranch: vi.fn(),
    loadMoreHistory: vi.fn(),
    retryHistory: vi.fn(),
    checkout: vi.fn(),
    createBranch: vi.fn(),
    deleteBranch: vi.fn(),
    historyMenu: vi.fn(() => []),
    rowMenu: vi.fn(() => [])
  } satisfies Partial<SourceControl> as unknown as SourceControl
  const values = initial()
  configure?.(values, sourceControl)
  const [state, setState] = createSignal(values)
  const update = <K extends keyof State>(panel: K, patch: Partial<State[K]>) => {
    setState(state => ({ ...state, [panel]: { ...state[panel], ...patch } }))
    flush()
  }
  const cell = <T,>(read: () => T) => ({
    get value() {
      return read()
    }
  })
  const agent = {
    providers: {
      native: true,
      error: cell(() => state().agent.hostError),
      defaults: cell(() => ({ provider: 'codex', model: '' }))
    },
    threads: {
      list: cell(() => []),
      activeId: cell(() => 'one'),
      growing: cell(() => ({})),
      saveError: cell(() => null),
      undoable: cell(() => null)
    },
    runs: { view: (id: string) => state().agent.runs[id] ?? null, stop: vi.fn() },
    changes: { loading: cell(() => false) },
    review: { inProgress: cell(() => new Set()), accept: vi.fn() },
    states: { statuses: () => state().agent.statuses },
    desk: { summon: vi.fn() },
    actions: {
      create: vi.fn(),
      renaming: cell(() => state().agent.renaming),
      open: vi.fn(),
      beginRename: vi.fn(),
      cancelRename: vi.fn()
    },
    removal: { archive: vi.fn() },
    files: { canEdit: () => state().agent.canEdit },
    loadError: () => null
  }
  const panels = {
    sourceControl,
    search: testModel<Panels['search']>(
      () => state().search,
      {
        update: vi.fn(),
        search: vi.fn(),
        requestReplaceAll: vi.fn(),
        open: vi.fn(),
        expanded: () => true,
        rowMenu: menu()
      },
      ['settings']
    ),
    agent: latePart(
      testModel<AgentThreads>(() => state().agent, {
        agent,
        run: (work: () => unknown) => void work(),
        expand: vi.fn(),
        expanded: () => true,
        summary: (thread: Accessor<AgentThread>) =>
          createThreadSummary(
            {
              agent: agent as unknown as AgentThreads['agent'],
              changesOf: id => state().agent.changes[id],
              titleOf: () => undefined
            },
            thread
          ),
        rowMenu: menu()
      })
    ),
    worlds: latePart(
      testModel<Worlds>(() => state().worlds, {
        act: vi.fn(),
        create: vi.fn(),
        openServer: vi.fn(),
        setFilter: vi.fn(),
        preview: () => undefined,
        rowMenu: menu()
      })
    ),
    extensions: testModel<Panels['extensions']>(() => state().extensions, {
      act: vi.fn(),
      open: vi.fn(),
      icon: () => undefined,
      details: { id: () => null },
      rowMenu: menu()
    })
  }
  return { panels, sourceControl, agent, update }
}
function mount(pane: PanelId, configure?: Parameters<typeof fixture>[0]) {
  const test = fixture(configure)
  const [request, focus] = createSignal<SidebarHost['focusRequest']>(null)
  const view = render(() => (
    <SidebarProvider request={request()}>
      <SidebarPanel pane={pane} panels={test.panels as unknown as Panels} />
    </SidebarProvider>
  ))
  flush()
  return { ...test, view, focus }
}
function finish(test: ReturnType<typeof mount>) {
  test.view.unmount()
}

describe('lazy panels', () => {
  it('renders a panel that was not preloaded and retries a failed chunk', async () => {
    let fail = true
    const Panel = lazyPanel<{ label: string }>(async () => {
      if (fail) throw new Error('chunk gone')
      return props => <p>{props.label}</p>
    })
    const view = render(() => <Panel label="ready" />)
    await waitFor(() => expect(view.getByText('chunk gone')).toBeDefined())
    fail = false
    fireEvent.click(view.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(view.getByText('ready')).toBeDefined())
    view.unmount()
  })
  it.each(['agent', 'worlds'] as const)('offers to load %s again after a failure', pane => {
    const show = vi.fn()
    const failed = Object.assign(() => null, { error: () => 'offline', show })
    const view = render(() => (
      <SidebarPanel pane={pane} panels={{ [pane]: failed } as unknown as Panels} />
    ))
    expect(view.getByText('offline')).toBeDefined()
    fireEvent.click(view.getByRole('button', { name: 'Try again' }))
    expect(show).toHaveBeenCalledOnce()
    view.unmount()
  })
})

describe('native activity panels', () => {
  it('shows the current branch and sync distance in the source control header', () => {
    const test = mount('sourceControl', (_, scm) => {
      scm.status = source({
        ...status,
        branch: 'feature/polish',
        ahead: 2,
        behind: 1
      })
    })
    const header = test.view.getByRole('heading', { name: 'Source Control' }).closest('header')!
    expect(header.textContent).toContain('feature/polish')
    expect(test.view.getByLabelText('2 ahead').textContent).toBe('↑2')
    expect(test.view.getByLabelText('1 behind').textContent).toBe('↓1')
    finish(test)
  })
  it('opens the server panel from world actions and expands a collapsed section on a manage-worlds request', () => {
    localStorage.setItem('salp.sidebar.worlds.open', JSON.stringify({ server: false }))
    const test = mount('worlds', state => {
      state.worlds.desktop = true
      state.worlds.serverAvailable = true
    })
    const { view } = test
    const section = view.getByRole('button', { name: /^Server Worlds/ })
    expect(section.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(section)
    flush()
    fireEvent.click(view.getByRole('button', { name: 'Open Server Panel' }))
    expect(test.panels.worlds()!.openServer).toHaveBeenCalledOnce()
    fireEvent.click(section)
    flush()
    expect(section.getAttribute('aria-expanded')).toBe('false')
    test.focus({ pane: 'worlds', section: 'server', serial: 1 })
    flush()
    expect(section.getAttribute('aria-expanded')).toBe('true')
    expect(test.panels.worlds()!.setFilter).toHaveBeenCalledWith('')
    finish(test)
    localStorage.removeItem('salp.sidebar.worlds.open')
  })

  it('shows the actual desktop capability boundary without exposing unavailable Git controls', () => {
    const test = mount('sourceControl', (_, scm) => {
      scm.hasGit = () => false
    })
    expect(test.view.getByText('Source control lives in the desktop app')).toBeDefined()
    expect(test.view.queryByRole('textbox', { name: 'Commit message' })).toBeNull()
    expect(test.view.queryByRole('button', { name: 'Stage All Changes' })).toBeNull()
    fireEvent.click(test.view.getByRole('button', { name: 'Refresh Source Control' }))
    expect(test.sourceControl.refresh).toHaveBeenCalledOnce()
    finish(test)
  })
  it('shows a failed initial Git status and lets the user retry', () => {
    const test = mount('sourceControl', (_, scm) => {
      scm.status = source(null)
      scm.supported = source(false)
      scm.refreshing = source(false)
      scm.error = source('Git index unreadable')
    })
    expect(test.view.getByText('Git index unreadable')).toBeDefined()
    expect(test.view.queryByLabelText('Loading source control')).toBeNull()
    fireEvent.click(test.view.getByRole('button', { name: 'Refresh Source Control' }))
    expect(test.sourceControl.refresh).toHaveBeenCalledOnce()
    finish(test)
  })
  it('renders Search results and routes search edits, submit, and preview opens to the shared owner', () => {
    const test = mount('search')
    fireEvent.input(test.view.getByRole('textbox', { name: 'Search project' }), {
      target: { value: 'needle' }
    })
    fireEvent.keyDown(test.view.getByRole('textbox', { name: 'Search project' }), { key: 'Enter' })
    expect(test.panels.search.update).toHaveBeenCalledWith({ query: 'needle' })
    expect(test.panels.search.search).toHaveBeenCalledOnce()
    fireEvent.keyDown(test.view.getByRole('textbox', { name: 'Search project' }), {
      key: 'c',
      code: 'KeyC',
      altKey: true
    })
    expect(test.panels.search.update).toHaveBeenCalledWith({ caseSensitive: true })
    expect(screen.getByText('a.json')).toBeDefined()
    fireEvent.click(test.view.getAllByRole('treeitem')[1]!)
    expect(test.panels.search.open).toHaveBeenCalledWith(expect.objectContaining({ key: 'm:a' }), {
      preview: true,
      side: false
    })
    finish(test)
  })
  it('submits replacement with Enter and blocks Replace All while results are loading', () => {
    const test = mount('search', state => {
      state.search.settings.showReplace = true
    })
    const replacement = test.view.getByRole('textbox', { name: 'Replacement' })
    fireEvent.input(replacement, { target: { value: 'new value' } })
    fireEvent.keyDown(replacement, { key: 'Enter' })
    expect(test.panels.search.update).toHaveBeenCalledWith({ replacement: 'new value' })
    expect(test.panels.search.requestReplaceAll).toHaveBeenCalledOnce()
    finish(test)

    const loading = mount('search', state => {
      state.search.settings.showReplace = true
      state.search.loading = true
    })
    expect(
      loading.view.getByRole('button', { name: 'Replace All' }).getAttribute('aria-disabled')
    ).toBe('true')
    fireEvent.keyDown(loading.view.getByRole('textbox', { name: 'Replacement' }), { key: 'Enter' })
    expect(loading.panels.search.requestReplaceAll).not.toHaveBeenCalled()
    finish(loading)

    const empty = mount('search', state => {
      state.search.settings.showReplace = true
      state.search.resultCount = 0
      state.search.rows = []
    })
    fireEvent.keyDown(empty.view.getByRole('textbox', { name: 'Replacement' }), { key: 'Enter' })
    expect(empty.panels.search.requestReplaceAll).not.toHaveBeenCalled()
    finish(empty)
  })
  it('keeps Search toggle state owned by its bridge and reuses controls when its settings update', () => {
    const test = mount('search')
    const { view } = test
    const replace = view.getByRole('button', { name: 'Toggle Replace' })
    const details = view.getByRole('button', { name: 'Toggle Search Details' })
    const matchCase = view.getByRole('button', { name: 'Match Case' })
    const query = view.getByRole('textbox', { name: 'Search project' })
    for (const button of [replace, details, matchCase]) {
      expect(button.getAttribute('aria-pressed')).toBe('false')
      fireEvent.click(button)
      expect(button.getAttribute('aria-pressed')).toBe('false')
    }
    expect(vi.mocked(test.panels.search.update).mock.calls).toEqual([
      [{ showReplace: true }],
      [{ showDetails: true }],
      [{ caseSensitive: true }]
    ])
    const { settings } = initial().search
    test.update('search', {
      settings: { ...settings, showReplace: true, showDetails: true, caseSensitive: true }
    })
    for (const button of [replace, details, matchCase])
      expect(button.getAttribute('aria-pressed')).toBe('true')
    const replacement = view.getByRole('textbox', { name: 'Replacement' })
    const queryField = query.closest('.salp-text-field')!
    const replacementField = replacement.closest('.salp-text-field')!
    const grid = queryField.parentElement!
    expect(grid.classList.contains('grid')).toBe(true)
    expect(replacementField.parentElement).toBe(grid)
    // Hidden tooltip hints sit beside their triggers but take no grid cell.
    const cells = [...grid.children].filter(cell => !cell.matches('[data-slot="tooltip-content"]'))
    expect(cells.indexOf(queryField)).toBe(1)
    expect(cells.indexOf(replacementField)).toBe(4)
    expect(cells.indexOf(details)).toBe(2)
    expect(view.getByRole('textbox', { name: 'Files to include' })).toBeDefined()
    expect(view.getByRole('button', { name: 'Toggle Replace' })).toBe(replace)
    expect(view.getByRole('button', { name: 'Match Case' })).toBe(matchCase)
    expect(view.getByRole('textbox', { name: 'Search project' })).toBe(query)
    finish(test)
  })
  it('edits labeled Search pattern tags without sending drafts or normalizing their displayed text', () => {
    let { settings } = initial().search
    settings = { ...settings, showDetails: true, include: ' BP , *.json ' }
    const test = mount('search', state => {
      state.search.settings = settings
    })
    const { view } = test
    vi.mocked(test.panels.search.update).mockImplementation((patch: object) => {
      settings = { ...settings, ...patch }
      test.update('search', { settings })
    })
    const include = view.getByRole('textbox', { name: 'Files to include' })
    const exclude = view.getByRole('textbox', { name: 'Files to exclude' })
    expect(
      view.getByText('Include').closest('.salp-field-leading')?.getAttribute('aria-hidden')
    ).toBe('true')
    expect(
      view.getByText('Exclude').closest('.salp-field-leading')?.getAttribute('aria-hidden')
    ).toBe('true')
    expect(view.getByRole('button', { name: 'Remove BP' })).toBeDefined()
    expect(view.queryByRole('button', { name: 'Remove BP/**' })).toBeNull()
    fireEvent.input(include, { target: { value: 'RP/**' } })
    flush()
    expect(test.panels.search.update).not.toHaveBeenCalled()
    fireEvent.keyDown(include, { key: ',' })
    flush()
    expect(test.panels.search.update).toHaveBeenLastCalledWith({ include: 'BP, *.json, RP/**' })
    expect(view.getByRole('button', { name: 'Remove RP/**' })).toBeDefined()
    expect((include as HTMLInputElement).value).toBe('')
    fireEvent.keyDown(include, { key: 'Backspace' })
    flush()
    expect(test.panels.search.update).toHaveBeenLastCalledWith({ include: 'BP, *.json' })
    fireEvent.paste(exclude, { clipboardData: { getData: () => '**/generated/**, *.lang' } })
    flush()
    expect(test.panels.search.update).toHaveBeenLastCalledWith({
      exclude: '**/generated/**, *.lang'
    })
    expect(view.getByRole('button', { name: 'Remove **/generated/**' })).toBeDefined()
    expect(view.getByRole('button', { name: 'Remove *.lang' })).toBeDefined()
    fireEvent.click(view.getByRole('button', { name: 'Remove BP' }))
    flush()
    expect(test.panels.search.update).toHaveBeenLastCalledWith({ include: '*.json' })
    fireEvent.input(include, { target: { value: '*.png' } })
    flush()
    fireEvent.keyDown(include, { key: 'Enter' })
    flush()
    expect(test.panels.search.update).toHaveBeenLastCalledWith({ include: '*.json, *.png' })
    expect(test.panels.search.search).not.toHaveBeenCalled()
    fireEvent.input(exclude, { target: { value: 'unfinished pattern' } })
    flush()
    const changes = vi.mocked(test.panels.search.update).mock.calls.length
    test.update('search', { revision: 2 })
    expect((exclude as HTMLInputElement).value).toBe('')
    expect(test.panels.search.update).toHaveBeenCalledTimes(changes)
    finish(test)
  })
  it('routes Source Control commit shortcuts without creating another Git manager', () => {
    const test = mount('sourceControl', (_, scm) => {
      scm.canCommit = source(true)
    })
    const input = test.view.getByRole('textbox', { name: 'Commit message' })
    fireEvent.input(input, { target: { value: 'Commit title' } })
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(test.sourceControl.setMessage).toHaveBeenCalledWith('Commit title')
    expect(test.sourceControl.commit).toHaveBeenCalledOnce()
    finish(test)
  })
  it('opens the publish review from Publish Branch', () => {
    const test = mount('sourceControl')
    fireEvent.click(test.view.getByRole('button', { name: 'Publish Branch…' }))
    expect(test.sourceControl.publishBranch).toHaveBeenCalledOnce()
    finish(test)
  })
  /** The dialog over its real form; only Git itself is a fake. */
  function mountPublish(plan: Omit<GitPublishPlan, 'branch' | 'head' | 'subject'>) {
    const git = {
      busy: () => false,
      publish: vi.fn(async () => true),
      publishPlan: vi.fn(async () => ({
        branch: 'main',
        head: '0123456789abcdef0123456789abcdef01234567',
        subject: 'Add the pack',
        ...plan
      }))
    }
    const close = vi.fn()
    const test = mount('sourceControl', (_, scm) => {
      const publish = createPublish(git, () => true, close)
      scm.publishing = source(publish)
    })
    return { ...test, git, close }
  }
  it('shows the remote, push URL, branch and commit before publishing', async () => {
    const pushUrls = ['ssh://git@example.com/team/pack.git', '/srv/mirror/pack.git']
    const test = mountPublish({
      remotes: [
        { name: 'fork', pushUrls: ['git@example.com:me/pack.git'] },
        { name: 'origin', pushUrls }
      ],
      newRemote: null
    })
    const dialog = await screen.findByRole('dialog', { name: 'Publish branch' })
    const details = (await within(dialog).findByLabelText('Publish details')).textContent
    expect(details).toContain('Remoteorigin')
    expect(details).toContain('Push URLsssh://git@example.com/team/pack.git/srv/mirror/pack.git')
    expect(details).toContain('Branchmain')
    expect(details).toContain('0123456789ab Add the pack')
    expect(within(dialog).getByRole('combobox', { name: 'Remote' })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Publish' }))
    expect(test.git.publish).toHaveBeenCalledWith(
      expect.objectContaining({ remote: 'origin', newRemoteUrl: null, pushUrls })
    )
    await waitFor(() => expect(test.close).toHaveBeenCalledOnce())
    finish(test)
  })
  it('asks for a new remote and reviews it before offering Publish', async () => {
    const test = mountPublish({ remotes: [], newRemote: null })
    const dialog = await screen.findByRole('dialog', { name: 'Publish branch' })
    const url = await within(dialog).findByRole('textbox', { name: 'Remote URL' })
    expect(within(dialog).queryByRole('combobox', { name: 'Remote' })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Publish' })).toBeNull()
    fireEvent.input(url, { target: { value: '/srv/pack.git' } })
    flush()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review' }))
    expect(test.git.publishPlan).toHaveBeenLastCalledWith({ name: 'origin', url: '/srv/pack.git' })
    expect(test.git.publish).not.toHaveBeenCalled()
    finish(test)
  })
  it('connects commit-history context menus to the guarded Source Control owner', () => {
    const test = mount('sourceControl', (_, scm) => {
      scm.history = () => [
        {
          hash: 'abcdef',
          shortHash: 'abc',
          author: 'Dev',
          authorEmail: '',
          date: '2026-10-25T00:00:00Z',
          subject: 'Restore history actions',
          body: ''
        }
      ]
    })
    fireEvent.contextMenu(test.view.getByRole('treeitem', { name: /Restore history actions/ }))
    expect(test.sourceControl.historyMenu).toHaveBeenCalledWith('abcdef')
    finish(test)
  })
  it('loads another commit-history page through the canonical Source Control owner', () => {
    const test = mount('sourceControl', (_, scm) => {
      scm.history = () => [
        {
          hash: 'abcdef',
          shortHash: 'abc',
          author: 'Dev',
          authorEmail: '',
          date: '2026-10-25T00:00:00Z',
          subject: 'First commit',
          body: ''
        }
      ]
      scm.historyHasMore = () => true
    })
    fireEvent.click(test.view.getByRole('button', { name: 'Load more commits' }))
    expect(test.sourceControl.loadMoreHistory).toHaveBeenCalledOnce()
    finish(test)
  })
  it.each([false, true])(
    'shows a history failure with retry without claiming there are no commits (retained rows: %s)',
    retained => {
      const test = mount('sourceControl', (_, scm) => {
        scm.historyError = () => 'Git is temporarily unavailable'
        if (retained) {
          scm.history = () => [
            {
              hash: 'abcdef',
              shortHash: 'abc',
              author: 'Dev',
              authorEmail: '',
              date: '2026-10-25T00:00:00Z',
              subject: 'Retained commit',
              body: ''
            }
          ]
          scm.historyHasMore = () => true
        }
      })
      expect(
        test.view.getByText('Could not load commit history: Git is temporarily unavailable')
      ).toBeTruthy()
      expect(test.view.queryByText('No commits yet')).toBeNull()
      expect(test.view.queryByRole('button', { name: 'Load more commits' })).toBeNull()
      if (retained)
        expect(test.view.getByRole('treeitem', { name: /Retained commit/ })).toBeTruthy()
      fireEvent.click(test.view.getByRole('button', { name: 'Retry history' }))
      expect(test.sourceControl.retryHistory).toHaveBeenCalledOnce()
      finish(test)
    }
  )
  it('opens commit details with the complete author, body and hash', async () => {
    const test = mount('sourceControl', (_, scm) => {
      scm.history = () => [
        {
          hash: 'abcdef1234567890',
          shortHash: 'abc',
          author: 'Example Developer',
          authorEmail: 'dev@example.com',
          date: '2026-10-25T00:00:00Z',
          subject: 'Detailed commit',
          body: 'A full explanation.\n\nSecond paragraph.'
        }
      ]
    })
    fireEvent.click(test.view.getByRole('button', { name: 'Details for abc' }))
    flush()
    await vi.waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Details for abc' }).getAttribute('aria-expanded')
      ).toBe('true')
    )
    const details = await screen.findByRole('dialog', { name: 'Detailed commit' })
    expect(details.textContent).toContain('Detailed commit')
    expect(details.textContent).toContain('Example Developer')
    expect(details.textContent).toContain('<dev@example.com>')
    expect(details.textContent).toContain('A full explanation.\n\nSecond paragraph.')
    expect(details.textContent).toContain('abcdef1234567890')
    expect(screen.getByRole('button', { name: 'Copy Commit ID' })).toBeDefined()
    finish(test)
  })
  it('opens and renames existing Agent threads and uses the single summon entry point', () => {
    const test = mount('agent')
    fireEvent.click(test.view.getByRole('button', { name: /Ask the agent/ }))
    fireEvent.click(test.view.getByRole('treeitem', { name: /^My thread/ }))
    fireEvent.click(test.view.getByRole('button', { name: 'Archive My thread' }))
    expect(test.agent.desk.summon).toHaveBeenCalledOnce()
    expect(test.agent.actions.open).toHaveBeenCalledWith('one')
    expect(test.agent.removal.archive).toHaveBeenCalledWith('one')
    finish(test)
  })
  it('lists the threads an agent started below their parent and folds them', () => {
    const test = mount('agent', state => {
      state.agent.sections.done = [node({}, 0, 1), node({ id: 'two', title: 'Started thread' }, 1)]
    })
    const child = test.view.getByRole('treeitem', { name: /^Started thread/ })
    expect(child.getAttribute('aria-level')).toBe('2')
    fireEvent.click(test.view.getByRole('button', { name: 'Hide threads of My thread' }))
    expect(test.panels.agent()!.expand).toHaveBeenCalledExactlyOnceWith('one', false)
    expect(test.agent.actions.open).not.toHaveBeenCalled()
    finish(test)
  })
  it('keeps Agent row focus and inline rename stable across live thread updates', () => {
    const test = mount('agent')
    const { view } = test
    const tree = view.getByRole('tree', { name: 'Done' })
    const row = view.getByRole('treeitem', { name: /^My thread/ })
    fireEvent.mouseDown(row)
    flush()
    fireEvent.keyDown(tree, { key: 'F2' })
    expect(test.agent.actions.beginRename).toHaveBeenCalledWith('one')
    const { sections } = initial().agent
    test.update('agent', { renaming: { id: 'one', title: 'A new title' } })
    const input = view.getByRole('textbox', { name: 'Thread title' })
    expect(document.activeElement).toBe(input)
    const streamed = [{ role: 'assistant', text: 'A streamed update' }] as AgentThread['messages']
    test.update('agent', { sections: { ...sections, done: [node({ messages: streamed })] } })
    expect(view.getByRole('textbox', { name: 'Thread title' })).toBe(input)
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(test.agent.actions.cancelRename).toHaveBeenCalledOnce()
    finish(test)
  })
  it('disables empty Source Control actions while permitting a file with staged and unstaged changes', async () => {
    const test = mount('sourceControl')
    expect(
      test.view.getByRole('button', { name: 'Commit actions' }).getAttribute('aria-disabled')
    ).toBe('true')
    fireEvent.keyDown(test.view.getByRole('button', { name: 'More Actions' }), { key: 'ArrowDown' })
    flush()
    for (const name of [
      'Stage All Changes',
      'Unstage All Changes',
      'Discard All Changes',
      'Delete Branch…'
    ]) {
      expect((await screen.findByRole('menuitem', { name })).getAttribute('aria-disabled')).toBe(
        'true'
      )
    }
    finish(test)
    const changed = mount('sourceControl', (_, scm) => {
      const entries = [
        {
          path: 'a.json',
          directory: false,
          originalPath: null,
          indexStatus: 'M',
          worktreeStatus: 'M',
          staged: true,
          unstaged: true,
          conflict: false,
          untracked: false
        }
      ]
      scm.status = source({ ...status, entries })
      scm.groups = source({
        merge: [],
        staged: entries,
        changes: entries
      })
    })
    fireEvent.keyDown(changed.view.getByRole('button', { name: 'More Actions' }), {
      key: 'ArrowDown'
    })
    flush()
    for (const name of ['Stage All Changes', 'Unstage All Changes', 'Discard All Changes']) {
      expect(
        (await screen.findByRole('menuitem', { name })).getAttribute('aria-disabled')
      ).not.toBe('true')
    }
    finish(changed)
  })
  it('distinguishes desktop world-root absence from browser-only syncing and filtered emptiness', () => {
    const desktop = mount('worlds', state => {
      state.worlds.desktop = true
      state.worlds.rows.project = []
      state.worlds.total = 0
    })
    expect(desktop.view.getByText('Minecraft worlds folder not found')).toBeDefined()
    expect(desktop.view.getByText(/SALP_COM_MOJANG_PATH/)).toBeDefined()
    fireEvent.click(desktop.view.getByRole('button', { name: 'New World' }))
    expect(desktop.panels.worlds()!.create).toHaveBeenCalledOnce()
    expect(
      desktop.view.queryByText('Syncing with Minecraft is available in Salp Desktop.')
    ).toBeNull()
    finish(desktop)
    const browser = mount('worlds', state => {
      state.worlds.rows.project = []
      state.worlds.filter = 'unmatched'
    })
    expect(browser.view.getByText('No matching worlds')).toBeDefined()
    expect(
      browser.view.getByText('Syncing with Minecraft is available in Salp Desktop.')
    ).toBeDefined()
    expect(browser.view.queryByRole('button', { name: 'New World' })).toBeNull()
    expect(browser.view.queryByText('Minecraft worlds folder not found')).toBeNull()
    finish(browser)
  })
  it('keeps the sections of extensions when nothing matches the search', () => {
    const test = mount('extensions', state => {
      state.extensions.rows.available = []
      state.extensions.filter = 'unmatched'
    })
    for (const name of [/This project/, /All projects/, /Available/])
      expect(test.view.getByRole('button', { name })).toBeDefined()
    expect(test.view.getAllByText('No matching extensions')).toHaveLength(3)
    finish(test)
  })
  it('offers the canonical summon action for empty Agent threads without showing a redundant search field', () => {
    const test = mount('agent', state => {
      state.agent.count = 0
      state.agent.sections.done = []
      state.agent.hostError = 'Desktop host disconnected'
    })
    expect(test.view.getByText('Agent host unavailable')).toBeDefined()
    expect(test.view.queryByRole('textbox', { name: 'Search threads' })).toBeNull()
    // The toolbar owns summoning; the empty state does not repeat it.
    const summon = test.view.getAllByRole('button', { name: /Ask the agent/ })
    expect(summon).toHaveLength(1)
    fireEvent.click(summon[0]!)
    expect(test.agent.desk.summon).toHaveBeenCalledOnce()
    finish(test)
  })
  it('marks Agent threads that still hold changes to review', () => {
    const test = mount('agent', state => {
      state.agent.changes.one = {
        id: 'c',
        threadId: 'one',
        entries: [{ added: 12, removed: 4 }]
      } as unknown as TurnChangeset
    })
    expect(test.view.getByRole('img', { name: '12 additions, 4 deletions' })).toBeDefined()
    expect(test.view.getByText('Cow · No new problems')).toBeDefined()
    fireEvent.click(test.view.getByRole('button', { name: 'Keep changes' }))
    expect(test.agent.review.accept).toHaveBeenCalledExactlyOnceWith('one')
    finish(test)
  })
  it('lists every running thread with what it does and stops one', () => {
    const test = mount('agent', state => {
      const { agent } = state
      agent.sections.working = [node({ id: 'asks' }), node({ id: 'two', title: 'Other thread' })]
      agent.statuses = {
        asks: { kind: 'approval', label: 'Needs approval' },
        two: { kind: 'working', label: 'Working' }
      }
      agent.runs = {
        asks: { startedAt: Date.now(), approval: {} as AgentRunView['approval'] },
        two: { startedAt: Date.now() }
      }
      agent.running = 2
    })
    const tree = test.view.getByRole('tree', { name: 'Working' })
    expect(within(tree).getAllByRole('treeitem')).toHaveLength(2)
    expect(within(tree).getByText('Waiting for your approval')).toBeDefined()
    fireEvent.click(within(tree).getAllByRole('button', { name: /Stop/ })[1]!)
    expect(test.agent.runs.stop).toHaveBeenCalledExactlyOnceWith('two')
    expect(test.agent.actions.open).not.toHaveBeenCalled()
    finish(test)
  })
  it('opens World previews and exports through the existing world session services', () => {
    const test = mount('worlds')
    fireEvent.click(test.view.getByRole('button', { name: 'Open' }))
    fireEvent.click(test.view.getByRole('button', { name: 'Export .mcworld' }))
    expect(test.panels.worlds()!.act).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'project:World' }),
      'open'
    )
    expect(test.panels.worlds()!.act).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'project:World' }),
      'export'
    )
    finish(test)
  })
  it('adds an extension with its button and opens its details with its row', () => {
    const test = mount('extensions')
    fireEvent.click(test.view.getByRole('button', { name: 'Add Example extension' }))
    expect(test.panels.extensions.act).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'example' })
    )
    expect(test.panels.extensions.open).not.toHaveBeenCalled()
    fireEvent.click(test.view.getByText('Example extension'))
    expect(test.panels.extensions.open).toHaveBeenCalledWith('available:example')
    finish(test)
  })
  function branchPicker() {
    const test = fixture()
    test.sourceControl.branches = source([
      { name: '__create__', current: false, commit: 'abc', subject: 'Initial commit' }
    ])
    let setMode!: (mode: 'checkout' | 'delete' | null) => unknown
    const view = render(() => {
      const [mode, changeMode] = createSignal<'checkout' | 'delete' | null>(null)
      setMode = changeMode
      return (
        <ScmBranchPicker scm={test.sourceControl} mode={mode()} onClose={() => changeMode(null)} />
      )
    })
    flush()
    return { test, setMode, view }
  }

  it.each(['delete', 'checkout'] as const)(
    'uses %s for a real branch named __create__',
    async mode => {
      const { test, setMode, view } = branchPicker()
      setMode(mode)
      flush()
      const input = await screen.findByRole('combobox')
      if (mode === 'delete') {
        fireEvent.input(input, { target: { value: 'cre' } })
        flush()
        fireEvent.keyDown(input, { key: 'Enter' })
      } else {
        fireEvent.click(await screen.findByText('__create__'))
      }
      flush()
      await waitFor(() =>
        expect(
          test.sourceControl[mode === 'delete' ? 'deleteBranch' : 'checkout']
        ).toHaveBeenCalledExactlyOnceWith('__create__')
      )
      view.unmount()
    }
  )

  it('opens a branch picker after mount, resets its query, and invokes creation after focus release', async () => {
    const { test, setMode, view } = branchPicker()
    setMode('checkout')
    flush()
    const input = await screen.findByRole('combobox')
    fireEvent.input(input, { target: { value: 'new branch' } })
    flush()
    fireEvent.keyDown(input, { key: 'Enter' })
    flush()
    await waitFor(() =>
      expect(test.sourceControl.createBranch).toHaveBeenCalledExactlyOnceWith('new-branch')
    )
    setMode('checkout')
    flush()
    expect(((await screen.findByRole('combobox')) as HTMLInputElement).value).toBe('')
    view.unmount()
  })
})

it('keeps restored filters editable on small or read-only Agent and World lists', () => {
  const agent = mount('agent', state => {
    state.agent.canEdit = false
    state.agent.filter = 'remembered filter'
    state.agent.sections.done = []
  })
  expect(
    (agent.view.getByRole('textbox', { name: 'Search threads' }) as HTMLInputElement).value
  ).toBe('remembered filter')
  expect(agent.agent.desk.summon).not.toHaveBeenCalled()
  expect(agent.agent.actions.create).not.toHaveBeenCalled()
  finish(agent)
  const worlds = mount('worlds', state => {
    state.worlds.filter = 'remembered world'
    state.worlds.canCreate = false
    state.worlds.canSync = false
    state.worlds.rows.project = []
  })
  expect(
    (worlds.view.getByRole('textbox', { name: 'Filter worlds' }) as HTMLInputElement).value
  ).toBe('remembered world')
  expect(worlds.panels.worlds()!.act).not.toHaveBeenCalled()
  expect(worlds.panels.worlds()!.create).not.toHaveBeenCalled()
  finish(worlds)
})
