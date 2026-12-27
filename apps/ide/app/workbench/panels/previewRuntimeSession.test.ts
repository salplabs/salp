import { describe, expect, it } from 'vitest'
import { createAsyncGeneration } from './previewRuntimeSession'

describe('AsyncGeneration', () => {
  it('invalidates stale async work without owning a runtime', () => {
    const lifecycle = createAsyncGeneration()
    const first = lifecycle.begin()
    expect(lifecycle.isCurrent(first)).toBe(true)
    const second = lifecycle.begin()
    expect(lifecycle.isCurrent(first)).toBe(false)
    expect(lifecycle.isCurrent(second)).toBe(true)
    lifecycle.invalidate()
    expect(lifecycle.isCurrent(second)).toBe(false)
  })
})
