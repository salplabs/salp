import type { SourceControlHost } from './sourceControlHost'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { whenSettled } from '~/shared/settled'
import { createLifetime } from '~/shared/owner'
import { createEffect, createSignal, OBSERVE } from '@solidjs/signals'

import { describe, expect, it, vi } from 'vitest'
import type {
  GitBranch,
  GitDiff,
  GitHistoryEntry,
  GitOperationResult,
  GitStatus,
  OpenedProject
} from '@salplabs/ide-runtime/protocol'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { createEmptyDocuments } from '../../../test/emptyDocuments'
import { gitFileStatus as entry } from '../../../test/gitFileStatus'
import { captureProjectOperation } from '~/project/projectOperation'
import { useSourceControl } from './useSourceControl'

const status: GitStatus = {
  available: true,
  gitVersion: '2.45',
  isRepository: true,
  supported: true,
  message: null,
  projectRoot: '/p',
  repositoryRoot: '/p',
  branch: 'main',
  upstream: null,
  head: 'abc',
  ahead: 0,
  behind: 0,
  detached: false,
  mergeInProgress: false,
  rebaseInProgress: false,
  entries: []
}

function makeGit(total = 0) {
  const commits: GitHistoryEntry[] = Array.from({ length: total }, (_, index) => ({
    hash: `h${index}`,
    shortHash: `h${index}`,
    author: 'a',
    authorEmail: 'a@example.com',
    date: '2026-10-07T00:00:00Z',
    subject: `commit ${index}`,
    body: index === 1 ? 'Explains why.\n\nRefs #12' : ''
  }))
  const history = vi.fn(async (_path?: string, limit = 50) =>
    commits.slice(0, Math.min(limit, 200))
  )
  return {
    history,
    branches: vi.fn(async (): Promise<GitBranch[]> => []),
    stage: vi.fn(async (_paths: string[]) => ({ output: '' })),
    unstage: vi.fn(async (_paths: string[]) => ({ output: '' })),
    discard: vi.fn(async (_paths: string[]) => ({ output: '' })),
    commit: vi.fn(async (_message: string) => ({ output: '' })),
    push: vi.fn(async () => ({ output: '' })),
    pull: vi.fn(async () => ({ output: '' })),
    resolveConflict: vi.fn(async (_path: string, _resolution: string) => ({ output: '' })),
    rebase: vi.fn(async (_action: string) => ({ output: '' })),
    merge: vi.fn(async (_action: string) => ({ output: '' })),
    checkout: vi.fn(async (_name: string) => ({ output: '' })),
    diff: vi.fn(async (): Promise<GitDiff> => ({
      path: 'a.json',
      originalPath: null,
      staged: false,
      patch: '',
      original: '',
      modified: '',
      texture: null,
      conflict: null
    }))
  }
}

function setup(total = 0) {
  const git = makeGit(total)
  const project = createTestProjectWorkspace({
    id: 'same-id',
    fs: {},
    git
  } as unknown as OpenedProject)
  const [gitStatus, setGitStatus] = createSignal<GitStatus>({ ...status })
  const { controller, documents } = createEmptyDocuments()
  const applyMutation = vi.fn(
    async (_payload: { kind: 'rename' | 'delete'; path: string; to?: string }) => {}
  )
  const worktreeChanged = vi.fn(async () => {})
  const withDirtyGuard = vi.fn(async (action: () => void | Promise<void>) => {
    await action()
    return true
  })
  const discarded = new DiscardedEdits([])
  const unsavedEditsNow = vi.fn((_paths: readonly string[]) => discarded)
  const openDiff = vi.fn()
  const refreshGitStatus = vi.fn(async () => gitStatus())
  const host = {
    subscribeProjectChange: project.subscribeProjectChange,
    get git() {
      return project.projectNow().git
    },
    get gitStatus() {
      return gitStatus()
    },
    get projectKey() {
      return project.projectNow().id
    },
    captureProjectOperation: () => captureProjectOperation(() => project.projectNow(), documents),
    applyMutation,
    worktreeChanged,
    withDirtyGuard,
    unsavedEditsNow,
    openDiff,
    refreshGitStatus
  } as unknown as SourceControlHost
  const add = vi.fn()
  const scope = createLifetime()
  const scm = scope.run(() => useSourceControl(host, { add }))!
  function replaceProject() {
    const nextGit = makeGit()
    project.select(
      () => ({ ...project.projectNow(), fs: {}, git: nextGit }) as unknown as OpenedProject
    )
    setGitStatus(() => ({ ...status, head: 'next-project' }))
    return nextGit
  }
  return {
    scm,
    git,
    history: git.history,
    setGitStatus,
    project,
    controller,
    scope,
    add,
    applyMutation,
    worktreeChanged,
    withDirtyGuard,
    discarded,
    unsavedEditsNow,
    openDiff,
    refreshGitStatus,
    replaceProject
  }
}

async function settle() {
  for (let i = 0; i < 5; i++) {
    await whenSettled()
    await Promise.resolve()
  }
}

describe('useSourceControl history paging', () => {
  it('offers no next page when everything fits on the first page', async () => {
    for (const total of [0, 3, 50]) {
      const { scm, scope } = setup(total)
      await settle()
      expect(scm.history()).toHaveLength(total)
      expect(scm.historyHasMore()).toBe(false)
      scope.dispose()
    }
  })

  it('loads the next page and stops when the history is exhausted', async () => {
    const { scm, scope } = setup(73)
    await settle()
    expect(scm.history()).toHaveLength(50)
    expect(scm.historyHasMore()).toBe(true)
    await scm.loadMoreHistory()
    expect(scm.history()).toHaveLength(73)
    expect(scm.historyHasMore()).toBe(false)
    scope.dispose()
  })

  it('retains accepted history and retries the failed next-page limit', async () => {
    const f = setup(73)
    try {
      await settle()
      const accepted = f.scm.history()
      const next = Promise.withResolvers<GitHistoryEntry[]>()
      f.history.mockReturnValueOnce(next.promise)
      const loading = f.scm.loadMoreHistory()
      await settle()
      expect(f.scm.history()).toBe(accepted)
      expect(f.scm.snapshot()).toMatchObject({ historyLoading: true, historyLimit: 50 })
      next.reject(new Error('History temporarily unavailable'))
      await loading
      expect(f.scm.history()).toBe(accepted)
      expect(f.scm.historyError()).toBe('History temporarily unavailable')
      expect(f.scm.historyHasMore()).toBe(true)
      expect(f.scm.snapshot()).toMatchObject({ historyLoading: false, historyLimit: 50 })
      await Promise.all([f.scm.retryHistory(), f.scm.retryHistory()])
      expect(f.history.mock.calls.map(call => call[1])).toEqual([51, 101, 101])
      expect(f.scm.history()).toHaveLength(73)
      expect(f.scm.historyLimit()).toBe(100)
      expect(f.scm.historyError()).toBeNull()
      expect(f.scm.historyHasMore()).toBe(false)
    } finally {
      f.scope.dispose()
    }
  })

  it('reports initial history failure independently from a successful status refresh and retries', async () => {
    const f = setup(3)
    try {
      f.history.mockRejectedValueOnce(new Error('Initial history failed'))
      await settle()
      expect(f.scm.history()).toEqual([])
      expect(f.scm.historyError()).toBe('Initial history failed')
      expect(f.scm.error()).toBeNull()
      await f.scm.retryHistory()
      expect(f.history.mock.calls.map(call => call[1])).toEqual([51, 51])
      expect(f.scm.history()).toHaveLength(3)
      expect(f.scm.historyError()).toBeNull()
    } finally {
      f.scope.dispose()
    }
  })

  it('retains the loaded limit and metadata error through a failed current history refresh', async () => {
    const f = setup(73)
    try {
      await settle()
      await f.scm.loadMoreHistory()
      const accepted = f.scm.history()
      f.history.mockRejectedValueOnce(new Error('Refresh history failed'))
      await f.scm.refresh()
      expect(f.scm.history()).toBe(accepted)
      expect(f.scm.historyError()).toBe('Refresh history failed')
      expect(f.scm.historyLimit()).toBe(100)
      await f.scm.refresh({ metadata: false })
      expect(f.scm.historyError()).toBe('Refresh history failed')
      await f.scm.retryHistory()
      expect(f.history.mock.calls.map(call => call[1])).toEqual([51, 101, 101, 101])
      expect(f.scm.history()).toHaveLength(73)
      expect(f.scm.historyError()).toBeNull()
    } finally {
      f.scope.dispose()
    }
  })

  it('does not publish a retired history failure or its retry limit into another project', async () => {
    const f = setup(73)
    try {
      await settle()
      const next = Promise.withResolvers<GitHistoryEntry[]>()
      f.history.mockReturnValueOnce(next.promise)
      const loading = f.scm.loadMoreHistory()
      await settle()
      expect(f.history).toHaveBeenLastCalledWith(undefined, 101)
      const replacement = f.replaceProject()
      await settle()
      next.reject(new Error('Retired history failed'))
      await loading
      await settle()
      expect(f.scm.historyError()).toBeNull()
      expect(f.scm.history()).toEqual([])
      expect(f.scm.historyLimit()).toBe(50)
      const calls = replacement.history.mock.calls.length
      await f.scm.retryHistory()
      expect(replacement.history).toHaveBeenCalledTimes(calls)
    } finally {
      f.scope.dispose()
    }
  })

  it('derives cold loading and the accepted page through the native graph', async () => {
    const diagnostics = OBSERVE!.diagnostics.capture()
    const f = setup(),
      initial = Promise.withResolvers<GitHistoryEntry[]>()
    f.history.mockReturnValueOnce(initial.promise)
    const published: Array<{ loading: boolean; rows: number; error: string | null }> = []
    f.scope.run(() =>
      createEffect(
        () => ({
          loading: f.scm.historyLoading(),
          rows: f.scm.history().length,
          error: f.scm.historyError()
        }),
        value => {
          published.push(value)
        }
      )
    )
    try {
      await settle()
      expect(f.history).toHaveBeenCalledOnce()
      expect(published.at(-1)).toEqual({ loading: true, rows: 0, error: null })
      initial.resolve(await makeGit(3).history())
      await settle()
      expect(published.at(-1)).toEqual({ loading: false, rows: 3, error: null })
    } finally {
      f.scope.dispose()
      diagnostics.stop()
      expect(diagnostics.events).toEqual([])
    }
  })

  it('cancels a page command before Git IO when its project retires before graph publication', async () => {
    const f = setup(73)
    try {
      await settle()
      const pending = f.scm.loadMoreHistory()
      f.replaceProject()
      await pending
      await settle()
      expect(f.history.mock.calls.map(call => call[1])).toEqual([51])
      expect(f.scm.history()).toEqual([])
      expect(f.scm.snapshot()).toMatchObject({ historyLoading: false, historyLimit: 50 })
    } finally {
      f.scope.dispose()
    }
  })

  it('keeps the latest successful refresh when an older page finishes later', async () => {
    const f = setup(73),
      page = Promise.withResolvers<GitHistoryEntry[]>(),
      refreshed = Promise.withResolvers<GitHistoryEntry[]>()
    try {
      await settle()
      const accepted = f.scm.history()
      f.history.mockReturnValueOnce(page.promise)
      const loadingPage = f.scm.loadMoreHistory()
      await settle()
      f.history.mockReturnValueOnce(refreshed.promise)
      const refreshing = f.scm.refresh()
      await settle()
      await loadingPage
      expect(f.scm.history()).toBe(accepted)
      expect(f.scm.historyLoading()).toBe(true)
      const next = (await makeGit(1).history()).map(entry => ({ ...entry, hash: 'new-head' }))
      refreshed.resolve(next)
      await refreshing
      expect(f.scm.history()).toEqual(next)
      page.resolve(await makeGit(73).history(undefined, 101))
      await settle()
      expect(f.scm.history()).toEqual(next)
      expect(f.scm.historyError()).toBeNull()
      expect(f.scm.snapshot()).toMatchObject({ historyLoading: false, historyLimit: 50 })
      expect(f.history.mock.calls.map(call => call[1])).toEqual([51, 101, 51])
    } finally {
      f.scope.dispose()
    }
  })

  it('clears history immediately when project identity changes while retaining the same Git backend', async () => {
    const f = setup(73)
    try {
      await settle()
      await f.scm.loadMoreHistory()
      f.history.mockRejectedValueOnce(new Error('Old project failure'))
      await f.scm.refresh()
      expect(f.scm.historyError()).toBe('Old project failure')
      f.project.select(previous => ({ ...previous, fs: {} }) as unknown as OpenedProject)
      expect(f.scm.history()).toEqual([])
      expect(f.scm.historyError()).toBeNull()
      expect(f.scm.historyHasMore()).toBe(false)
      expect(f.scm.snapshot()).toMatchObject({ historyLoading: false, historyLimit: 50 })
      await settle()
      expect(f.scm.history()).toHaveLength(50)
      expect(f.scm.historyError()).toBeNull()
      expect(f.history).toHaveBeenLastCalledWith(undefined, 51)
    } finally {
      f.scope.dispose()
    }
  })

  it('releases a pending history command on owner disposal without waiting for uncancellable Git IO', async () => {
    const f = setup(73),
      page = Promise.withResolvers<GitHistoryEntry[]>()
    await settle()
    f.history.mockReturnValueOnce(page.promise)
    const pending = f.scm.loadMoreHistory()
    await settle()
    expect(f.scm.historyLoading()).toBe(true)
    f.scope.dispose()
    await pending
    expect(f.scm.history()).toEqual([])
    expect(f.scm.historyError()).toBeNull()
    expect(f.scm.snapshot().historyLoading).toBe(false)
    page.reject(new Error('Late disposed read failure'))
    await settle()
    expect(f.scm.historyError()).toBeNull()
    const requests = f.history.mock.calls.length
    await f.scm.loadMoreHistory()
    await f.scm.retryHistory()
    expect(f.history).toHaveBeenCalledTimes(requests)
  })

  it('clears every history projection when refreshed status no longer supports Git', async () => {
    const f = setup(73)
    try {
      await settle()
      await f.scm.loadMoreHistory()
      f.setGitStatus({ ...status, supported: false })
      await settle()
      await f.scm.refresh()
      expect(f.scm.history()).toEqual([])
      expect(f.scm.historyError()).toBeNull()
      expect(f.scm.historyHasMore()).toBe(false)
      expect(f.scm.historyLimit()).toBe(50)
      expect(f.scm.historyLoading()).toBe(false)
    } finally {
      f.scope.dispose()
    }
  })

  it('stops offering more at the host cap instead of looping', async () => {
    const { scm, scope } = setup(500)
    await settle()
    for (let page = 0; page < 6 && scm.historyHasMore(); page++) await scm.loadMoreHistory()
    expect(scm.history()).toHaveLength(200)
    expect(scm.historyHasMore()).toBe(false)
    scope.dispose()
  })
})

describe('useSourceControl project ownership', () => {
  it('does not delete untracked files after a tracked discard finishes in a retired project', async () => {
    const f = setup()
    await settle()
    const discarded = Promise.withResolvers<GitOperationResult>()
    f.git.discard.mockReturnValueOnce(discarded.promise)
    const pending = f.scm.discard([
      entry('tracked.json'),
      entry('untracked.json', { untracked: true })
    ])
    expect(f.git.discard).toHaveBeenCalledWith(['tracked.json'])
    expect(f.unsavedEditsNow).toHaveBeenCalledExactlyOnceWith(['untracked.json'])
    const next = f.replaceProject()
    await settle()
    discarded.resolve({ output: '' })
    expect(await pending).toBe(false)
    expect(f.applyMutation).not.toHaveBeenCalled()
    expect(next.discard).not.toHaveBeenCalled()
    expect(f.worktreeChanged).not.toHaveBeenCalled()
    expect(f.add).not.toHaveBeenCalled()
    f.scope.dispose()
  })

  it('stops an untracked multi-delete before the next admitted effect', async () => {
    const f = setup()
    await settle()
    const removed = Promise.withResolvers<undefined>()
    f.applyMutation.mockReturnValueOnce(removed.promise)
    const pending = f.scm.discard([
      entry('one.json', { untracked: true }),
      entry('two.json', { untracked: true })
    ])
    expect(f.unsavedEditsNow).toHaveBeenCalledExactlyOnceWith(['one.json', 'two.json'])
    expect(f.applyMutation).toHaveBeenCalledWith({
      kind: 'delete',
      path: 'one.json',
      discarded: f.discarded
    })
    f.replaceProject()
    removed.resolve(undefined)
    expect(await pending).toBe(false)
    expect(f.applyMutation).toHaveBeenCalledOnce()
    expect(f.add).not.toHaveBeenCalled()
    f.scope.dispose()
  })

  it('does not redirect a dirty-guarded checkout to a replacement backend', async () => {
    const f = setup()
    await settle()
    const guard = Promise.withResolvers<undefined>()
    f.withDirtyGuard.mockImplementationOnce(async action => {
      await guard.promise
      await action()
      return true
    })
    const pending = f.scm.checkout('topic')
    const next = f.replaceProject()
    guard.resolve(undefined)
    expect(await pending).toBe(false)
    expect(f.git.checkout).not.toHaveBeenCalled()
    expect(next.checkout).not.toHaveBeenCalled()
    expect(f.add).not.toHaveBeenCalled()
    f.scope.dispose()
  })

  it('stops commit/push after staging and retains the replacement project message', async () => {
    const f = setup()
    await settle()
    f.setGitStatus(() => ({ ...status, entries: [entry('old.json')] }))
    await whenSettled()
    f.scm.setMessage('Original message')
    const staged = Promise.withResolvers<GitOperationResult>()
    f.git.stage.mockReturnValueOnce(staged.promise)
    const pending = f.scm.commit({ push: true })
    expect(f.git.stage).toHaveBeenCalledWith(['old.json'])
    const next = f.replaceProject()
    await settle()
    f.scm.setMessage('New project message')
    staged.resolve({ output: '' })
    await pending
    expect(f.git.commit).not.toHaveBeenCalled()
    expect(next.commit).not.toHaveBeenCalled()
    expect(next.push).not.toHaveBeenCalled()
    expect(f.scm.message()).toBe('New project message')
    expect(f.add).not.toHaveBeenCalled()
    f.scope.dispose()
  })

  it('does not push after a pending commit loses its project owner', async () => {
    const f = setup()
    await settle()
    f.scm.setMessage('Original message')
    const committed = Promise.withResolvers<GitOperationResult>()
    f.git.commit.mockReturnValueOnce(committed.promise)
    const pending = f.scm.commit({ push: true })
    expect(f.git.commit).toHaveBeenCalledWith('Original message')
    const next = f.replaceProject()
    committed.resolve({ output: '' })
    await pending
    expect(f.git.push).not.toHaveBeenCalled()
    expect(next.push).not.toHaveBeenCalled()
    expect(f.add).not.toHaveBeenCalled()
    f.scope.dispose()
  })

  it('keeps a sync composite on its captured Git backend', async () => {
    const f = setup()
    await settle()
    const pulled = Promise.withResolvers<GitOperationResult>()
    f.git.pull.mockReturnValueOnce(pulled.promise)
    const pending = f.scm.sync()
    await settle()
    expect(f.git.pull).toHaveBeenCalledOnce()
    const next = f.replaceProject()
    pulled.resolve({ output: '' })
    expect(await pending).toBe(false)
    expect(f.git.push).not.toHaveBeenCalled()
    expect(next.push).not.toHaveBeenCalled()
    f.scope.dispose()
  })

  it('reports retired write failures without publishing them in the current project', async () => {
    const f = setup()
    await settle()
    f.git.stage.mockRejectedValueOnce(new Error('Current failure'))
    expect(await f.scm.stage(['a.json'])).toBe(false)
    expect(f.scm.error()).toBe('Current failure')
    expect(f.add).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Git operation failed', description: 'Current failure' })
    )
    f.add.mockClear()
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pendingStage = Promise.withResolvers<GitOperationResult>()
    f.git.stage.mockReturnValueOnce(pendingStage.promise)
    const pending = f.scm.stage(['b.json'])
    f.replaceProject()
    await settle()
    const failure = new Error('Retired failure')
    pendingStage.reject(failure)
    expect(await pending).toBe(false)
    expect(f.scm.error()).toBeNull()
    expect(f.add).not.toHaveBeenCalled()
    expect(diagnostic).toHaveBeenCalledWith('[salp] Retired Git operation failed', failure)
    diagnostic.mockRestore()
    f.scope.dispose()
  })

  it('does not publish old metadata or diff results in the replacement project', async () => {
    const f = setup()
    await settle()
    const branches = Promise.withResolvers<GitBranch[]>()
    f.git.branches.mockReturnValueOnce(branches.promise)
    const refreshed = f.scm.refresh()
    await settle()
    const diff = Promise.withResolvers<GitDiff>()
    f.git.diff.mockReturnValueOnce(diff.promise)
    const opened = f.scm.openChange(entry('old.json'), false)
    f.replaceProject()
    await settle()
    branches.resolve([{ name: 'old-branch', current: true, commit: 'old', subject: '' }])
    diff.resolve({
      path: 'old.json',
      originalPath: null,
      staged: false,
      patch: '',
      original: '',
      modified: '',
      texture: null,
      conflict: null
    })
    await Promise.all([refreshed, opened])
    expect(f.scm.branches()).toEqual([])
    expect(f.scm.history()).toEqual([])
    expect(f.openDiff).not.toHaveBeenCalled()
    f.scope.dispose()
  })

  it('allows a replacement project operation without old completion clearing its busy state', async () => {
    const f = setup()
    await settle()
    const old = Promise.withResolvers<GitOperationResult>()
    f.git.stage.mockReturnValueOnce(old.promise)
    const previous = f.scm.stage(['old.json'])
    const next = f.replaceProject()
    await settle()
    const active = Promise.withResolvers<GitOperationResult>()
    next.stage.mockReturnValueOnce(active.promise)
    const current = f.scm.stage(['new.json'])
    expect(next.stage).toHaveBeenCalledWith(['new.json'])
    old.resolve({ output: '' })
    expect(await previous).toBe(false)
    expect(f.scm.busy()).toBe(true)
    active.resolve({ output: '' })
    expect(await current).toBe(true)
    expect(f.scm.busy()).toBe(false)
    f.scope.dispose()
  })
})

describe('useSourceControl conflict workflow', () => {
  it('saves unsaved edits before marking a conflict resolved and disables commit until resolved', async () => {
    const f = setup()
    f.setGitStatus(() => ({
      ...status,
      entries: [entry('file.txt', { conflict: true, indexStatus: 'U', worktreeStatus: 'U' })]
    }))
    await settle()
    f.scm.setMessage('Resolve')
    expect(f.scm.canCommit()).toBe(false)
    expect(await f.scm.stage(['file.txt'])).toBe(true)
    expect(f.withDirtyGuard).toHaveBeenCalledOnce()
    expect(f.git.resolveConflict).toHaveBeenCalledWith('file.txt', 'workingTree')
    f.scope.dispose()
  })

  it('refreshes newly introduced conflicts when rebase continue fails', async () => {
    const f = setup()
    f.setGitStatus(() => ({ ...status, rebaseInProgress: true }))
    f.git.rebase.mockRejectedValueOnce(new Error('Resolve the next conflict'))
    await settle()
    const initial = f.refreshGitStatus.mock.calls.length
    expect(await f.scm.continueSequence()).toBe(false)
    expect(f.git.rebase).toHaveBeenCalledWith('continue')
    expect(f.refreshGitStatus.mock.calls.length).toBe(initial + 1)
    expect(f.worktreeChanged).toHaveBeenCalledOnce()
    expect(f.scm.error()).toBe('Resolve the next conflict')
    f.scope.dispose()
  })

  it('stops conflict resolution after staging loses its project owner', async () => {
    const f = setup()
    f.setGitStatus(() => ({
      ...status,
      entries: [entry('regular.txt'), entry('conflict.txt', { conflict: true })]
    }))
    await settle()
    const staged = Promise.withResolvers<GitOperationResult>()
    f.git.stage.mockReturnValueOnce(staged.promise)
    const pending = f.scm.stage(['regular.txt', 'conflict.txt'])
    expect(f.git.stage).toHaveBeenCalledWith(['regular.txt'])
    const next = f.replaceProject()
    staged.resolve({ output: '' })
    expect(await pending).toBe(false)
    expect(f.git.resolveConflict).not.toHaveBeenCalled()
    expect(next.resolveConflict).not.toHaveBeenCalled()
    expect(f.add).not.toHaveBeenCalled()
    f.scope.dispose()
  })

  it('does not redirect continue after a pending dirty guard changes project', async () => {
    const f = setup()
    f.setGitStatus(() => ({ ...status, rebaseInProgress: true }))
    await settle()
    const guard = Promise.withResolvers<undefined>()
    f.withDirtyGuard.mockImplementationOnce(async action => {
      await guard.promise
      await action()
      return true
    })
    const pending = f.scm.continueSequence()
    const next = f.replaceProject()
    guard.resolve(undefined)
    expect(await pending).toBe(false)
    expect(f.git.rebase).not.toHaveBeenCalled()
    expect(next.rebase).not.toHaveBeenCalled()
    expect(next.merge).not.toHaveBeenCalled()
    f.scope.dispose()
  })

  it('does not refresh a replacement worktree after failed continue loses ownership during refresh', async () => {
    const f = setup()
    f.setGitStatus(() => ({ ...status, rebaseInProgress: true }))
    await settle()
    f.git.rebase.mockRejectedValueOnce(new Error('Next conflict'))
    const refreshed = Promise.withResolvers<GitStatus>()
    f.refreshGitStatus.mockReturnValueOnce(refreshed.promise)
    const pending = f.scm.continueSequence()
    await vi.waitFor(() => expect(f.git.rebase).toHaveBeenCalledWith('continue'))
    await vi.waitFor(() => expect(f.refreshGitStatus).toHaveBeenCalledTimes(2))
    f.replaceProject()
    refreshed.resolve(status)
    expect(await pending).toBe(false)
    expect(f.worktreeChanged).not.toHaveBeenCalled()
    expect(f.add).not.toHaveBeenCalled()
    expect(f.scm.error()).toBeNull()
    f.scope.dispose()
  })
})

it.each(['stage', 'checkout'] as const)(
  'awaits an admitted %s after retirement and reports its actual failure without replacement-project UI',
  async action => {
    const f = setup()
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    const disk = Promise.withResolvers<GitOperationResult>()
    try {
      await settle()
      f.git[action].mockReturnValueOnce(disk.promise)
      let finished = false
      const pending = (action === 'stage' ? f.scm.stage(['a.json']) : f.scm.checkout('topic')).then(
        result => {
          finished = true
          return result
        }
      )
      expect(f.git[action]).toHaveBeenCalledOnce()
      f.controller.end()
      f.replaceProject()
      await settle()
      expect(finished).toBe(false)
      const failure = new Error('Git write failed after retirement')
      disk.reject(failure)
      expect(await pending).toBe(false)
      expect(diagnostic).toHaveBeenCalledWith('[salp] Retired Git operation failed', failure)
      expect(f.add).not.toHaveBeenCalled()
      expect(f.scm.error()).toBeNull()
      expect(f.worktreeChanged).not.toHaveBeenCalled()
    } finally {
      disk.resolve({ output: '' })
      diagnostic.mockRestore()
      f.scope.dispose()
    }
  }
)

it('waits for an admitted commit to finish after retirement without dispatching its push', async () => {
  const f = setup()
  const disk = Promise.withResolvers<GitOperationResult>()
  try {
    await settle()
    f.setGitStatus({ ...status, entries: [entry('a.json', { staged: true, unstaged: false })] })
    f.scm.setMessage('Accepted commit')
    await settle()
    f.git.commit.mockReturnValueOnce(disk.promise)
    let finished = false
    const pending = f.scm.commit({ push: true }).then(() => {
      finished = true
    })
    expect(f.git.commit).toHaveBeenCalledWith('Accepted commit')
    f.controller.end()
    f.replaceProject()
    await settle()
    expect(finished).toBe(false)
    disk.resolve({ output: 'committed' })
    await pending
    expect(f.git.push).not.toHaveBeenCalled()
    expect(f.add).not.toHaveBeenCalled()
  } finally {
    disk.resolve({ output: '' })
    f.scope.dispose()
  }
})
