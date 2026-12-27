import { render, fireEvent } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { taskProgress } from '~/shared/taskProgress'
import { TaskProgress } from './TaskProgress'

it('expands the footer indicator into a morph panel with all tasks and exact progress', async () => {
  const first = taskProgress.start({
    label: 'Import vanilla files',
    icon: 'download',
    detail: 'Writing 5 of 20 files',
    completed: 5,
    total: 20
  })
  const second = taskProgress.start({
    label: 'Salp check',
    icon: 'check',
    detail: 'Checking project'
  })
  const view = render(() => <TaskProgress />)
  try {
    flush()
    const trigger = await screen.findByRole('button', {
      name: /Import vanilla files.*Writing 5 of 20 files/
    })
    expect(trigger.getAttribute('aria-label')).toContain('Salp check')
    fireEvent.click(trigger)
    await waitFor(() => {
      flush()
      expect(document.querySelector('[data-morph-surface]')).toBeTruthy()
    })
    expect(await screen.findByText('Import vanilla files')).toBeTruthy()
    expect(screen.getByText('Salp check')).toBeTruthy()
    expect(
      (await screen.findByRole('progressbar', { name: 'Import vanilla files' })).getAttribute(
        'aria-valuenow'
      )
    ).toBe('5')
    first.update({ completed: 15, detail: 'Writing 15 of 20 files' })
    flush()
    await waitFor(() => {
      flush()
      expect(
        screen
          .getByRole('progressbar', { name: 'Import vanilla files' })
          .getAttribute('aria-valuenow')
      ).toBe('15')
    })
    second.fail('Check failed')
    flush()
    expect(screen.getByRole('alert').textContent).toBe('Check failed')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss Salp check' }))
    flush()
    expect(screen.queryByText('Salp check')).toBeNull()
    first.finish()
    flush()
    expect(screen.getByText('All tasks finished.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Minimize tasks' }))
    await waitFor(() => {
      flush()
      expect(document.querySelector('[data-morph-surface]')).toBeNull()
    })
  } finally {
    first.finish()
    second.finish()
    view.unmount()
  }
})

it('keeps quick tasks quiet, shows long tasks after 300ms and exposes failures immediately', async () => {
  vi.useFakeTimers()
  const view = render(() => <TaskProgress />)
  const quick = taskProgress.start({ label: 'Quick copy', icon: 'copy' })
  try {
    flush()
    expect(screen.queryByRole('button', { name: /Quick copy/ })).toBeNull()
    quick.finish()
    flush()
    await vi.advanceTimersByTimeAsync(400)
    flush()
    expect(screen.queryByRole('button', { name: /Quick copy/ })).toBeNull()
    const slow = taskProgress.start({ label: 'Long copy', icon: 'copy', completed: 0, total: 10 })
    flush()
    await vi.advanceTimersByTimeAsync(299)
    slow.update({ completed: 1 })
    flush()
    expect(screen.queryByRole('button', { name: /Long copy/ })).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    flush()
    expect(screen.getByRole('button', { name: /Long copy/ })).toBeTruthy()
    slow.finish()
    flush()
    const failed = taskProgress.start({ label: 'Failed copy', icon: 'copy' })
    failed.fail('No space')
    flush()
    // No 300ms delay; the pill only needs its first frame to appear.
    await vi.advanceTimersByTimeAsync(16)
    flush()
    expect(screen.getByRole('button', { name: /Failed copy/ })).toBeTruthy()
    for (const task of taskProgress.tasks()) if (task.error) taskProgress.dismiss(task.id)
  } finally {
    quick.finish()
    view.unmount()
    vi.useRealTimers()
  }
})
