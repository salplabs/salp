import { render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import type { TextureMaterialSnapshot } from './contracts'
import { TextureMaterialPreview } from './TextureMaterialPreview'

const renderer = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  return {
    listeners,
    update: vi.fn(),
    setLighting: vi.fn(),
    resize: vi.fn(),
    render: vi.fn(),
    dispose: vi.fn(),
    controls: {
      update: vi.fn(),
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener)
    }
  }
})
vi.mock('../../../app/features/texture/model/textureSetRenderer', () => ({
  createTextureSetRenderer: () => renderer
}))
afterEach(() => vi.unstubAllGlobals())

it('draws a still material only when the view changes', () => {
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
  expect(frames).toHaveLength(1)
  frames.pop()!(0)
  expect(renderer.render).toHaveBeenCalledTimes(1)
  expect(frames).toHaveLength(0)

  for (const listener of renderer.listeners) listener()
  for (const listener of renderer.listeners) listener()
  expect(frames).toHaveLength(1)
  frames.pop()!(16)

  view.container.querySelector('canvas')!.dispatchEvent(new Event('webglcontextrestored'))
  expect(frames).toHaveLength(1)
  view.unmount()
  expect(renderer.dispose).toHaveBeenCalledOnce()
})
