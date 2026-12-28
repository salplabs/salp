import { createEffect, untrack, type Accessor } from '@solidjs/signals'
import type { GitFileStatus, GitStatus } from '@salpland/ide-runtime/protocol'
import type { GitChangesSource, GitFileState } from '~/workbench/codeEditor/gitChangesKey'

type ProjectWithGit =
  | {
      fs: { readText(path: string): Promise<string> }
      git?: { indexText(path: string): Promise<string | null> } | null
    }
  | null
  | undefined

/**
 * Status → gutter state. Only files with unstaged changes ever need the index
 * text, and the key changes whenever that text can have changed: with nothing
 * staged the index holds HEAD's version, so HEAD identifies it; with staged
 * changes too, every status refresh may have moved it.
 */
export function gitFileState(
  status: GitStatus | null,
  entry: GitFileStatus | undefined,
  revision = 0
): GitFileState {
  if (!status) return 'unknown'
  if (!status.available || !status.isRepository || !status.supported) return null
  if (!entry) return 'clean'
  if (entry.untracked || entry.conflict || entry.directory) return null
  // Staged-only: the working tree already equals the index.
  if (!entry.unstaged) return 'clean'
  const codes = `${entry.indexStatus}${entry.worktreeStatus}`
  return entry.staged ? `${codes}#${revision}` : `${codes}@${status.head ?? ''}`
}

/**
 * Serves the editors' change gutters from the status the IDE already polls.
 * Status is read synchronously; one `git show :path` runs only for files git reports as
 * changed, once per status change, never per keystroke.
 */
export function useGitChangesSource(options: {
  project: Accessor<ProjectWithGit>
  gitStatus: Accessor<GitStatus | null>
  gitStatusByPath: Accessor<Record<string, GitFileStatus>>
  /** Reads status; `fresh` waits for a read that starts after the call. */
  refresh: (fresh: boolean) => Promise<unknown>
}): GitChangesSource {
  const listeners = new Set<() => void>()
  let requested = false
  let revision = 0
  createEffect(options.gitStatus, status => {
    revision++
    if (status) requested = false
    for (const listener of [...listeners]) listener()
  })
  return {
    state(path) {
      if (!untrack(options.project)?.git) return null
      const status = untrack(options.gitStatus)
      // Loads status when the first editor asks before any panel did; a failed
      // load lets the next editor ask again.
      if (!status && !requested) {
        requested = true
        void options.refresh(false).then(
          () => {},
          () => {
            requested = false
          }
        )
      }
      return gitFileState(status, untrack(options.gitStatusByPath)[path], revision)
    },
    async original(path) {
      const git = untrack(options.project)?.git
      return git ? git.indexText(path) : null
    },
    async saved(path) {
      const project = untrack(options.project)
      return project ? project.fs.readText(path) : null
    },
    refresh() {
      void options.refresh(true).catch(() => {})
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}
