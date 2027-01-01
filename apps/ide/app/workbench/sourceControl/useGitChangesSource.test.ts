import type { GitFileStatus, GitStatus } from '@salplabs/ide-runtime/protocol'
import { gitFileStatus } from '../../../test/gitFileStatus'
import { describe, expect, it } from 'vitest'
import { gitFileState } from './useGitChangesSource'

const repository = {
  available: true,
  isRepository: true,
  supported: true
} as GitStatus

function entry(patch: Partial<GitFileStatus>): GitFileStatus {
  return gitFileStatus('BP/a.json', patch)
}

describe('gitFileState', () => {
  it('waits for status to load', () => {
    expect(gitFileState(null, undefined)).toBe('unknown')
  })

  it('hides markers outside a usable repository', () => {
    expect(gitFileState({ ...repository, isRepository: false }, undefined)).toBeNull()
    expect(gitFileState({ ...repository, available: false }, undefined)).toBeNull()
  })

  it('treats files without a status entry or only staged changes as clean', () => {
    expect(gitFileState(repository, undefined)).toBe('clean')
    expect(
      gitFileState(repository, entry({ indexStatus: 'M', worktreeStatus: ' ', unstaged: false }))
    ).toBe('clean')
  })

  it('hides markers for untracked and conflicted files', () => {
    expect(gitFileState(repository, entry({ untracked: true }))).toBeNull()
    expect(gitFileState(repository, entry({ conflict: true }))).toBeNull()
  })

  it('keys unstaged-only changes by HEAD, which then holds the index text', () => {
    const atHead = (head: string) => gitFileState({ ...repository, head }, entry({}), 1)
    expect(atHead('abc')).toBe(atHead('abc'))
    expect(atHead('abc')).not.toBe(atHead('def'))
  })

  it('rekeys partly staged files on every status refresh', () => {
    const staged = entry({ indexStatus: 'M', staged: true })
    expect(gitFileState(repository, staged, 1)).not.toBe(gitFileState(repository, staged, 2))
  })
})
