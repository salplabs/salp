import { describe, expect, it, vi } from 'vite-plus/test'
import { createParticleSeekController, inferParticleDuration } from './particlePlayback'

describe('particle playback helpers', () => {
  it('infers the range from lifetime and event tracks', () => {
    expect(
      inferParticleDuration({
        lifetime: '2',
        activeTime: '5',
        sleepTime: '1',
        emitterTimeline: { 8: 'x' },
        particleTimeline: {},
        emitterTravelDistanceEvents: {},
        travelDistanceEvents: {}
      } as never)
    ).toBe(10)
  })

  it('includes particle tails and complete loop cycles', () => {
    expect(inferParticleDuration({ lifetime: 2, activeTime: 4 } as never)).toBe(6)
    expect(inferParticleDuration({ lifetime: 1, activeTime: 4, sleepTime: 3 } as never)).toBe(7)
    expect(inferParticleDuration({ lifetime: 'variable.duration' } as never)).toBe(10)
  })

  it('coalesces requests that arrive during an async seek', async () => {
    const resolvers: Array<() => void> = []
    const seen: number[] = []
    const controller = createParticleSeekController(time => {
      seen.push(time)
      return new Promise<void>(resolve => resolvers.push(resolve))
    })

    const first = controller.request(1)
    const second = controller.request(2)
    resolvers.shift()!()
    await Promise.resolve()
    expect(seen).toEqual([1, 2])
    resolvers.shift()!()
    await Promise.all([first, second])
    expect(seen).toEqual([1, 2])
  })

  it('settles all waiting requests with the newest target after a cancellation', async () => {
    let finish!: () => void
    const seek = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            finish = resolve
          })
      )
      .mockRejectedValueOnce(new Error('newest failed'))
    const controller = createParticleSeekController(seek)
    const active = controller.request(1)
    const dropped = controller.request(2)
    controller.cancel()
    const first = controller.request(3)
    const last = controller.request(4)
    expect(await Promise.all([active, dropped])).toEqual([false, false])
    expect(seek.mock.calls).toEqual([[1]])
    finish()
    await expect(first).rejects.toThrow('newest failed')
    await expect(last).rejects.toThrow('newest failed')
    expect(seek.mock.calls).toEqual([[1], [4]])
  })

  it('does not keep pending work alive after cancellation', async () => {
    const resolvers: Array<() => void> = []
    const seek = vi.fn(() => new Promise<void>(resolve => resolvers.push(resolve)))
    const controller = createParticleSeekController(seek)
    const first = controller.request(1)
    const pending = controller.request(4)
    controller.cancel()
    resolvers.shift()!()
    expect(await Promise.all([first, pending])).toEqual([false, false])
    expect(seek).toHaveBeenCalledTimes(1)
  })
})

describe('seek failure recovery', () => {
  it('rejects a failed request and continues with a newer target', async () => {
    let fail!: (error: Error) => void
    const seek = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            fail = reject
          })
      )
      .mockResolvedValue(undefined)
    const controller = createParticleSeekController(seek)
    const first = controller.request(1)
    const rejected = expect(first).rejects.toThrow('seek failed')
    const second = controller.request(3)
    fail(new Error('seek failed'))
    await rejected
    await second
    expect(seek.mock.calls).toEqual([[1], [3]])
  })
  it('settles cancelled callers immediately and permits a fresh request', async () => {
    let finish!: () => void
    const seek = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            finish = resolve
          })
      )
      .mockResolvedValue(undefined)
    const controller = createParticleSeekController(seek)
    const first = controller.request(1)
    controller.cancel()
    expect(await first).toBe(false)
    const next = controller.request(2)
    finish()
    expect(await next).toBe(true)
    expect(seek.mock.calls).toEqual([[1], [2]])
  })
})
