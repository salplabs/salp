import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { GitPublishPlan, GitStatus } from '@salpland/ide-runtime/protocol'
import { createPublish } from '../runtime/panels/publish'
import type { SourceControl } from '../runtime/panels/sourceControl'
import type { SidebarHostSnapshot } from '../sidebar/contracts'
import { SolidSidebarProvider } from '../sidebar/SidebarContext'
import { createPanelDraftCache } from '../sidebar/useLocalPanelDraft'
import { lazyPanel, NativePanels, preloadNativePanels } from './NativePanels'
import { ScmBranchPicker } from './ScmBranchPicker'
import type { NativePanelsCommands, NativePanelsSnapshot, NativePanelId } from './contracts'

beforeAll(preloadNativePanels)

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
function fixture() {
  const state: NativePanelsSnapshot = {
    search: {
      ...base,
      query: '',
      replacement: '',
      include: '',
      exclude: '',
      caseSensitive: false,
      wholeWord: false,
      regex: false,
      showReplace: false,
      showDetails: false,
      searched: true,
      rows: [
        { type: 'file', key: 'f:a.json', path: 'a.json', expanded: true, count: 1 },
        {
          type: 'match',
          key: 'm:a',
          match: { path: 'a.json', line: 1, column: 1, endColumn: 4, preview: 'old value' }
        }
      ],
      fileCount: 1,
      resultCount: 1,
      confirmReplace: null
    },
    sourceControl: {
      revision: () => 1,
      refreshing: () => false,
      error: () => null,
      hasGit: () => true,
      supported: () => true,
      busy: () => false,
      status: () => status,
      groups: () => ({ merge: [], staged: [], changes: [] }),
      rows: () => [],
      history: () => [],
      branches: () => [],
      message: () => '',
      canCommit: () => false,
      historyLoading: () => false,
      historyError: () => null,
      historyHasMore: () => false,
      viewMode: () => 'list',
      confirmation: () => null,
      publishing: () => null,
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
    } satisfies Partial<SourceControl> as unknown as SourceControl,
    agent: {
      ...base,
      threadCount: 1,
      description: 'Codex',
      canEdit: true,
      running: 0,
      storageError: null,
      undo: null,
      filter: '',
      pinned: [],
      needsYou: [],
      working: [],
      snoozed: [],
      archived: [],
      done: [
        {
          id: 'one',
          title: 'My thread',
          status: null,
          run: null,
          outcome: 'Finished.',
          updatedAt: 0,
          active: true,
          level: 0,
          expanded: null,
          side: false,
          job: false,
          aside: null,
          review: null
        }
      ],
      rename: null
    },
    worlds: {
      ...base,
      listed: true,
      total: 1,
      projectRoot: 'worlds',
      minecraftRoots: [],
      available: true,
      desktop: false,
      canCreate: true,
      canSync: false,
      busy: false,
      serverAvailable: false,
      filter: '',
      rows: [
        {
          key: 'project:World',
          name: 'World',
          path: 'worlds/World',
          subtitle: 'worlds/World',
          location: 'project',
          busy: false
        }
      ],
      confirmation: null
    },
    extensions: {
      ...base,
      available: true,
      installedCount: 1,
      busy: false,
      filter: '',
      rows: [
        {
          key: 'workspace:ext',
          scope: 'workspace',
          name: 'Example extension',
          description: 'A theme',
          icon: 'puzzle',
          enabled: true,
          valid: true,
          errors: []
        }
      ],
      confirmation: null
    }
  }
  const commands = {
    search: {
      restore: vi.fn(),
      update: vi.fn(),
      search: vi.fn(),
      clear: vi.fn(),
      collapseAll: vi.fn(),
      toggle: vi.fn(),
      dismiss: vi.fn(),
      open: vi.fn(),
      replaceFile: vi.fn(),
      requestReplaceAll: vi.fn(),
      settleReplace: vi.fn(async () => {}),
      prepareMenu: vi.fn(() => []),
      runMenu: vi.fn()
    },
    agent: {
      filter: vi.fn(),
      summon: vi.fn(),
      newThread: vi.fn(),
      stop: vi.fn(),
      settle: vi.fn(),
      refresh: vi.fn(),
      retryStorage: vi.fn(),
      open: vi.fn(),
      beginRename: vi.fn(),
      rename: vi.fn(),
      settleRename: vi.fn(),
      archive: vi.fn(),
      undo: vi.fn(),
      expand: vi.fn(),
      review: vi.fn(),
      prepareMenu: vi.fn(() => []),
      runMenu: vi.fn()
    },
    worlds: {
      refresh: vi.fn(),
      filter: vi.fn(),
      create: vi.fn(),
      createServer: vi.fn(),
      openServer: vi.fn(),
      act: vi.fn(),
      settle: vi.fn(async () => {}),
      prepareMenu: vi.fn(() => []),
      runMenu: vi.fn()
    },
    extensions: {
      refresh: vi.fn(),
      filter: vi.fn(),
      enable: vi.fn(),
      requestDelete: vi.fn(),
      settleDelete: vi.fn(async () => {}),
      prepareMenu: vi.fn(() => []),
      runMenu: vi.fn()
    }
  } satisfies NativePanelsCommands
  return { state, commands }
}
function mount(pane: NativePanelId, configure?: (state: NativePanelsSnapshot) => void) {
  const test = fixture()
  configure?.(test.state)
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => (
    <SolidSidebarProvider state={null}>
      <NativePanels pane={pane} state={test.state} commands={test.commands} />
    </SolidSidebarProvider>
  ))
  flush()
  return { ...test, view, capture }
}
function finish(test: ReturnType<typeof mount>) {
  test.view.unmount()
  expect(
    test.capture.events.filter(event =>
      ['STRICT_READ_UNTRACKED', 'NO_OWNER_EFFECT', 'REACTIVE_WRITE_IN_OWNED_SCOPE'].includes(
        event.code
      )
    )
  ).toEqual([])
  test.capture.stop()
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
})

describe('native activity panels', () => {
  it('shows the current branch and sync distance in the source control header', () => {
    const test = mount('sourceControl', state => {
      state.sourceControl.status = () => ({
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
    const test = fixture()
    test.state.worlds.desktop = true
    test.state.worlds.serverAvailable = true
    const initial: SidebarHostSnapshot = {
      projectName: 'Project',
      projectKey: 'project',
      focusRequest: null,
      hasProject: true
    }
    let navigate!: (value: SidebarHostSnapshot) => void
    const capture = OBSERVE!.diagnostics.capture()
    const view = render(() => {
      const [sidebar, setSidebar] = createSignal(initial)
      navigate = setSidebar
      return (
        <SolidSidebarProvider state={sidebar()}>
          <NativePanels pane="worlds" state={test.state} commands={test.commands} />
        </SolidSidebarProvider>
      )
    })
    flush()
    const section = view.getByRole('button', { name: /^Server Worlds/ })
    expect(section.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(section)
    flush()
    fireEvent.click(view.getByRole('button', { name: 'Open Server Panel' }))
    expect(test.commands.worlds.openServer).toHaveBeenCalledOnce()
    fireEvent.click(section)
    flush()
    expect(section.getAttribute('aria-expanded')).toBe('false')
    navigate({ ...initial, focusRequest: { pane: 'worlds', section: 'server', serial: 1 } })
    flush()
    expect(section.getAttribute('aria-expanded')).toBe('true')
    expect(test.commands.worlds.filter).toHaveBeenCalledWith('')
    finish({ ...test, view, capture })
    localStorage.removeItem('salp.sidebar.worlds.open')
  })

  it('shows the actual desktop capability boundary without exposing unavailable Git controls', () => {
    const test = mount('sourceControl', state => {
      state.sourceControl.hasGit = () => false
    })
    expect(test.view.getByText('Source control lives in the desktop app')).toBeDefined()
    expect(test.view.queryByRole('textbox', { name: 'Commit message' })).toBeNull()
    expect(test.view.queryByRole('button', { name: 'Stage All Changes' })).toBeNull()
    fireEvent.click(test.view.getByRole('button', { name: 'Refresh Source Control' }))
    expect(test.state.sourceControl.refresh).toHaveBeenCalledOnce()
    finish(test)
  })
  it('shows a failed initial Git status and lets the user retry', () => {
    const test = mount('sourceControl', state => {
      state.sourceControl.status = () => null
      state.sourceControl.supported = () => false
      state.sourceControl.refreshing = () => false
      state.sourceControl.error = () => 'Git index unreadable'
    })
    expect(test.view.getByText('Git index unreadable')).toBeDefined()
    expect(test.view.queryByLabelText('Loading source control')).toBeNull()
    fireEvent.click(test.view.getByRole('button', { name: 'Refresh Source Control' }))
    expect(test.state.sourceControl.refresh).toHaveBeenCalledOnce()
    finish(test)
  })
  it('renders Search results and routes search edits, submit, and preview opens to the shared owner', () => {
    const test = mount('search')
    fireEvent.input(test.view.getByRole('textbox', { name: 'Search project' }), {
      target: { value: 'needle' }
    })
    fireEvent.keyDown(test.view.getByRole('textbox', { name: 'Search project' }), { key: 'Enter' })
    expect(test.commands.search.update).toHaveBeenCalledWith({ query: 'needle' })
    expect(test.commands.search.search).toHaveBeenCalledOnce()
    fireEvent.keyDown(test.view.getByRole('textbox', { name: 'Search project' }), {
      key: 'c',
      code: 'KeyC',
      altKey: true
    })
    expect(test.commands.search.update).toHaveBeenCalledWith({ caseSensitive: true })
    expect(screen.getByText('a.json')).toBeDefined()
    fireEvent.click(test.view.getAllByRole('treeitem')[1]!)
    expect(test.commands.search.open).toHaveBeenCalledWith('m:a', { preview: true, side: false })
    finish(test)
  })
  it('submits replacement with Enter and blocks Replace All while results are loading', () => {
    const test = mount('search', state => {
      state.search.showReplace = true
    })
    const replacement = test.view.getByRole('textbox', { name: 'Replacement' })
    fireEvent.input(replacement, { target: { value: 'new value' } })
    fireEvent.keyDown(replacement, { key: 'Enter' })
    expect(test.commands.search.update).toHaveBeenCalledWith({ replacement: 'new value' })
    expect(test.commands.search.requestReplaceAll).toHaveBeenCalledOnce()
    finish(test)

    const loading = mount('search', state => {
      state.search.showReplace = true
      state.search.loading = true
    })
    expect(
      loading.view
        .getByRole('button', { name: 'Replace All', exact: true })
        .getAttribute('aria-disabled')
    ).toBe('true')
    fireEvent.keyDown(loading.view.getByRole('textbox', { name: 'Replacement' }), { key: 'Enter' })
    expect(loading.commands.search.requestReplaceAll).not.toHaveBeenCalled()
    finish(loading)

    const empty = mount('search', state => {
      state.search.showReplace = true
      state.search.resultCount = 0
      state.search.rows = []
    })
    fireEvent.keyDown(empty.view.getByRole('textbox', { name: 'Replacement' }), { key: 'Enter' })
    expect(empty.commands.search.requestReplaceAll).not.toHaveBeenCalled()
    finish(empty)
  })
  it('keeps Search toggle state owned by its bridge and reuses controls when its settings update', () => {
    const test = fixture()
    let publish!: (state: NativePanelsSnapshot) => unknown
    const capture = OBSERVE!.diagnostics.capture()
    const view = render(() => {
      const [state, setState] = createSignal(test.state)
      publish = setState
      return (
        <SolidSidebarProvider state={null}>
          <NativePanels pane="search" state={state()} commands={test.commands} />
        </SolidSidebarProvider>
      )
    })
    flush()
    const replace = view.getByRole('button', { name: 'Toggle Replace' })
    const details = view.getByRole('button', { name: 'Toggle Search Details' })
    const matchCase = view.getByRole('button', { name: 'Match Case' })
    const query = view.getByRole('textbox', { name: 'Search project' })
    for (const button of [replace, details, matchCase]) {
      expect(button.getAttribute('aria-pressed')).toBe('false')
      fireEvent.click(button)
      expect(button.getAttribute('aria-pressed')).toBe('false')
    }
    expect(test.commands.search.update.mock.calls).toEqual([
      [{ showReplace: true }],
      [{ showDetails: true }],
      [{ caseSensitive: true }]
    ])
    publish({
      ...test.state,
      search: { ...test.state.search, showReplace: true, showDetails: true, caseSensitive: true }
    })
    flush()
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
    finish({ ...test, view, capture })
  })
  it('edits labeled Search pattern tags without sending drafts or normalizing their displayed text', () => {
    const test = fixture()
    let current = {
      ...test.state,
      search: { ...test.state.search, showDetails: true, include: ' BP , *.json ' }
    }
    let publish!: (state: NativePanelsSnapshot) => unknown
    test.commands.search.update.mockImplementation(patch => {
      current = { ...current, search: { ...current.search, ...patch } }
      publish(current)
    })
    const capture = OBSERVE!.diagnostics.capture()
    const view = render(() => {
      const [state, setState] = createSignal<NativePanelsSnapshot>(current)
      publish = setState
      return (
        <SolidSidebarProvider state={null}>
          <NativePanels pane="search" state={state()} commands={test.commands} />
        </SolidSidebarProvider>
      )
    })
    flush()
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
    expect(test.commands.search.update).not.toHaveBeenCalled()
    fireEvent.keyDown(include, { key: ',' })
    flush()
    expect(test.commands.search.update).toHaveBeenLastCalledWith({ include: 'BP, *.json, RP/**' })
    expect(view.getByRole('button', { name: 'Remove RP/**' })).toBeDefined()
    expect((include as HTMLInputElement).value).toBe('')
    fireEvent.keyDown(include, { key: 'Backspace' })
    flush()
    expect(test.commands.search.update).toHaveBeenLastCalledWith({ include: 'BP, *.json' })
    fireEvent.paste(exclude, { clipboardData: { getData: () => '**/generated/**, *.lang' } })
    flush()
    expect(test.commands.search.update).toHaveBeenLastCalledWith({
      exclude: '**/generated/**, *.lang'
    })
    expect(view.getByRole('button', { name: 'Remove **/generated/**' })).toBeDefined()
    expect(view.getByRole('button', { name: 'Remove *.lang' })).toBeDefined()
    fireEvent.click(view.getByRole('button', { name: 'Remove BP' }))
    flush()
    expect(test.commands.search.update).toHaveBeenLastCalledWith({ include: '*.json' })
    fireEvent.input(include, { target: { value: '*.png' } })
    flush()
    fireEvent.keyDown(include, { key: 'Enter' })
    flush()
    expect(test.commands.search.update).toHaveBeenLastCalledWith({ include: '*.json, *.png' })
    expect(test.commands.search.search).not.toHaveBeenCalled()
    fireEvent.input(exclude, { target: { value: 'unfinished pattern' } })
    flush()
    const changes = test.commands.search.update.mock.calls.length
    current = { ...current, search: { ...current.search, revision: current.search.revision + 1 } }
    publish(current)
    flush()
    expect((exclude as HTMLInputElement).value).toBe('')
    expect(test.commands.search.update).toHaveBeenCalledTimes(changes)
    finish({ ...test, view, capture })
  })
  it('routes Source Control commit shortcuts without creating another Git manager', () => {
    const test = mount('sourceControl', state => {
      state.sourceControl.canCommit = () => true
    })
    const input = test.view.getByRole('textbox', { name: 'Commit message' })
    fireEvent.input(input, { target: { value: 'Commit title' } })
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(test.state.sourceControl.setMessage).toHaveBeenCalledWith('Commit title')
    expect(test.state.sourceControl.commit).toHaveBeenCalledOnce()
    finish(test)
  })
  it('opens the publish review from Publish Branch', () => {
    const test = mount('sourceControl')
    fireEvent.click(test.view.getByRole('button', { name: 'Publish Branch…' }))
    expect(test.state.sourceControl.publishBranch).toHaveBeenCalledOnce()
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
    const test = mount('sourceControl', state => {
      const publish = createPublish(git, () => true, close)
      state.sourceControl.publishing = () => publish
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
    const test = mount('sourceControl', state => {
      state.sourceControl.history = () => [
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
    expect(test.state.sourceControl.historyMenu).toHaveBeenCalledWith('abcdef')
    finish(test)
  })
  it('loads another commit-history page through the canonical Source Control owner', () => {
    const test = mount('sourceControl', state => {
      state.sourceControl.history = () => [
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
      state.sourceControl.historyHasMore = () => true
    })
    fireEvent.click(test.view.getByRole('button', { name: 'Load more commits' }))
    expect(test.state.sourceControl.loadMoreHistory).toHaveBeenCalledOnce()
    finish(test)
  })
  it.each([false, true])(
    'shows a history failure with retry without claiming there are no commits (retained rows: %s)',
    retained => {
      const test = mount('sourceControl', state => {
        state.sourceControl.historyError = () => 'Git is temporarily unavailable'
        if (retained) {
          state.sourceControl.history = () => [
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
          state.sourceControl.historyHasMore = () => true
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
      expect(test.state.sourceControl.retryHistory).toHaveBeenCalledOnce()
      finish(test)
    }
  )
  it('opens commit details with the complete author, body and hash', async () => {
    const test = mount('sourceControl', state => {
      state.sourceControl.history = () => [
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
    expect(test.commands.agent.summon).toHaveBeenCalledOnce()
    expect(test.commands.agent.open).toHaveBeenCalledWith('one')
    expect(test.commands.agent.archive).toHaveBeenCalledWith('one')
    finish(test)
  })
  it('lists the threads an agent started below their parent and folds them', () => {
    const test = mount('agent', state => {
      const thread = state.agent.done[0]!
      state.agent.done = [
        { ...thread, expanded: true },
        { ...thread, id: 'two', title: 'Started thread', level: 1 }
      ]
    })
    const child = test.view.getByRole('treeitem', { name: /^Started thread/ })
    expect(child.getAttribute('aria-level')).toBe('2')
    fireEvent.click(test.view.getByRole('button', { name: 'Hide threads of My thread' }))
    expect(test.commands.agent.expand).toHaveBeenCalledExactlyOnceWith('one', false)
    expect(test.commands.agent.open).not.toHaveBeenCalled()
    finish(test)
  })
  it('keeps Agent row focus and inline rename stable across live thread updates', () => {
    const test = fixture()
    let publish!: (state: NativePanelsSnapshot) => unknown
    const capture = OBSERVE!.diagnostics.capture()
    const view = render(() => {
      const [state, setState] = createSignal(test.state)
      publish = setState
      return (
        <SolidSidebarProvider state={null}>
          <NativePanels pane="agent" state={state()} commands={test.commands} />
        </SolidSidebarProvider>
      )
    })
    flush()
    const tree = view.getByRole('tree', { name: 'Done' })
    const row = view.getByRole('treeitem', { name: /^My thread/ })
    fireEvent.mouseDown(row)
    flush()
    fireEvent.keyDown(tree, { key: 'F2' })
    expect(test.commands.agent.beginRename).toHaveBeenCalledWith('one')
    publish({
      ...test.state,
      agent: { ...test.state.agent, rename: { id: 'one', value: 'A new title' } }
    })
    flush()
    const input = view.getByRole('textbox', { name: 'Thread title' })
    expect(document.activeElement).toBe(input)
    publish({
      ...test.state,
      agent: {
        ...test.state.agent,
        done: test.state.agent.done.map(thread => ({
          ...thread,
          outcome: 'A streamed update'
        })),
        rename: { id: 'one', value: 'A new title' }
      }
    })
    flush()
    expect(view.getByRole('textbox', { name: 'Thread title' })).toBe(input)
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(test.commands.agent.settleRename).toHaveBeenCalledExactlyOnceWith(false)
    finish({ ...test, view, capture })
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
    const changed = mount('sourceControl', state => {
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
      state.sourceControl.status = () => ({ ...status, entries })
      state.sourceControl.groups = () => ({ merge: [], staged: entries, changes: entries })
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
      state.worlds.rows = []
      state.worlds.total = 0
    })
    expect(desktop.view.getByText('Minecraft worlds folder not found')).toBeDefined()
    expect(desktop.view.getByText(/SALP_COM_MOJANG_PATH/)).toBeDefined()
    fireEvent.click(desktop.view.getByRole('button', { name: 'New World' }))
    expect(desktop.commands.worlds.create).toHaveBeenCalledOnce()
    expect(
      desktop.view.queryByText('Syncing with Minecraft is available in Salp Desktop.')
    ).toBeNull()
    finish(desktop)
    const browser = mount('worlds', state => {
      state.worlds.rows = []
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
  it('keeps extension scope headers and filtered emptiness when installed records are not visible', () => {
    const test = mount('extensions', state => {
      state.extensions.rows = []
      state.extensions.filter = 'unmatched'
    })
    expect(test.view.getByRole('button', { name: /This Project/ })).toBeDefined()
    expect(test.view.getByRole('button', { name: /Global/ })).toBeDefined()
    expect(test.view.getAllByText('No matching extensions')).toHaveLength(2)
    expect(test.view.queryByText('No extensions installed')).toBeNull()
    finish(test)
  })
  it('offers the canonical summon action for empty Agent threads without showing a redundant search field', () => {
    const test = mount('agent', state => {
      state.agent.threadCount = 0
      state.agent.done = []
      state.agent.error = 'Desktop host disconnected'
    })
    expect(test.view.getByText('Agent host unavailable')).toBeDefined()
    expect(test.view.queryByRole('textbox', { name: 'Search threads' })).toBeNull()
    // The toolbar owns summoning; the empty state does not repeat it.
    const summon = test.view.getAllByRole('button', { name: /Ask the agent/ })
    expect(summon).toHaveLength(1)
    fireEvent.click(summon[0]!)
    expect(test.commands.agent.summon).toHaveBeenCalledOnce()
    finish(test)
  })
  it('marks Agent threads that still hold changes to review', () => {
    const test = mount('agent', state => {
      state.agent.done = [
        {
          ...state.agent.done[0]!,
          review: {
            id: 'c',
            label: 'Cow · No new problems',
            added: 12,
            removed: 4,
            busy: false
          }
        }
      ]
    })
    expect(test.view.getByRole('img', { name: '12 additions, 4 deletions' })).toBeDefined()
    fireEvent.click(test.view.getByRole('button', { name: 'Keep changes' }))
    expect(test.commands.agent.review).toHaveBeenCalledExactlyOnceWith('c', true)
    finish(test)
  })
  it('lists every running thread with what it does and stops one', () => {
    const test = mount('agent', state => {
      const thread = state.agent.done[0]!
      state.agent.working = [
        {
          ...thread,
          status: { kind: 'approval', label: 'Needs approval' },
          run: { activity: 'Waiting for your approval', startedAt: Date.now() }
        },
        {
          ...thread,
          id: 'two',
          title: 'Other thread',
          status: { kind: 'working', label: 'Working' },
          run: { activity: 'Editing cow.json', startedAt: Date.now() }
        }
      ]
      state.agent.running = 2
    })
    const tree = test.view.getByRole('tree', { name: 'Working' })
    expect(within(tree).getAllByRole('treeitem')).toHaveLength(2)
    expect(within(tree).getByText('Editing cow.json')).toBeDefined()
    fireEvent.click(within(tree).getAllByRole('button', { name: /Stop/ })[1]!)
    expect(test.commands.agent.stop).toHaveBeenCalledExactlyOnceWith('two')
    expect(test.commands.agent.open).not.toHaveBeenCalled()
    finish(test)
  })
  it('opens World previews and exports through the existing world session services', () => {
    const test = mount('worlds')
    fireEvent.click(test.view.getByRole('button', { name: 'Open' }))
    fireEvent.click(test.view.getByRole('button', { name: 'Export .mcworld' }))
    expect(test.commands.worlds.act).toHaveBeenCalledWith('project:World', 'open')
    expect(test.commands.worlds.act).toHaveBeenCalledWith('project:World', 'export')
    finish(test)
  })
  it('renders extension validation/enabled state and delegates its switch to ExtensionHost', () => {
    const test = mount('extensions')
    fireEvent.click(test.view.getByRole('switch', { name: 'Disable Example extension' }))
    expect(test.commands.extensions.enable).toHaveBeenCalledWith('workspace:ext', false)
    finish(test)
  })
  function branchPicker() {
    const test = fixture()
    test.state.sourceControl.branches = () => [
      { name: '__create__', current: false, commit: 'abc', subject: 'Initial commit' }
    ]
    let setMode!: (mode: 'checkout' | 'delete' | null) => unknown
    const view = render(() => {
      const [mode, changeMode] = createSignal<'checkout' | 'delete' | null>(null)
      setMode = changeMode
      return (
        <ScmBranchPicker
          scm={test.state.sourceControl}
          mode={mode()}
          onClose={() => changeMode(null)}
        />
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
          test.state.sourceControl[mode === 'delete' ? 'deleteBranch' : 'checkout']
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
      expect(test.state.sourceControl.createBranch).toHaveBeenCalledExactlyOnceWith('new-branch')
    )
    setMode('checkout')
    flush()
    expect(((await screen.findByRole('combobox')) as HTMLInputElement).value).toBe('')
    view.unmount()
  })
})

it('restores project-local Search drafts after remount and preserves the focused input while persisting edits', () => {
  const cache = createPanelDraftCache()
  const project = 'native-search-draft-test'
  cache.save(JSON.stringify([project, 'search']), {
    query: 'remembered',
    replacement: 'replace me',
    include: 'BP/**',
    exclude: '*.lang',
    regex: true,
    showReplace: true,
    showDetails: true
  })
  const capture = OBSERVE!.diagnostics.capture()
  const mountDraft = () => {
    const test = fixture()
    let current = test.state
    let publish!: (state: NativePanelsSnapshot) => unknown
    const update = (patch: Partial<NativePanelsSnapshot['search']>) => {
      current = { ...current, search: { ...current.search, ...patch } }
      publish(current)
    }
    test.commands.search.restore.mockImplementation(update)
    test.commands.search.update.mockImplementation(update)
    const view = render(() => {
      const [state, setState] = createSignal(current)
      publish = setState
      return (
        <SolidSidebarProvider state={null}>
          <NativePanels
            pane="search"
            workspaceKey={project}
            state={state()}
            commands={test.commands}
          />
        </SolidSidebarProvider>
      )
    })
    flush()
    return { ...test, view }
  }
  let test = mountDraft()
  try {
    const input = test.view.getByRole('textbox', { name: 'Search project' }) as HTMLInputElement
    expect(input.value).toBe('remembered')
    expect(
      (test.view.getByRole('textbox', { name: 'Replacement' }) as HTMLInputElement).value
    ).toBe('replace me')
    expect(test.view.getByRole('button', { name: 'Remove BP/**' })).toBeDefined()
    expect(test.commands.search.search).not.toHaveBeenCalled()
    input.focus()
    fireEvent.input(input, { target: { value: 'persisted edit' } })
    flush()
    expect(test.view.getByRole('textbox', { name: 'Search project' })).toBe(input)
    expect(document.activeElement).toBe(input)
    test.view.unmount()
    test = mountDraft()
    expect(
      (test.view.getByRole('textbox', { name: 'Search project' }) as HTMLInputElement).value
    ).toBe('persisted edit')
    expect(test.commands.search.search).not.toHaveBeenCalled()
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|NO_OWNER|REACTIVE_WRITE_IN_OWNED_SCOPE/.test(event.code)
      )
    ).toEqual([])
  } finally {
    test.view.unmount()
    cache.clear()
    capture.stop()
  }
})

it('keeps restored filters editable on small or read-only Agent and World lists', () => {
  const agent = mount('agent', state => {
    state.agent.canEdit = false
    state.agent.filter = 'remembered filter'
    state.agent.done = []
  })
  expect(
    (agent.view.getByRole('textbox', { name: 'Search threads' }) as HTMLInputElement).value
  ).toBe('remembered filter')
  expect(agent.commands.agent.summon).not.toHaveBeenCalled()
  expect(agent.commands.agent.newThread).not.toHaveBeenCalled()
  finish(agent)
  const worlds = mount('worlds', state => {
    state.worlds.filter = 'remembered world'
    state.worlds.canCreate = false
    state.worlds.canSync = false
    state.worlds.rows = []
  })
  expect(
    (worlds.view.getByRole('textbox', { name: 'Filter worlds' }) as HTMLInputElement).value
  ).toBe('remembered world')
  expect(worlds.commands.worlds.act).not.toHaveBeenCalled()
  expect(worlds.commands.worlds.create).not.toHaveBeenCalled()
  finish(worlds)
})
