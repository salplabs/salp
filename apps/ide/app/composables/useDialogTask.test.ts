import { describe, expect, it, vi } from 'vitest'
import { useDialogTask } from './useDialogTask'

describe('dialog submission', () => {
  it('rejects duplicate submissions, releases pending state, and retains failure messages', async () => {
    const notify = vi.fn()
    const task = useDialogTask(notify)
    let finish!: () => void
    const active = task.run(
      () =>
        new Promise<void>(resolve => {
          finish = resolve
        })
    )
    const duplicate = vi.fn()
    expect(await task.run(duplicate)).toBe(false)
    expect(duplicate).not.toHaveBeenCalled()
    expect(task.pending()).toBe(true)
    finish()
    expect(await active).toBe(true)
    expect(task.pending()).toBe(false)
    expect(
      await task.run(() => {
        throw new Error('Write failed')
      })
    ).toBe(false)
    expect(task.error()).toBe('Write failed')
    expect(notify).toHaveBeenCalledWith('Write failed')
    expect(await task.run(() => {})).toBe(true)
    expect(task.error()).toBeNull()
  })
})
