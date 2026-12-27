// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { Group } from 'three'
import { renderAgentFrames } from './agentPreviewRenderer'

const gpu = vi.hoisted(() => ({ dispose: vi.fn(), lose: vi.fn(), render: vi.fn(), fail: false }))
vi.mock('three', async importOriginal => {
  const three = await importOriginal<typeof import('three')>()
  return {
    ...three,
    WebGLRenderer: class {
      domElement = document.createElement('canvas')
      constructor() {
        if (gpu.fail) throw new Error('No GPU')
      }
      setPixelRatio() {}
      setSize() {}
      render = gpu.render
      dispose = gpu.dispose
      forceContextLoss = gpu.lose
    }
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  gpu.fail = false
  vi.clearAllMocks()
})
it('owns and releases its camera/renderer without a playback loop, including render failure', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
    getImageData: () => ({ width: 256, height: 256, data: new Uint8ClampedArray(256 * 256 * 4) })
  } as never)
  const root = new Group()
  gpu.render.mockImplementationOnce(() => {
    throw new Error('render failed')
  })
  await expect(
    renderAgentFrames({
      root,
      frames: [{ label: 'front', time: 0, view: 'front' }],
      beforeFrame: () => {},
      isCurrent: () => true
    })
  ).rejects.toThrow('render failed')
  expect(root.parent).toBeNull()
  expect(gpu.dispose).toHaveBeenCalledOnce()
  expect(gpu.lose).toHaveBeenCalledOnce()
})
it('reports an unavailable GPU and rejects retired requests before allocation', async () => {
  gpu.fail = true
  const input = { root: new Group(), frames: [], beforeFrame: () => {}, isCurrent: () => true }
  await expect(renderAgentFrames(input)).rejects.toMatchObject({ code: 'PREVIEW_UNAVAILABLE' })
  await expect(renderAgentFrames({ ...input, isCurrent: () => false })).rejects.toThrow('retired')
})
