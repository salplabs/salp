import { flush } from 'solid-js'
import { expect, vi } from 'vitest'

/** The studio opens by itself, before its longest wait would open it. */
export const opens = (loading: () => unknown) =>
  vi.waitFor(
    () => {
      flush()
      expect(loading()).toBeNull()
    },
    { timeout: 800 }
  )
