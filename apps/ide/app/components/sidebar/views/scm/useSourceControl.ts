import { isOperationRetired } from '@salplabs/ide-core/workspace'
import {
  createEffect,
  createMemo,
  createSignal,
  untrack,
  onCleanup,
  runWithOwner
} from '@solidjs/signals'
import { assertPhase, createGenerationGate, type GenerationGate } from '@salplabs/task-queue'

import type {
  GitBranch,
  GitFileStatus,
  GitNewRemote,
  GitOperationResult,
  GitPublishPlan,
  ProjectGit
} from '@salplabs/ide-runtime/protocol'
import { browserStorage, readStored, removeStored, writeStored } from '~/utils/persistentStorage'
import type { NotificationSink } from '~/utils/notifications'
import { sortScmEntries, type ScmGroupId } from '~/utils/scmRows'
import type { SidebarHost, SidebarProjectOperation } from '~/shared/sidebarHost'

import { createScmHistory } from './historyRead'

/** Private SCM phase. refresh/mutate own both gates + finish. */

type SourceControlPhase = 'idle' | 'refreshing' | 'busy'
type SourceControlMachine = {
  phase: SourceControlPhase
  refreshGate: GenerationGate
  operationGate: GenerationGate
}

function initialSourceControl(): SourceControlMachine {
  return {
    phase: 'idle',
    refreshGate: createGenerationGate(),
    operationGate: createGenerationGate()
  }
}

function beginScmRefresh(state: SourceControlMachine): {
  state: SourceControlMachine
  token: number
} {
  assertPhase(state.phase, ['idle', 'refreshing', 'busy'] as const, 'refresh')
  const token = state.refreshGate.bump()
  return { state: { ...state, phase: state.phase === 'busy' ? 'busy' : 'refreshing' }, token }
}

function finishScmRefresh(state: SourceControlMachine, token: number): SourceControlMachine {
  if (!state.refreshGate.isCurrent(token)) return state
  if (state.phase !== 'refreshing') return state
  return { ...state, phase: 'idle' }
}

function beginScmBusy(state: SourceControlMachine): { state: SourceControlMachine; token: number } {
  assertPhase(state.phase, ['idle', 'refreshing', 'busy'] as const, 'operation')
  const token = state.operationGate.bump()
  return { state: { ...state, phase: 'busy' }, token }
}

function finishScmBusy(state: SourceControlMachine, token: number): SourceControlMachine {
  if (!state.operationGate.isCurrent(token)) return state
  if (state.phase !== 'busy') return state
  return { ...state, phase: 'idle' }
}

/** Git state and operations behind the Source Control view. */
export function useSourceControl(host: SidebarHost, toast: NotificationSink) {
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
  const [busy, setBusy] = createSignal(false)
  const [refreshing, setRefreshing] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  let commandMessage = ''
  let operationPending = false
  const [message, writeMessage] = createSignal('')
  function setMessage(value: string) {
    commandMessage = value
    writeMessage(value)
  }
  let scm: SourceControlMachine = initialSourceControl()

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
    const started = beginScmRefresh(scm)
    scm = started.state
    const token = started.token
    const git = host.git
    const owner = host.captureProjectOperation()
    if (!git || !owner) {
      setBranches(() => [])
      historyState.clear()
      scm = finishScmRefresh(scm, token)
      setRefreshing(() => false)
      return
    }
    setRefreshing(() => true)
    try {
      const next = await owner.run(() => host.refreshGitStatus())
      if (!scm.refreshGate.isCurrent(token) || !owner.isCurrent()) return
      if (!next?.supported) {
        setBranches(() => [])
        historyState.clear()
      } else if (options.metadata !== false) {
        const [nextBranches] = await owner.run(() =>
          Promise.all([git.branches().catch(() => []), loadHistory()])
        )
        if (!scm.refreshGate.isCurrent(token) || !owner.isCurrent()) return
        setBranches(() => nextBranches)
      }
      setError(() => null)
    } catch (err) {
      if (scm.refreshGate.isCurrent(token) && owner.isCurrent()) reportError(err)
    } finally {
      if (scm.refreshGate.isCurrent(token)) {
        scm = finishScmRefresh(scm, token)
        setRefreshing(() => false)
      }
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
    if (operationPending || !git || !owner) return false
    const started = beginScmBusy(scm)
    scm = started.state
    const token = started.token
    operationPending = true
    setBusy(true)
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
      if (!allowed || !owner.isCurrent() || !scm.operationGate.isCurrent(token)) return false
      await owner.run(() => refresh())
      if (options.worktreeChanged) await owner.run(() => host.worktreeChanged())
      if (!owner.isCurrent() || !scm.operationGate.isCurrent(token)) return false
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
      if (!owner.isCurrent() || !scm.operationGate.isCurrent(token)) {
        if (!isOperationRetired(err)) console.error('[salp] Retired Git operation failed', err)
        return false
      }
      reportError(err)
      // A failed continue/pull can still change the worktree and introduce the
      // next conflict. Publish that state while retaining the original error.
      await owner.run(() => refresh()).catch(() => undefined)
      if (options.worktreeChanged)
        await owner.run(() => host.worktreeChanged()).catch(() => undefined)
      if (!owner.isCurrent() || !scm.operationGate.isCurrent(token)) return false
      reportError(err)
      toast.add({
        title: 'Git operation failed',
        description: err instanceof Error ? err.message : String(err),
        color: 'error',
        icon: 'i-lucide-triangle-alert'
      })
      return false
    } finally {
      if (scm.operationGate.isCurrent(token)) {
        scm = finishScmBusy(scm, token)
        operationPending = false
        setBusy(false)
      }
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
    const text = commandMessage.trim()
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
    scm.operationGate.bump()
    operationPending = false
    historyState.clear()
    setBusy(false)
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
        const token = scm.refreshGate.generation
        try {
          const [nextBranches] = await owner.run(() =>
            Promise.all([git.branches().catch(() => []), loadHistory()])
          )
          if (scm.refreshGate.isCurrent(token) && owner.isCurrent()) setBranches(() => nextBranches)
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
      busy: operationPending,
      ...historyState.snapshot(),
      message: commandMessage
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
