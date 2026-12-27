import { describe, expect, it, vi } from 'vitest'
import { createObjectUrlCache } from './objectUrlCache'

function fakeUrls() {
  let next = 0
  return {
    createObjectURL: vi.fn(() => `blob:${++next}`),
    revokeObjectURL: vi.fn()
  }
}

describe('createObjectUrlCache', () => {
  it('reuses one URL per byte array', () => {
    const api = fakeUrls()
    const cache = createObjectUrlCache(4, api)
    const bytes = new Uint8Array([1])
    expect(cache.url(bytes)).toBe(cache.url(bytes))
    expect(api.createObjectURL).toHaveBeenCalledTimes(1)
  })

  it('revokes the least recently used URL past its limit', () => {
    const api = fakeUrls()
    const cache = createObjectUrlCache(2, api)
    const [a, b, c] = [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])]
    const first = cache.url(a)
    cache.url(b)
    // Using `a` again makes `b` the oldest.
    cache.url(a)
    cache.url(c)
    expect(api.revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(api.revokeObjectURL).not.toHaveBeenCalledWith(first)
    expect(cache.size).toBe(2)
  })

  it('revokes everything on clear', () => {
    const api = fakeUrls()
    const cache = createObjectUrlCache(4, api)
    cache.url(new Uint8Array([1]))
    cache.url(new Uint8Array([2]))
    cache.clear()
    expect(api.revokeObjectURL).toHaveBeenCalledTimes(2)
    expect(cache.size).toBe(0)
  })
})
