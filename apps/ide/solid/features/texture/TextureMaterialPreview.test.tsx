import { render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import type { TextureMaterialSnapshot } from './contracts'
import { TextureMaterialPreview } from './TextureMaterialPreview'
import type { MaterialOrbit } from '../../../app/features/texture/model/textureSetRenderer'

const pass = vi.hoisted(() => ({ draw: vi.fn(), upload: vi.fn(), dispose: vi.fn() }))
vi.mock('@salpland/pyrosome/material', () => ({ openMaterial: async () => pass }))
afterEach(() => vi.unstubAllGlobals())

const material = {
  sourcePath: 'RP/textures/blocks/test.png',
  document: null,
  images: {},
  activeLayer: null,
  layers: [],
  animation: null
} as unknown as TextureMaterialSnapshot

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
  const view = render(() => <TextureMaterialPreview material={material} />)
  flush()
  await vi.waitFor(() => expect(frames).toHaveLength(1))
  // jsdom counts as WebKit, which needs the last frame in each of its three buffers.
  const draw = () => {
    pass.draw.mockClear()
    for (let index = 0; index < 10; index++) frames.pop()?.(index * 16)
    expect(pass.draw).toHaveBeenCalledTimes(3)
    expect(frames).toHaveLength(0)
  }
  draw()

  const canvas = view.container.querySelector('canvas')!
  canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }))
  canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }))
  expect(frames).toHaveLength(1)
  draw()

  view.unmount()
  expect(pass.dispose).toHaveBeenCalledOnce()
})

it('looks from where an earlier preview was left', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  let orbit: MaterialOrbit | undefined
  const open = (from?: MaterialOrbit) =>
    render(() => (
      <TextureMaterialPreview
        material={material}
        orbit={from}
        orbitRef={next => {
          orbit = next
        }}
      />
    ))
  const first = open()
  flush()
  const fitted = orbit!.radius
  first.container.querySelector('canvas')!.dispatchEvent(new WheelEvent('wheel', { deltaY: 300 }))
  const left = { ...orbit! }
  expect(left.radius).not.toBe(fitted)
  first.unmount()

  open(left)
  flush()
  expect(orbit).toEqual(left)
})
