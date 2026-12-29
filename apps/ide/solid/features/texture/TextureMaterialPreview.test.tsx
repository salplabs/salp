import { render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import type { TextureMaterialSnapshot } from './contracts'
import { TextureMaterialPreview } from './TextureMaterialPreview'

const pass = vi.hoisted(() => ({ draw: vi.fn(), upload: vi.fn(), dispose: vi.fn() }))
vi.mock('@salpland/pyrosome/material', () => ({ openMaterial: async () => pass }))
afterEach(() => vi.unstubAllGlobals())

it('draws a still material only when the view changes', async () => {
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
