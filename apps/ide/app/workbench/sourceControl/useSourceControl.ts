import { isOperationRetired } from '@salplabs/ide-core/workspace'
import {
  createEffect,
  createMemo,
  createSignal,
  untrack,
  onCleanup,
  runWithOwner
} from '@solidjs/signals'
import { Cell } from '~/shared/cell'

import type {
  GitBranch,
  GitFileStatus,
  GitNewRemote,
  GitOperationResult,
  GitPublishPlan,
  ProjectGit
} from '@salplabs/ide-runtime/protocol'
import { browserStorage, readStored, removeStored, writeStored } from '~/shared/persistentStorage'
import type { NotificationSink } from '~/shell/notifications/notifications'
import { sortScmEntries, type ScmGroupId } from './scmRows'
import type { SourceControlHost } from './sourceControlHost'
import type { SidebarProjectOperation } from '~/shell/sidebar/sidebarHost'

import { createScmHistory } from './historyRead'

/** Git state and operations behind the Source Control view. */
export function useSourceControl(host: SourceControlHost, toast: NotificationSink) {
  const [branches, setBranches] = createSignal<GitBranch[]>([])
  const historyState = createScmHistory(host)
  const {
    history,
    historyLimit,
    historyLoading,
    historyError,
    historyHasMore,
    loadHistory,
    loadMoreHistory,
    retryHistory
  } = historyState
  const mutation = new Cell<SidebarProjectOperation | null>(null)
  const busy = () => mutation.value !== null
  const [refreshing, setRefreshing] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const draft = new Cell('')
  const message = () => draft.value
  const setMessage = (value: string) => draft.set(value)
  let refreshRequest = 0

  const status = createMemo(() => host.gitStatus)
  const supported = createMemo(() => !!status()?.supported)
  const entries = createMemo(() => sortScmEntries(status()?.entries ?? []))

  const groups = createMemo<Record<ScmGroupId, GitFileStatus[]>>(() => {
    const merge: GitFileStatus[] = []
    const staged: GitFileStatus[] = []
    const changes: GitFileStatus[] = []
    for (const entry of entries()) {
      if (entry.conflict) {
        merge.push(entry)
        continue
      }
      if (entry.staged && !entry.directory) staged.push(entry)
      if (entry.unstaged || entry.untracked) changes.push(entry)
    }
    return { merge, staged, changes }
  })

  const canCommit = createMemo(
    () =>
      !busy() &&
      groups().merge.length === 0 &&
      !status()?.rebaseInProgress &&
      message().trim().length > 0 &&
      (groups().staged.length > 0 || groups().changes.length > 0)
  )

  // Per-project commit message draft survives reloads.

  createEffect(
    () => host.projectKey,
    key => {
      setMessage(key ? (readStored(browserStorage(), `salp.scm.${key}.message`) ?? '') : '')
    }
  )
  createEffect(
    () => [message(), host.projectKey] as const,
    ([value, projectKey]) => {
      const key = projectKey ? `salp.scm.${projectKey}.message` : null
      if (!key) return
      if (value) writeStored(browserStorage(), key, value)
      else removeStored(browserStorage(), key)
    },
    { defer: true }
  )

  function reportError(err: unknown) {
    setError(() => (err instanceof Error ? err.message : String(err)))
  }

  async function refresh(options: { metadata?: boolean } = {}) {
    const request = ++refreshRequest
    const git = host.git
    const owner = host.captureProjectOperation()
    if (!git || !owner) {
      setBranches(() => [])
      historyState.clear()
      setRefreshing(() => false)
      return
    }
    setRefreshing(() => true)
    try {
      const next = await owner.run(() => host.refreshGitStatus())
      if (request !== refreshRequest || !owner.isCurrent()) return
      if (!next?.supported) {
        setBranches(() => [])
        historyState.clear()
      } else if (options.metadata !== false) {
        const [nextBranches] = await owner.run(() =>
          Promise.all([git.branches().catch(() => []), loadHistory()])
        )
        if (request !== refreshRequest || !owner.isCurrent()) return
        setBranches(() => nextBranches)
      }
      setError(() => null)
    } catch (err) {
      if (request === refreshRequest && owner.isCurrent()) reportError(err)
    } finally {
      if (request === refreshRequest) setRefreshing(false)
    }
  }

  async function mutate(
    operation: (
      git: ProjectGit,
      owner: SidebarProjectOperation
    ) => Promise<GitOperationResult | undefined>,
    options: {
      guarded?: boolean
      worktreeChanged?: boolean
      success?: string
      quiet?: boolean
    } = {}
  ): Promise<boolean> {
    const git = host.git
    const owner = host.captureProjectOperation()
    if (mutation.now || !git || !owner) return false
    mutation.set(owner)
    const current = () => mutation.now === owner && owner.isCurrent()
    setError(() => null)
    try {
      let output: string | undefined
      let admitted: Promise<void> | undefined
      const execute = () => {
        admitted = owner
          .runWrite(() => operation(git, owner))
          .then(result => {
            output = result?.output
          })
        return admitted
      }
      let allowed: boolean
      if (options.guarded) {
        try {
          allowed = await owner.run(() =>
            host.withDirtyGuard(
              execute,
              'Unsaved changes before Git operation',
              'Save your unsaved editor changes before changing the Git worktree?'
            )
          )
        } catch (cause) {
          // A dismissed/superseded preflight is cancellable; a Git mutation
          // already admitted by that preflight must retain its real outcome.
          if (admitted) await admitted
          throw cause
        }
      } else {
        await execute()
        allowed = true
      }
      if (!allowed || !current()) return false
      await owner.run(() => refresh())
      if (options.worktreeChanged) await owner.run(() => host.worktreeChanged())
      if (!current()) return false
      if (options.success && !options.quiet) {
        toast.add({
          title: options.success,
          description: output || undefined,
          color: 'success',
          icon: 'i-lucide-git-branch'
        })
      }
      return true
    } catch (err) {
      if (!current()) {
        if (!isOperationRetired(err)) console.error('[salp] Retired Git operation failed', err)
        return false
      }
      reportError(err)
      // A failed continue/pull can still change the worktree and introduce the
      // next conflict. Publish that state while retaining the original error.
      await owner.run(() => refresh()).catch(() => undefined)
      if (options.worktreeChanged)
        await owner.run(() => host.worktreeChanged()).catch(() => undefined)
      if (!current()) return false
      reportError(err)
      toast.add({
        title: 'Git operation failed',
        description: err instanceof Error ? err.message : String(err),
        color: 'error',
        icon: 'i-lucide-triangle-alert'
      })
      return false
    } finally {
      if (mutation.now === owner) mutation.set(null)
    }
  }

  function stage(paths: readonly string[]) {
    if (!paths.length) return Promise.resolve(false)
    const conflicts = new Set(groups().merge.map(entry => entry.path))
    const regular = paths.filter(path => !conflicts.has(path))
    const resolutions = paths.filter(path => conflicts.has(path))
    return mutate(
      async (git, owner) => {
        if (regular.length) await owner.runWrite(() => git.stage([...regular]))
        for (const path of resolutions)
          await owner.runWrite(() => git.resolveConflict(path, 'workingTree'))
        return undefined
      },
      { guarded: resolutions.length > 0, success: 'Changes staged', quiet: true }
    )
  }
  const unstage = (paths: readonly string[]) =>
    paths.length > 0
      ? mutate(git => git.unstage([...paths]), { success: 'Changes unstaged', quiet: true })
      : Promise.resolve(false)

  /** Discard tracked changes and delete untracked files. */
  async function discard(targets: readonly GitFileStatus[]) {
    const tracked = targets.filter(entry => !entry.untracked).map(entry => entry.path)
    const untracked = targets
      .filter(entry => entry.untracked)
      .map(entry => entry.path.replace(/\/$/, ''))
    const discarded = host.unsavedEditsNow(untracked)
    return mutate(
      async (git, owner) => {
        if (tracked.length > 0) await owner.runWrite(() => git.discard(tracked))
        for (const path of untracked) {
          await owner.runWrite(() => host.applyMutation({ kind: 'delete', path, discarded }))
        }
        return undefined
      },
      { worktreeChanged: true, success: 'Changes discarded' }
    )
  }

  async function commit(options: { push?: boolean; all?: boolean } = {}) {
    const text = draft.now.trim()
    const owner = host.captureProjectOperation()
    if (!host.git || !text || !owner || groups().merge.length > 0 || status()?.rebaseInProgress)
      return
    const stageAll = options.all || groups().staged.length === 0
    const paths = groups().changes.map(entry => entry.path)
    const ok = await mutate(
      async (git, operation) => {
        if (stageAll && paths.length > 0) await operation.runWrite(() => git.stage(paths))
        await operation.runWrite(() => git.commit(text))
        if (options.push) await operation.runWrite(() => git.push())
        return undefined
      },
      { success: options.push ? 'Committed and pushed' : 'Changes committed' }
    )
    if (ok && owner.isCurrent()) setMessage('')
  }

  const checkout = (name: string) =>
    name && name !== status()?.branch
      ? mutate(git => git.checkout(name), {
          guarded: true,
          worktreeChanged: true,
          success: `Switched to ${name}`
        })
      : Promise.resolve(false)
  const createBranch = (name: string) =>
    mutate(git => git.createBranch(name), {
      guarded: true,
      worktreeChanged: true,
      success: `Created branch ${name}`
    })
  const deleteBranch = (name: string) =>
    mutate(git => git.deleteBranch(name), { success: `Deleted branch ${name}` })
  const fetch = () => mutate(git => git.fetch(), { success: 'Fetched from remote' })
  const pull = () =>
    mutate(git => git.pull(), {
      guarded: true,
      worktreeChanged: true,
      success: 'Pulled from remote'
    })
  const push = () => mutate(git => git.push(), { success: 'Pushed to remote' })
  async function publishPlan(newRemote: GitNewRemote | null = null) {
    const git = host.git
    const owner = host.captureProjectOperation()
    if (!git || !owner) throw new Error('Source Control is not available for this project.')
    return owner.run(() => git.publishPlan(newRemote))
  }
  /** Resolves to a fresh plan when the reviewed state changed, otherwise to whether it published. */
  async function publish(
    request: Parameters<ProjectGit['publish']>[0]
  ): Promise<GitPublishPlan | boolean> {
    let stale: GitPublishPlan | null = null
    let output = ''
    const owner = host.captureProjectOperation()
    const ok = await mutate(async (git, operation) => {
      const outcome = await operation.runWrite(() => git.publish(request))
      if (outcome.type === 'stale') {
        stale = outcome.plan
        return undefined
      }
      output = outcome.output
      return undefined
    })
    if (stale) return stale
    if (ok && owner?.isCurrent())
      toast.add({
        title: `Published ${request.branch}`,
        description: output || undefined,
        color: 'success',
        icon: 'i-lucide-git-branch'
      })
    return ok
  }
  const sync = () =>
    mutate(
      async (git, owner) => {
        await owner.runWrite(() => git.pull())
        return owner.runWrite(() => git.push())
      },
      { guarded: true, worktreeChanged: true, success: 'Changes synced' }
    )
  const init = () => mutate(git => git.init(), { success: 'Repository initialized' })
  function runSequence(action: 'continue' | 'abort') {
    const rebase = status()?.rebaseInProgress
    return mutate(git => (rebase ? git.rebase(action) : git.merge(action)), {
      guarded: true,
      worktreeChanged: true,
      success: action === 'continue' ? 'Git operation continued' : 'Git operation aborted'
    })
  }
  const continueSequence = () => runSequence('continue')
  const abortSequence = () => runSequence('abort')

  async function openChange(entry: GitFileStatus, staged: boolean) {
    const git = host.git
    const owner = host.captureProjectOperation()
    if (!git || !owner || entry.directory) return
    try {
      const diff = await owner.run(() => git.diff(entry.path, staged, entry.originalPath))
      if (owner.isCurrent()) host.openDiff(diff, diff.originalPath ?? entry.originalPath)
    } catch (err) {
      if (owner.isCurrent()) reportError(err)
    }
  }

  let boundGit: ProjectGit | null | undefined
  function retireProject(force = false) {
    const git = untrack(() => host.git)
    if (!force && git === boundGit) return
    boundGit = git
    mutation.set(null)
    historyState.clear()
    setError(null)
    setBranches([])
    void untrack(() => refresh())
  }
  const stopProject = host.subscribeProjectChange?.(() => retireProject(true))
  onCleanup(() => stopProject?.())
  runWithOwner(null, retireProject)
  createEffect(
    () => host.git,
    () => retireProject(),
    { defer: true }
  )

  // Keep branches/history fresh after commits made elsewhere (terminal, other tools).
  createEffect(
    () => status()?.head,
    (head, previous) => {
      untrack(async () => {
        const git = host.git
        const owner = host.captureProjectOperation()
        if (head === previous || !supported() || busy() || refreshing() || !git || !owner) return
        const request = refreshRequest
        try {
          const [nextBranches] = await owner.run(() =>
            Promise.all([git.branches().catch(() => []), loadHistory()])
          )
          if (request === refreshRequest && owner.isCurrent()) setBranches(() => nextBranches)
        } catch (err) {
          if (owner.isCurrent()) reportError(err)
        }
      })
    },
    { defer: true }
  )

  return {
    status,
    supported,
    groups,
    branches,
    history,
    historyLimit,
    historyLoading,
    historyError,
    historyHasMore,
    busy,
    refreshing,
    error,
    message,
    setMessage,
    snapshot: () => ({
      busy: mutation.now !== null,
      ...historyState.snapshot(),
      message: draft.now
    }),
    canCommit,
    refresh,
    loadMoreHistory,
    retryHistory,
    stage,
    unstage,
    discard,
    commit,
    checkout,
    createBranch,
    deleteBranch,
    fetch,
    pull,
    push,
    publishPlan,
    publish,
    sync,
    init,
    continueSequence,
    abortSequence,
    openChange
  }
}
