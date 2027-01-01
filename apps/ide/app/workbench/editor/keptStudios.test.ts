// @vitest-environment jsdom
import { createRoot, createSignal, flush, untrack } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { createKeptStudios } from './keptStudios'

it.each([
  { title: 'a studio that turns out too large', keep: true },
  { title: 'a studio that is not kept', keep: false }
])('closes $title once it has loaded while hidden', async ({ keep }) => {
  const studios = createKeptStudios(100)
  studios.hide(1, () => {})
  const [isConnected, setConnected] = createSignal(false)
  const close = vi.fn()
  const dispose = createRoot(dispose => {
    studios.track({
      isShown: () => false,
      isConnected,
      handleNow: () => (untrack(isConnected) ? { heldBytes: () => 1_000 } : null),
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
