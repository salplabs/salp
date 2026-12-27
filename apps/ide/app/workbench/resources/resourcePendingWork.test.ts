import { describe, expect, it, vi } from 'vitest'
import { flushResourceWork, hasPendingResourceWork, trackResourceWork } from './resourcePendingWork'

describe('resource-owned pane work', () => {
  it('waits for an entire detached queue before flushing its source', async () => {
    const resource = { flush: vi.fn(async () => undefined) }
    let finish!: () => void
    const first = new Promise<void>(resolve => {
      finish = resolve
    })
    const second = vi.fn()
    const queue = first.then(second)
    trackResourceWork(resource, queue)
    expect(hasPendingResourceWork(resource)).toBe(true)
    const flushing = flushResourceWork(resource)
    expect(resource.flush).not.toHaveBeenCalled()
    finish()
    await flushing
    expect(second).toHaveBeenCalledOnce()
    expect(resource.flush).toHaveBeenCalledOnce()
    expect(hasPendingResourceWork(resource)).toBe(false)
  })

  it('reports a settled failure even after its pane caught the rejection', async () => {
    const resource = { flush: vi.fn(async () => undefined) }
    const failure = new Error('late edit failed')
    const work = trackResourceWork(resource, Promise.reject(failure))
    await work.catch(() => undefined)
    expect(hasPendingResourceWork(resource)).toBe(true)
    await expect(flushResourceWork(resource)).rejects.toBe(failure)
    expect(resource.flush).toHaveBeenCalledOnce()
    expect(hasPendingResourceWork(resource)).toBe(false)
    await flushResourceWork(resource)
  })

  it('drains work added by a source flush before acknowledging the barrier', async () => {
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    const resource = { flush: vi.fn(async () => undefined) }
    resource.flush.mockImplementationOnce(async () => {
      trackResourceWork(resource, gate)
    })
    let flushed = false
    const flushing = flushResourceWork(resource).then(() => {
      flushed = true
    })
    await Promise.resolve()
    expect(flushed).toBe(false)
    finish()
    await flushing
    expect(hasPendingResourceWork(resource)).toBe(false)
  })

  it('waits for every queue and preserves distinct queue/source failures', async () => {
    const editFailure = new Error('edit failed')
    const flushFailure = new Error('source flush failed')
    const resource = {
      flush: vi.fn(async () => {
        throw flushFailure
      })
    }
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    trackResourceWork(resource, Promise.reject(editFailure))
    trackResourceWork(resource, gate)
    const flushing = flushResourceWork(resource)
    await Promise.resolve()
    expect(resource.flush).not.toHaveBeenCalled()
    finish()
    await expect(flushing).rejects.toMatchObject({ errors: [editFailure, flushFailure] })
    expect(hasPendingResourceWork(resource)).toBe(false)
  })
})
