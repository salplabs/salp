// @vitest-environment jsdom
import { createRoot, createSignal, flush, untrack } from 'solid-js'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createKeptStudios } from './keptStudios'

it('asks a studio that could not save again when another one is hidden', async () => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const studios = createKeptStudios()
  let canSave = false
  let isDirty = true
  const close = vi.fn()
  const dispose = createRoot(dispose => {
    studios.track({
      isShown: () => false,
      isConnected: () => true,
      handleNow: () => ({
        hasPendingEdits: () => isDirty,
        async flush() {
          if (!canSave) throw new Error('disk full')
          isDirty = false
        }
      }),
      keep: () => false,
      close
    })
    return dispose
  })
  flush()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(close).not.toHaveBeenCalled()
  canSave = true
  const stop = createRoot(dispose => {
    studios.track({
      isShown: () => false,
      isConnected: () => true,
      handleNow: () => ({}),
      keep: () => true,
      close() {}
    })
    return dispose
  })
  flush()
  stop()
  await vi.advanceTimersByTimeAsync(0)
  expect(close).toHaveBeenCalledOnce()
  dispose()
})

it.each([
  { title: 'a studio that turns out too large', keep: true },
  { title: 'a studio that is not kept', keep: false }
])('closes $title once it has loaded while hidden', async ({ keep }) => {
  const studios = createKeptStudios(100)
  const [isConnected, setConnected] = createSignal(false)
  const close = vi.fn()
  const dispose = createRoot(dispose => {
    studios.track({
      isShown: () => false,
      isConnected,
      handleNow: () => (untrack(isConnected) ? { park: () => 1_000 } : null),
      keep: () => keep,
      close
    })
    return dispose
  })
  flush()
  await Promise.resolve()
  expect(close).not.toHaveBeenCalled()
  setConnected(true)
  flush()
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
  dispose()
})
