import { createLifetime } from '~/runtime/owner'

import { render, fireEvent } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNativeUpdater } from '~/composables/useNativeUpdate'
import { createTaskProgress } from '~/shared/taskProgress'
import { createToastQueue } from '~/composables/useToast'
import { useNativeNotifications } from './notificationBridge'
import { NativeNotifications } from '../notifications/NativeNotifications'

const cleanups: Array<() => void> = []
/** ui-sdk announces toasts through shared live regions; the visible toast is its slot. */
async function settled() {
  flush()
  await Promise.resolve()
  flush()
}
const toasts = () => [...document.body.querySelectorAll<HTMLElement>('[data-slot="toast"]')]
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  vi.useRealTimers()
})
function fixture() {
  const queue = createToastQueue()
  const remove = vi.spyOn(queue, 'remove')
  const scope = createLifetime()
  const model = scope.run(() => useNativeNotifications(queue, vi.fn()))!
  const view = render(() => <NativeNotifications model={model} />)
  cleanups.push(
    () => scope.dispose(),
    () => view.unmount()
  )
  flush()
  return { queue, model, view, scope, remove }
}
describe('one canonical notification queue with native presentation', () => {
  it('keeps a failed restart available for retry through the notification action', async () => {
    const f = fixture()
    const update = {
      version: '0.2.0',
      currentVersion: '0.1.0',
      channel: 'stable' as const,
      notes: null,
      downgrade: false
    }
    const install = vi.fn(async () => {
      throw new Error('Installer unavailable')
    })
    const prepareRestart = vi.fn(async () => true)
    const updater = createNativeUpdater({
      check: async () => update,
      checkVersion: async () => update,
      download: async () => {},
      prepareRestart,
      install,
      toast: f.queue,
      tasks: createTaskProgress({ intervalMs: 0 })
    })
    await updater.check('stable')
    await updater.download()
    await settled()
    const restart = screen.getByRole('button', { name: 'Restart' })
    fireEvent.click(restart)
    fireEvent.click(restart)
    expect(prepareRestart).toHaveBeenCalledTimes(1)
    await settled()
    await settled()
    expect(install).toHaveBeenCalledOnce()
    expect(f.queue.snapshot()[0]?.title).toBe('Could not install the update')
    const retry = screen.getByRole('button', { name: 'Retry' })
    fireEvent.click(retry)
    fireEvent.click(retry)
    expect(prepareRestart).toHaveBeenCalledTimes(2)
    await settled()
    await settled()
    expect(install).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('keeps updated notifications paused until both pointer and focus leave', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.queue.add({ id: 'save', title: 'Saving', duration: 1000 })
    await settled()
    const item = toasts()[0]!
    fireEvent.pointerEnter(item)
    fireEvent.focusIn(item)
    f.queue.update('save', { description: 'Saved' })
    await settled()
    vi.advanceTimersByTime(1100)
    expect(f.remove).not.toHaveBeenCalled()
    fireEvent.pointerLeave(item)
    vi.advanceTimersByTime(1100)
    expect(f.remove).not.toHaveBeenCalled()
    fireEvent.focusOut(item)
    vi.advanceTimersByTime(1000)
    expect(f.remove).toHaveBeenCalledExactlyOnceWith('save')
  })

  it('pauses timeout during pointer/focus interaction and disposes its timers', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.queue.add({ id: 'save', title: 'Saved', duration: 1000 })
    await settled()
    const item = toasts()[0]!
    vi.advanceTimersByTime(300)
    fireEvent.pointerEnter(item)
    vi.advanceTimersByTime(1000)
    expect(f.remove).not.toHaveBeenCalled()
    fireEvent.pointerLeave(item)
    vi.advanceTimersByTime(699)
    expect(f.remove).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    flush()
    expect(f.remove).toHaveBeenCalledExactlyOnceWith('save')
    f.queue.add({ id: 'retired', title: 'Retired', duration: 10 })
    f.scope.dispose()
    vi.advanceTimersByTime(1000)
    expect(f.remove).toHaveBeenCalledOnce()
  })
  it('keeps updated toast/action DOM stable, rejects old labels and dispatches once before closing', async () => {
    const f = fixture()
    const restart = vi.fn()
    f.queue.add({
      id: 'language',
      title: 'Language server stopped',
      duration: 0,
      actions: [{ label: 'Restart', onClick: restart }]
    })
    await settled()
    const item = toasts()[0]!
    const button = screen.getByRole('button', { name: 'Restart' })
    f.queue.update('language', { description: 'Updated detail' })
    await settled()
    expect(toasts()).toEqual([item])
    expect(item.textContent).toContain('Updated detail')
    expect(screen.getByRole('button', { name: 'Restart' })).toBe(button)
    f.model.commands.action('language', '0:Stale')
    expect(restart).not.toHaveBeenCalled()
    fireEvent.click(button)
    f.model.commands.action('language', '0:Restart')
    expect(restart).toHaveBeenCalledOnce()
    flush()
    expect(restart).toHaveBeenCalledOnce()
    expect(f.remove).toHaveBeenCalledExactlyOnceWith('language')
    f.model.commands.action('language', '0:Restart')
    expect(restart).toHaveBeenCalledOnce()
  })
  it('routes native toast API writes through the same canonical queue and preserves semantic tone', async () => {
    const f = fixture()
    const id = f.model.commands.add({
      title: 'Native editor error',
      description: 'Try again',
      tone: 'danger',
      duration: 0
    })
    await settled()
    expect(f.queue.toasts()).toHaveLength(1)
    expect(f.queue.toasts()[0]?.color).toBe('error')
    expect(toasts().map(toast => toast.dataset.type)).toEqual(['error'])
    f.model.commands.dismiss(id)
    await vi.waitFor(() => expect(toasts()).toEqual([]))
  })
})

it('can dismiss a just-added native notification before UI publication', () => {
  const f = fixture()
  const id = f.model.commands.add({ title: 'Already handled', duration: 0 })
  f.model.commands.dismiss(id)
  expect(f.queue.snapshot()).toEqual([])
  flush()
  expect(toasts()).toEqual([])
})
