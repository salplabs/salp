import { render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import { makeImageData } from '@salpland/asset-source/imageData'
import { StudioDelta } from '../../../app/features/texture/model/texturePixels'
import type { TextureMaterialSnapshot } from './contracts'
import { TextureMaterialPreview } from './TextureMaterialPreview'

const pass = vi.hoisted(() => ({ draw: vi.fn(), upload: vi.fn(), dispose: vi.fn() }))
vi.mock('@salpland/pyrosome/material', () => ({ openMaterial: async () => pass }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function stubFrames() {
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame))
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  return frames
}

it('draws a still material only when the view changes', async () => {
  const frames = stubFrames()
  const material = {
    sourcePath: 'RP/textures/blocks/test.png',
    document: null,
    images: {},
    activeLayer: null,
    layers: [],
    animation: null
  } as unknown as TextureMaterialSnapshot
  const view = render(() => <TextureMaterialPreview material={material} />)
  flush()
  await vi.waitFor(() => expect(frames).toHaveLength(1))
  frames.pop()!(0)
  expect(pass.draw).toHaveBeenCalledTimes(1)
  expect(frames).toHaveLength(0)

  const canvas = view.container.querySelector('canvas')!
  canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }))
  canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }))
  expect(frames).toHaveLength(1)
  frames.pop()!(16)
  expect(pass.draw).toHaveBeenCalledTimes(2)
  expect(frames).toHaveLength(0)

  view.unmount()
  expect(pass.dispose).toHaveBeenCalledOnce()
})

it('uploads the pixels of a painted revision', async () => {
  const frames = stubFrames()
  const start = { imageData: makeImageData(16, 16) }
  const material = (image: ImageData | StudioDelta) =>
    ({
      sourcePath: 'RP/textures/blocks/test.png',
      document: null,
      images: { color: image },
      activeLayer: 'color',
      layers: ['color'],
      animation: null
    }) as unknown as TextureMaterialSnapshot
  const [value, setValue] = createSignal(material(start.imageData))
  const view = render(() => <TextureMaterialPreview material={value()} />)
  flush()
  await vi.waitFor(() => expect(frames).toHaveLength(1))
  frames.pop()!(0)
  pass.upload.mockClear()

  const rect = { x: 3, y: 2, width: 1, height: 1 }
  const delta = new StudioDelta(start, [{ rect, pixels: Uint32Array.of(42) }], 1)
  const cursor = makeImageData(16, 16)
  cursor.data[(2 * 16 + 3) * 4] = 42
  const history = { pixelsFor: () => cursor }
  delta.bindCursor(history)
  setValue(material(delta))
  flush()
  frames.pop()!(16)
  expect(pass.upload).toHaveBeenCalledOnce()
  const [, pixels, , region] = pass.upload.mock.calls[0]!
  expect(pixels).toBe(history.pixelsFor())
  expect(region).toEqual({ left: 3, top: 2, right: 4, bottom: 3 })
  expect(pass.draw).toHaveBeenCalledTimes(2)
  view.unmount()
})
