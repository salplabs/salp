import { createRoot, createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { createExitPresence, prefersReducedMotion } from './motion'

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('owned motion', () => {
  it('respects the OS preference by default', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true }))
    )
    expect(prefersReducedMotion()).toBe(true)
  })
})

describe('createExitPresence', () => {
  it('stays present through the exit duration only after closing', () => {
    vi.useFakeTimers()
    try {
      const [open, setOpen] = createSignal(false)
      const present = createRoot(() => createExitPresence(open, 100))
      flush()
      expect(present()).toBe(false)
      setOpen(true)
      flush()
      expect(present()).toBe(true)
      setOpen(false)
      flush()
      expect(present()).toBe(true)
      vi.advanceTimersByTime(100)
      flush()
      expect(present()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
