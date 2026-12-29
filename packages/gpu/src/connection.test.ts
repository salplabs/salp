import { afterEach, expect, it, vi } from 'vite-plus/test'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

function adapter() {
  let lose!: () => void
  const device = { lost: new Promise<void>(resolve => (lose = resolve)) }
  const limits = { maxTextureArrayLayers: 2048, maxTextureDimension2D: 16384 }
  const requestDevice = vi.fn(async () => device)
  const requestAdapter = vi.fn(async () => ({ limits, requestDevice }) as object | null)
  vi.stubGlobal('navigator', {
    gpu: { requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' }
  })
  return { limits, requestAdapter, requestDevice, lose }
}

it('shares the full texture limits and retries while the driver restarts', async () => {
  const gpu = await import('./connection')
  const first = adapter()
  const opening = gpu.connectGpu()
  expect(gpu.connectGpu()).toBe(opening)
  expect(await opening).toBeTruthy()
  expect(first.requestDevice).toHaveBeenCalledExactlyOnceWith({ requiredLimits: first.limits })
  first.lose()
  await Promise.resolve()
  expect(gpu.connected).toBeNull()
  const next = adapter()
  next.requestAdapter.mockResolvedValueOnce(null)
  expect(await gpu.connectGpu()).toBeNull()
  expect(await gpu.connectGpu()).toBeTruthy()
  expect(next.requestAdapter).toHaveBeenCalledTimes(2)
})

it('does not publish a device that arrives already lost', async () => {
  const gpu = await import('./connection')
  adapter().lose()
  expect(await gpu.connectGpu()).toBeNull()
  expect(gpu.connected).toBeNull()
  adapter()
  expect(await gpu.connectGpu()).toBeTruthy()
})
