import { flush } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { createTaskProgress } from './taskProgress'

it('keeps concurrent tasks independent, preserves failures and rejects late updates', () => {
  const progress = createTaskProgress({ intervalMs: 0 })
  const first = progress.start({ label: 'Import', icon: 'download', completed: 0, total: 20 })
  const second = progress.start({ label: 'Build', icon: 'hammer' })
  first.update({ completed: 10, detail: 'Writing files' })
  flush()
  expect(progress.tasks()[0]).toMatchObject({ completed: 10, detail: 'Writing files' })
  first.finish()
  first.update({ completed: 12 })
  flush()
  expect(progress.tasks().map(task => task.label)).toEqual(['Build'])
  second.fail(new Error('Compiler failed'))
  second.finish()
  second.update({ label: 'stale' })
  flush()
  expect(progress.tasks()[0]).toMatchObject({ label: 'Build', error: 'Compiler failed' })
  progress.dismiss(progress.tasks()[0]!.id)
  flush()
  expect(progress.tasks()).toEqual([])
})

it('coalesces 10,000 hot-path updates without changing published snapshots and flushes failures immediately', () => {
  vi.useFakeTimers()
  const progress = createTaskProgress()
  const task = progress.start({ label: 'Import', icon: 'download', completed: 0, total: 10000 })
  flush()
  const before = progress.tasks()
  try {
    for (let completed = 1; completed <= 10000; completed++) task.update({ completed })
    flush()
    expect(progress.tasks()).toBe(before)
    expect(before[0]?.completed).toBe(0)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(50)
    flush()
    expect(progress.tasks()[0]?.completed).toBe(10000)
    task.update({ detail: 'Publishing' })
    task.fail('Publication failed')
    flush()
    expect(progress.tasks()[0]).toMatchObject({
      detail: 'Publishing',
      error: 'Publication failed',
      completed: 10000
    })
    expect(vi.getTimerCount()).toBe(0)
    expect(before[0]?.completed).toBe(0)
  } finally {
    task.finish()
    vi.useRealTimers()
  }
})
