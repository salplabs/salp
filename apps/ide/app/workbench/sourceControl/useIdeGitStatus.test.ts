import { createRoot, flush } from '@solidjs/signals'
import type { GitStatus } from '@salplabs/ide-runtime/protocol'
import { expect, it } from 'vitest'
import { useIdeGitStatus } from './useIdeGitStatus'

async function settle() {
  for (let tick = 0; tick < 10; tick++) {
    flush()
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}

it('queues one more status read for fresh callers while a read is in flight', async () => {
  const reads: PromiseWithResolvers<GitStatus>[] = []
  const project = {
    id: 'p',
    git: {
      status() {
        const read = Promise.withResolvers<GitStatus>()
        reads.push(read)
        return read.promise
      }
    }
  }
  const { refreshGitStatus, gitStatus, dispose } = createRoot(dispose => ({
    ...useIdeGitStatus({
      project: () => project,
      projectNow: () => project,
      panelVisible: () => false
    }),
    dispose
  }))
  flush()
  const first = refreshGitStatus()
  const joined = refreshGitStatus()
  const fresh = refreshGitStatus({ fresh: true })
  const alsoFresh = refreshGitStatus({ fresh: true })
  flush()
  expect(reads).toHaveLength(1)
  expect(joined).toBe(first)
  expect(alsoFresh).toBe(fresh)

  // Every read answers with its own number, so results show which read they came from.
  const answer = async () => {
    for (let tick = 0; tick < 10; tick++) {
      reads.forEach((read, index) => read.resolve({ head: String(index) } as GitStatus))
      await settle()
    }
  }
  const before = (await Promise.all([answer(), first]))[1]
  expect(before?.head).toBe('0')
  const after = (await Promise.all([answer(), fresh]))[1]
  // The fresh read started only after the in-flight one had answered.
  expect(Number(after?.head)).toBeGreaterThan(0)
  expect(gitStatus()).toBe(after)
  dispose()
})

it('never runs a queued status read against a replacement project', async () => {
  const pending = Promise.withResolvers<GitStatus>()
  let reads = 0
  let project = { id: 'first', git: { status: () => pending.promise } }
  const { refreshGitStatus, dispose } = createRoot(dispose => ({
    ...useIdeGitStatus({
      project: () => project,
      projectNow: () => project,
      panelVisible: () => false
    }),
    dispose
  }))
  try {
    const first = refreshGitStatus()
    flush()
    const queued = refreshGitStatus({ fresh: true })
    project = {
      id: 'second',
      git: {
        status: async () => {
          reads++
          return { head: 'second' } as GitStatus
        }
      }
    }
    pending.resolve({ head: 'first' } as GitStatus)
    await Promise.all([first, queued])
    expect(reads).toBe(0)
    expect(await queued).toBeNull()
  } finally {
    dispose()
  }
})

it('settles a read when the project closes before Git starts', async () => {
  let reads = 0
  const opened = {
    id: 'first',
    git: {
      status: async () => {
        reads++
        return { head: 'old' } as GitStatus
      }
    }
  }
  let project: typeof opened | null = opened
  const { refreshGitStatus, dispose } = createRoot(dispose => ({
    ...useIdeGitStatus({
      project: () => project,
      projectNow: () => project,
      panelVisible: () => false
    }),
    dispose
  }))
  try {
    let result: GitStatus | null | undefined
    const read = refreshGitStatus().then(
      value => {
        result = value
      },
      () => {}
    )
    project = null
    await settle()
    expect(reads).toBe(0)
    expect(result).toBeNull()
    await read
  } finally {
    dispose()
  }
})
