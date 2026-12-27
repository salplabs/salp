import { cleanup, fireEvent, render } from '@solidjs/testing-library'
import { createRoot, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { ToastApiProvider, UiProvider, useOptionalToast, useToast, type ToastApi } from './provider'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** ui-sdk announces toasts through shared live regions; the visible toast is its slot. */
const toast = () => document.body.querySelector<HTMLElement>('[data-slot="toast"]')

function renderNotifications() {
  let api!: ToastApi
  function Consumer() {
    api = useToast()
    return (
      <button
        onClick={() => api.add({ title: 'Saved', description: 'Project saved', duration: 1000 })}
      >
        Save
      </button>
    )
  }
  const result = render(() => (
    <UiProvider>
      <Consumer />
    </UiProvider>
  ))
  flush()
  return { ...result, api }
}

describe('UiProvider notifications', () => {
  beforeEach(() => {
    document.documentElement.dataset.salpMotion = 'reduce'
  })
  afterEach(() => {
    delete document.documentElement.dataset.salpMotion
  })
  it('announces a success status and expires it after its configured duration', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const result = renderNotifications()
    fireEvent.click(result.getByRole('button', { name: 'Save' }))
    flush()
    expect(toast()?.textContent).toContain('SavedProject saved')
    vi.advanceTimersByTime(999)
    flush()
    expect(toast()).not.toBeNull()
    vi.advanceTimersByTime(1)
    flush()
    expect(toast()).toBeNull()
    // The shared live region empties seven seconds after its message.
    vi.advanceTimersByTime(7000)
    flush()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps persistent alerts until accessible dismissal and cancels dismissed timers', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const result = renderNotifications()
    result.api.add({
      title: 'Save failed',
      description: 'The folder is read only',
      tone: 'danger',
      duration: 0
    })
    flush()
    expect(toast()?.textContent).toContain('Save failed')
    expect(toast()?.dataset.type).toBe('error')
    vi.advanceTimersByTime(10000)
    flush()
    expect(toast()).not.toBeNull()
    fireEvent.click(result.getByRole('button', { name: 'Dismiss Save failed' }))
    flush()
    expect(toast()).toBeNull()
    const scheduled = vi.spyOn(globalThis, 'setTimeout')
    const cleared = vi.spyOn(globalThis, 'clearTimeout')
    result.api.add({ title: 'Timed notification', duration: 4071 })
    flush()
    const expiryIndex = scheduled.mock.calls.findIndex(([, delay]) => delay === 4071)
    expect(expiryIndex).toBeGreaterThanOrEqual(0)
    const expiry = scheduled.mock.results[expiryIndex]!.value
    fireEvent.click(result.getByRole('button', { name: 'Dismiss Timed notification' }))
    flush()
    expect(cleared).toHaveBeenCalledWith(expiry)
  })

  it('pauses expiry for pointer and keyboard interaction and resumes the remaining time', () => {
    vi.useFakeTimers()
    const result = renderNotifications()
    result.api.add({ title: 'Review this', duration: 1000 })
    flush()
    const notification = toast()!
    vi.advanceTimersByTime(400)
    fireEvent.pointerEnter(notification)
    fireEvent.focusIn(result.getByRole('button', { name: 'Dismiss Review this' }))
    vi.advanceTimersByTime(2000)
    flush()
    expect(toast()).not.toBeNull()
    fireEvent.pointerLeave(notification)
    vi.advanceTimersByTime(2000)
    flush()
    expect(toast()).not.toBeNull()
    fireEvent.focusOut(notification, { relatedTarget: document.body })
    vi.advanceTimersByTime(599)
    flush()
    expect(toast()).not.toBeNull()
    vi.advanceTimersByTime(1)
    flush()
    expect(toast()).toBeNull()
  })

  it('clears owned timers on disposal and makes a retained host API inert', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const result = renderNotifications()
    const scheduled = vi.spyOn(globalThis, 'setTimeout')
    const cleared = vi.spyOn(globalThis, 'clearTimeout')
    result.api.add({ title: 'One', duration: 1017 })
    result.api.add({ title: 'Two', duration: 2027 })
    flush()
    const expiryTimers = scheduled.mock.calls.flatMap(([, delay], index) =>
      delay === 1017 || delay === 2027 ? [scheduled.mock.results[index]!.value] : []
    )
    expect(expiryTimers).toHaveLength(2)
    result.unmount()
    for (const timer of expiryTimers) expect(cleared).toHaveBeenCalledWith(timer)
    const expiryCount = () =>
      scheduled.mock.calls.filter(([, delay]) => delay === 1017 || delay === 2027).length
    result.api.add({ title: 'Disposed extension callback', duration: 1017 })
    expect(expiryCount()).toBe(2)
  })
})

it('provides an explicit optional notification boundary without masking a missing required host', () => {
  createRoot(dispose => {
    try {
      expect(useOptionalToast()).toBeNull()
      expect(() => useToast()).toThrow('useToast requires UiProvider')
    } finally {
      dispose()
    }
  })
})

it('injects a canonical notification API without creating another queue or timer owner', () => {
  const api: ToastApi = { add: vi.fn(() => 7), dismiss: vi.fn() }
  function Consumer() {
    const current = useToast()
    return <button onClick={() => current.add({ title: 'Saved' })}>Notify</button>
  }
  const view = render(() => (
    <ToastApiProvider api={api}>
      <Consumer />
    </ToastApiProvider>
  ))
  fireEvent.click(view.getByRole('button', { name: 'Notify' }))
  expect(api.add).toHaveBeenCalledExactlyOnceWith({ title: 'Saved' })
  expect(view.queryByRole('complementary', { name: 'Notifications' })).toBeNull()
})
