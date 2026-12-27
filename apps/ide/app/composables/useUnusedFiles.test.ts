import { createRoot, createSignal, flush } from '@solidjs/signals'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useUnusedFiles } from './useUnusedFiles'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('refreshes after the index settles, drops stale answers and clears when disabled', async () => {
  const [enabled, setEnabled] = createSignal(true)
  const [project, setProject] = createSignal('first')
  const [revision, setRevision] = createSignal(0)
  const answers: Array<(value: ReadonlyMap<string, string> | null) => void> = []
  const request = vi.fn(
    () => new Promise<ReadonlyMap<string, string> | null>(resolve => answers.push(resolve))
  )
  const { files, dispose } = createRoot(dispose => ({
    files: useUnusedFiles({ enabled, project, revision, request }),
    dispose
  }))
  flush()
  expect(request).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(300)
  expect(request).toHaveBeenCalledTimes(1)

  // A newer revision supersedes the pending answer.
  setRevision(1)
  flush()
  answers[0]!(new Map([['RP/textures/old.png', 'stale']]))
  await vi.advanceTimersByTimeAsync(300)
  expect(files().size).toBe(0)
  answers[1]!(new Map([['RP/textures/orphan.png', 'No file in the project references it.']]))
  await vi.advanceTimersByTimeAsync(0)
  expect([...files().keys()]).toEqual(['RP/textures/orphan.png'])

  // An unavailable index keeps the last answer.
  setRevision(2)
  flush()
  await vi.advanceTimersByTimeAsync(300)
  answers[2]!(null)
  await vi.advanceTimersByTimeAsync(0)
  expect(files().size).toBe(1)

  // Another project's hints never carry over, even before its index answers.
  setProject('second')
  flush()
  expect(files().size).toBe(0)
  await vi.advanceTimersByTimeAsync(300)
  answers[3]!(new Map([['RP/textures/orphan.png', 'No file in the project references it.']]))
  await vi.advanceTimersByTimeAsync(0)
  expect(files().size).toBe(1)

  setEnabled(false)
  flush()
  expect(files().size).toBe(0)
  dispose()
})
