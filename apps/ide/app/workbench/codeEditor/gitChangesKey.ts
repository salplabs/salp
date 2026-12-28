import { createContext } from '@solidjs/signals'

/**
 * Where a file stands against the git index:
 * - `null`: no repository, or the file is untracked or a conflict, so no markers;
 * - `'unknown'`: status has not loaded yet; keep what is shown and wait;
 * - `'clean'`: the file on disk matches the index;
 * - any other string: an opaque key for a changed file that changes whenever its status does.
 */
export type GitFileState = string | null

/** Project git, reduced to what the change gutter needs. */
export type GitChangesSource = {
  /** Synchronous, from the last git status. */
  state(path: string): GitFileState
  /** The file's text in the git index, or null when it has none. */
  original(path: string): Promise<string | null>
  /** The file's text on disk; for a file git reports clean, the index text without a git call. */
  saved(path: string): Promise<string | null>
  /** Asks for a git status read that starts after this call, e.g. after a save changed the file. */
  refresh(): void
  /** Fires when git status refreshes; editors re-read `state` and refetch only if it changed. */
  subscribe(listener: () => void): () => void
}

/** Injection key only — keeps the editor out of the IDE shell graph. */
export const GitChangesKey = createContext<GitChangesSource | null>(null, 'salp-git-changes')
