import { afterEach, expect, it, vi } from 'vite-plus/test'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

async function host() {
  let next = 0
  const frames = new Map<number, FrameRequestCallback>()
  vi.stubGlobal('requestAnimationFrame', (draw: FrameRequestCallback) => {
    frames.set(++next, draw)
    return next
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  const report = vi.fn()
  vi.stubGlobal('reportError', report)
  const gpu = await import('./index')
  expect(gpu.clock).toBe(globalThis)
  gpu.shareFrames()
  const { clock } = gpu
  gpu.shareFrames()
  expect(gpu.clock).toBe(clock)
  function tick(time = 42) {
    expect(frames.size).toBe(1)
    const draw = frames.get(next)!
    frames.delete(next)
    draw(time)
    expect(gpu.batch).toBeUndefined()
  }
  return { gpu, clock, frames, tick, report }
}

it('shares a timestamp, defers reentrant work and cancels in either generation', async () => {
  const { clock, tick, frames, report } = await host()
  const draw = vi.fn()
  const error = Error('view')
  clock.requestAnimationFrame(now => {
    draw(now)
    clock.cancelAnimationFrame(canceled)
    clock.requestAnimationFrame(draw)
    throw error
  })
  const canceled = clock.requestAnimationFrame(draw)
  clock.requestAnimationFrame(draw)
  tick()
  expect(draw.mock.calls).toEqual([[42], [42]])
  expect(report).toHaveBeenCalledWith(error)
  clock.cancelAnimationFrame(canceled)
  tick(55)
  expect(draw).toHaveBeenLastCalledWith(55)
  expect(frames.size).toBe(0)
  const id = clock.requestAnimationFrame(draw)
  clock.cancelAnimationFrame(id)
  clock.cancelAnimationFrame(id)
  expect(frames.size).toBe(0)
  clock.requestAnimationFrame(draw)
  clock.cancelAnimationFrame(id)
  tick()
})

it('preserves order on owner mutation and queue changes and goes idle after a failed submit', async () => {
  const { gpu, clock, tick, frames } = await host()
  const batches: GPUCommandBuffer[][] = []
  const a = {
    submit: (commands: GPUCommandBuffer[]) => batches.push([...commands])
  } as unknown as GPUQueue
  const b = {
    submit: vi.fn(() => {
      throw Error('submit')
    })
  } as unknown as GPUQueue
  const first = { label: 'first' } as GPUCommandBuffer
  const second = { label: 'second' } as GPUCommandBuffer
  clock.requestAnimationFrame(() => gpu.batch!.add(a, first, first))
  clock.requestAnimationFrame(() => {
    gpu.batch!.flush(second)
    gpu.batch!.add(a, second, second)
    expect(batches).toEqual([])
    gpu.batch!.flush(first)
    expect(batches).toEqual([[first, second]])
    gpu.batch!.add(a, second, second)
    gpu.batch!.add(b, first, first)
  })
  expect(() => tick()).toThrow('submit')
  expect(gpu.batch).toBeUndefined()
  expect(frames.size).toBe(0)
  clock.requestAnimationFrame(() => gpu.batch!.add(a, first, first))
  tick()
  expect(batches).toEqual([[first, second], [second], [first]])
})
