import type { GitFileStatus } from '@salpland/ide-runtime/protocol'

export function gitFileStatus(path: string, patch: Partial<GitFileStatus> = {}): GitFileStatus {
  return {
    path,
    originalPath: null,
    directory: false,
    indexStatus: ' ',
    worktreeStatus: 'M',
    staged: false,
    unstaged: true,
    conflict: false,
    untracked: false,
    ...patch
  }
}
