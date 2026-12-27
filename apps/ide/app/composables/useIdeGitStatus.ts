import {
  createEffect,
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  until,
  untrack,
  type Accessor
} from '@solidjs/signals'
import type { GitFileStatus, GitStatus } from '@salpland/ide-runtime/protocol'

type ProjectWithGit =
  | { id: string; git?: { status(): Promise<GitStatus> } | null }
  | null
  | undefined
const GIT_STATUS_REFRESH_MS = 60_000

/** The active project owns one async status graph and its visible-panel polling. */
export function useIdeGitStatus(options: {
  project: Accessor<ProjectWithGit>
  currentProject?: () => ProjectWithGit
  panelVisible: Accessor<boolean>
}) {
  const owner = getOwner()
  const currentProject = () =>
    options.currentProject ? options.currentProject() : untrack(options.project)
  const [gitStatus, publish] = createSignal<GitStatus | null>(null)
  type Request = { project: NonNullable<ProjectWithGit>; abort: AbortController }
  const [requested, request] = createSignal<Request | null>(null)
  const result = createMemo(
    () => {
      const input = requested()
      if (!input || input.abort.signal.aborted || input.project !== currentProject()) return null
      onCleanup(() => input.abort.abort())
      return input.project.git!.status().then(value => ({ input, value }))
    },
    { loadingValue: null }
  )
  let active = true
  let timer: ReturnType<typeof setInterval> | undefined
  let admitted: { input: Request; promise: Promise<GitStatus | null> } | undefined
  const gitStatusByPath = createMemo<Record<string, GitFileStatus>>(() =>
    Object.fromEntries((gitStatus()?.entries ?? []).map(entry => [entry.path, entry]))
  )
  const onGitStatusChange = (next: GitStatus | null) => runWithOwner(null, () => publish(next))
  let queued: Promise<GitStatus | null> | undefined
  /**
   * Joins a read already in flight. `fresh` callers changed the worktree after
   * that read may have started (a save, a reload), so they get one more read
   * queued behind it, shared by every fresh caller meanwhile.
   */
  function refreshGitStatus(options: { fresh?: boolean } = {}): Promise<GitStatus | null> {
    const project = currentProject()
    if (!active || !project?.git) {
      admitted?.input.abort.abort()
      admitted = undefined
      onGitStatusChange(null)
      return Promise.resolve(null)
    }
    if (admitted?.input.project === project) {
      if (!options.fresh) return admitted.promise
      const again = () => {
        queued = undefined
        return refreshGitStatus()
      }
      return (queued ??= admitted.promise.then(again, again))
    }
    admitted?.input.abort.abort()
    const input: Request = { project, abort: new AbortController() }
    runWithOwner(null, () => request(input))
    const promise = runWithOwner(owner, () =>
      until(
        () => {
          const next = result()
          return next?.input === input ? next : undefined
        },
        { signal: input.abort.signal }
      )
    )
      .then(next => {
        if (active && currentProject() === project) onGitStatusChange(next.value)
        return next.value
      })
      .finally(() => {
        if (admitted?.input === input) admitted = undefined
      })
    admitted = { input, promise }
    return promise
  }
  const refreshGitStatusQuietly = (options?: { fresh?: boolean }) =>
    refreshGitStatus(options).then(
      () => {},
      () => {}
    )
  function stopGitStatusPolling() {
    if (timer) clearInterval(timer)
    timer = undefined
  }
  createEffect(
    () => ({ visible: options.panelVisible(), project: options.project() }),
    ({ visible }) => {
      stopGitStatusPolling()
      if (visible) {
        void refreshGitStatusQuietly()
        timer = setInterval(refreshGitStatusQuietly, GIT_STATUS_REFRESH_MS)
      }
    }
  )
  onCleanup(() => {
    active = false
    admitted?.input.abort.abort()
    stopGitStatusPolling()
  })
  return {
    gitStatus,
    gitStatusByPath,
    onGitStatusChange,
    refreshGitStatus,
    refreshGitStatusQuietly,
    refreshGitStatusOnWindowFocus: () => {
      void refreshGitStatusQuietly()
    },
    refreshGitStatusOnVisibilityChange: () => {
      if (document.visibilityState === 'visible') void refreshGitStatusQuietly()
    },
    stopGitStatusPolling
  }
}
