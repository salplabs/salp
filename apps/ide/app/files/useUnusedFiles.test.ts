import { createEffect, createRoot, createSignal, flush } from '@solidjs/signals'
import type { UnusedFile } from '@salplabs/ide-runtime/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useUnusedFiles } from './useUnusedFiles'

const unused = (path: string, reason = 'No file in the project references it.'): UnusedFile[] => [
  { path, kind: 'texture', reason }
]

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('refreshes after the index settles, drops stale answers and clears when disabled', async () => {
  const [enabled, setEnabled] = createSignal(true)
  const [project, setProject] = createSignal('first')
  const [revision, setRevision] = createSignal(0)
  const answers: Array<(value: readonly UnusedFile[] | null) => void> = []
  const request = vi.fn(
    () => new Promise<readonly UnusedFile[] | null>(resolve => answers.push(resolve))
  )
  const { files, dispose } = createRoot(dispose => ({
    files: useUnusedFiles({ enabled, visible: () => true, project, revision, request }),
    dispose
  }))
  flush()
  expect(request).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(300)
  expect(request).toHaveBeenCalledTimes(1)

  // A newer revision supersedes the pending answer.
  setRevision(1)
  flush()
  answers[0]!(unused('RP/textures/old.png', 'stale'))
  await vi.advanceTimersByTimeAsync(300)
  expect(files().size).toBe(0)
  answers[1]!(unused('RP/textures/orphan.png'))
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
  answers[3]!(unused('RP/textures/orphan.png'))
  await vi.advanceTimersByTimeAsync(0)
  expect(files().size).toBe(1)

  setEnabled(false)
  flush()
  expect(files().size).toBe(0)
  dispose()
})

it('publishes nothing when typing leaves the same files unused', async () => {
  const [revision, setRevision] = createSignal(0)
  let answer = unused('RP/textures/orphan.png')
  const request = vi.fn(async () => structuredClone(answer))
  let published = 0
  const { files, dispose } = createRoot(dispose => {
    const files = useUnusedFiles({
      enabled: () => true,
      visible: () => true,
      project: () => 'project',
      revision,
      request
    })
    createEffect(files, () => void published++)
    return { files, dispose }
  })
  const type = async () => {
    setRevision(count => count + 1)
    flush()
    await vi.advanceTimersByTimeAsync(300)
    flush()
  }
  await type()
  const before = published
  for (let key = 0; key < 3; key++) await type()
  expect(request).toHaveBeenCalledTimes(4)
  expect(published).toBe(before)

  answer = unused('RP/textures/orphan.png', 'Another reason.')
  await type()
  expect(published).toBe(before + 1)
  expect(files().get('RP/textures/orphan.png')).toBe('Another reason.')
  dispose()
})

it('waits for the explorer to show and asks once for the latest unseen revision', async () => {
  const [visible, show] = createSignal(false)
  const [revision, change] = createSignal(0)
  const request = vi.fn(async () => unused('orphan.png'))
  const options = { visible, revision, request, project: () => 'project', enabled: () => true }
  const dispose = createRoot(dispose => {
    useUnusedFiles(options)
    return dispose
  })
  const settle = async () => {
    flush()
    await vi.advanceTimersByTimeAsync(300)
  }
  try {
    await settle()
    expect(request).not.toHaveBeenCalled()
    show(true)
    await settle()
    show(false)
    await settle()
    show(true)
    await settle()
    expect(request).toHaveBeenCalledOnce()
    change(1)
    flush()
    show(false)
    await settle()
    change(2)
    await settle()
    expect(request).toHaveBeenCalledOnce()
    show(true)
    await settle()
    expect(request).toHaveBeenCalledTimes(2)
  } finally {
    dispose()
  }
})
