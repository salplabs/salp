// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vite-plus/test'
import type { EditorView } from '../view/editorView'
import { GpuSurface } from './gpuSurface'

const drawFrame = vi.hoisted(() => vi.fn())
vi.mock('../view/drawn', async original => ({ ...(await original<object>()), drawFrame }))
afterEach(() => vi.unstubAllGlobals())

it('draws every change to all buffers of WebKit, and then rests', () => {
  let frames: (() => void)[] = []
  vi.stubGlobal('requestAnimationFrame', (frame: () => void) => frames.push(frame))
  vi.stubGlobal('cancelAnimationFrame', () => (frames = []))
  vi.stubGlobal('GPUBufferUsage', {})
  const next = () => frames.shift()?.()
  let outdated = 0
  const screen = {
    isFilled: true,
    get isCurrent() {
      return !outdated
    },
    outdate: () => (outdated = 3)
  }
  drawFrame.mockImplementation(() => outdated--)
  const device = { createBuffer: () => ({}) }
  const surface = new GpuSurface({ gpu: { device } } as never)
  Object.assign(surface, { screen })
  let hasChanged = false
  const view = {
    flush() {
      if (hasChanged) surface.draw(view)
      hasChanged = false
    }
  } as EditorView

  surface.draw(view)
  for (let index = 0; index < 5; index++) next()
  expect(drawFrame).toHaveBeenCalledTimes(3)

  drawFrame.mockClear()
  surface.draw(view)
  next()
  // A change meanwhile is drawn once in its frame, and starts over.
  hasChanged = true
  for (let index = 0; index < 5; index++) next()
  expect(drawFrame).toHaveBeenCalledTimes(5)
  expect(frames).toHaveLength(0)
})
