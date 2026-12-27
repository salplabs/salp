import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { createTrailingDebouncer } from './resizeDebounce'

describe('resize debounce', () => {
  afterEach(() => vi.useRealTimers())

  it('coalesces notifications into one trailing callback', () => {
    vi.useFakeTimers()
    const callback = vi.fn()
    const debouncer = createTrailingDebouncer(callback, 100)

    debouncer.schedule()
    vi.advanceTimersByTime(50)
    debouncer.schedule()
    vi.advanceTimersByTime(99)
    expect(callback).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(callback).toHaveBeenCalledTimes(1)
  })

  it('cancels pending work during viewer disposal', () => {
    vi.useFakeTimers()
    const callback = vi.fn()
    const debouncer = createTrailingDebouncer(callback, 100)

    debouncer.schedule()
    debouncer.cancel()
    vi.advanceTimersByTime(200)
    expect(callback).not.toHaveBeenCalled()
  })
})
