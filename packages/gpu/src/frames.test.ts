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

it('compiles dirty edges once and gives input precedence over a background view', async () => {
  const { gpu, clock, tick, frames } = await host()
  vi.stubGlobal('performance', { now: () => 42 })
  const calls: number[] = []
  const plan = gpu.framePlan(
    [2, 4, 0],
    bits => {
      calls.push(bits)
      if (bits === 7) plan.request(4)
    },
    true
  )
  plan.request(1)
  plan.request(2)
  clock.requestAnimationFrame(() => calls.push(0))
  clock.requestAnimationFrame(() => calls.push(-1), -1)
  tick()
  expect(calls).toEqual([-1, 0, 7])
  tick()
  expect(calls).toEqual([-1, 0, 7, 4])
  plan.request(1)
  plan.dispose()
  plan.request(1)
  expect(frames.size).toBe(0)
})

it('bounds preview deferral under CPU or queue pressure without dropping changes', async () => {
  const { gpu, clock, tick, frames } = await host()
  let now = 42
  vi.stubGlobal('performance', { now: () => now })
  const draw = vi.fn()
  const plan = gpu.framePlan([], draw, true)
  const queue = {
    submit: vi.fn(),
    onSubmittedWorkDone: () => new Promise(() => {})
  } as unknown as GPUQueue
  plan.request(1)
  clock.requestAnimationFrame(() => {
    gpu.batch!.add(queue, {} as GPUCommandBuffer, queue)
    now += 8
  })
  tick()
  plan.request(2)
  tick(51)
  tick(60)
  expect(draw).not.toHaveBeenCalled()
  tick(69)
  expect(draw).toHaveBeenCalledExactlyOnceWith(3, 69)
  expect(frames.size).toBe(0)
})

it('flushes a replayed bundle before changing shared storage', async () => {
  const { gpu, clock, tick } = await host()
  const queue = { submit: vi.fn() } as unknown as GPUQueue
  const bundle = {}
  clock.requestAnimationFrame(() => {
    gpu.batch!.retain(bundle)
    gpu.batch!.add(queue, {} as GPUCommandBuffer, {})
    gpu.batch!.flush(bundle)
    expect(queue.submit).toHaveBeenCalledTimes(1)
  })
  tick()
  expect(queue.submit).toHaveBeenCalledTimes(1)
})
