import { afterEach, expect, it, vi } from 'vite-plus/test'
import { onLoss, perDevice } from './device'
import { createTarget } from './target'

const gpu = vi.hoisted(() => ({ connection: null as unknown }))
vi.mock('@salpland/gpu', () => ({ connectGpu: async () => gpu.connection }))
afterEach(() => vi.unstubAllGlobals())

function later() {
  let resolve!: () => void
  const promise = new Promise<void>(done => (resolve = done))
  return { promise, resolve }
}
function connect() {
  const { promise, resolve } = later()
  const device = { lost: promise } as unknown as GPUDevice
  gpu.connection = { device, format: 'bgra8unorm' }
  return { device, lose: () => (resolve(), promise.then(() => {})) }
}

it('compiles once per device and variant', async () => {
  const compile = vi.fn(async (_device: GPUDevice, _format: string, variant: number) => variant)
  const open = perDevice(compile)
  connect()
  await Promise.all([open(1), open(1), open(4)])
  expect(compile).toHaveBeenCalledTimes(2)
  connect()
  expect((await open(4))!.programs).toBe(4)
  expect(compile).toHaveBeenCalledTimes(3)
  gpu.connection = null
  expect(await open(4)).toBeNull()
})
it('tells every open canvas once, but none that closed', async () => {
  const { device, lose } = connect()
  await perDevice(async () => {})(0)
  const [open, closed] = [vi.fn(), vi.fn()]
  onLoss(device, open)
  onLoss(device, closed)()
  await lose()
  expect(open).toHaveBeenCalledOnce()
  expect(closed).not.toHaveBeenCalled()
})
it('continues notifying other views when one loss handler throws', async () => {
  const { device, lose } = connect()
  await perDevice(async () => {})(0)
  const failure = new Error('one view failed')
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  const recover = vi.fn()
  try {
    onLoss(device, () => {
      throw failure
    })
    onLoss(device, recover)
    await lose()
    expect(report).toHaveBeenCalledWith(failure)
    expect(recover).toHaveBeenCalledOnce()
  } finally {
    report.mockRestore()
  }
})
it('leaves the canvas to WebGL2 when the device went away while it compiled', async () => {
  const { device, lose } = connect()
  const { promise, resolve } = later()
  const opening = perDevice(() => promise)(0)
  await lose()
  resolve()
  await opening
  const getContext = vi.fn()
  const canvas = { getContext } as unknown as HTMLCanvasElement
  expect(() => createTarget(canvas, device, 'bgra8unorm', () => {})).toThrow('lost')
  expect(getContext).not.toHaveBeenCalled()
})
