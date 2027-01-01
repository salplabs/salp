// @vitest-environment jsdom
import { StudioDelta } from './texturePixels'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { createTextureSetRenderer } from './textureSetRenderer'
import { openMaterial } from '@salplabs/pyrosome/material'

// jsdom calls itself WebKit, where the last frame is drawn more than once.
vi.hoisted(() => Object.defineProperty(navigator, 'userAgent', { value: 'jsdom' }))
vi.mock('@salplabs/pyrosome/material', () => ({ openMaterial: vi.fn() }))
const draw = vi.fn((_params: Float32Array) => {})
const upload = vi.fn(),
  dispose = vi.fn(),
  request = vi.fn((_callback: FrameRequestCallback) => 1)
const pass = { draw, upload, dispose }
function image(width = 2, height = 2) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) }
}
function params() {
  return draw.mock.calls.at(-1)![0]
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('requestAnimationFrame', request)
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.mocked(openMaterial).mockResolvedValue(pass)
})
afterEach(() => vi.unstubAllGlobals())

async function setup(heightmapEnabled = true) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 256
  const renderer = createTextureSetRenderer(canvas, { heightmapEnabled })
  await Promise.resolve()
  return { renderer, canvas }
}
it('coalesces edits, borrows top-down pixels unchanged, and sleeps after one draw', async () => {
  const { renderer } = await setup()
  const normal = image(),
    color = image(),
    painted = image()
  painted.data.fill(200)
  renderer.update({ color: { imageData: color }, normal: { imageData: normal } })
  renderer.update({ color: { imageData: painted }, normal: { imageData: normal } })
  expect(request).toHaveBeenCalledOnce()
  renderer.render()
  expect(upload.mock.calls).toEqual([
    [0, painted],
    [1, normal]
  ])
  expect(request).toHaveBeenCalledOnce()
  expect(params()[23]).toBe(259)
  expect(params()[18]).toBe(1)
  const storage = params()
  renderer.update({ color: { imageData: color }, normal: { imageData: normal } })
  renderer.render()
  expect(upload).toHaveBeenCalledTimes(3)
  expect(upload).toHaveBeenLastCalledWith(0, color)
  expect(params()).toBe(storage)
  expect(color.data.every(x => x === 0)).toBe(true)
  renderer.dispose()
})
it('uses a bounded grid for height gradients and switches to explicit normals', async () => {
  const { renderer } = await setup()
  const heightmap = { imageData: image(256, 64) }
  renderer.update({ heightmap })
  renderer.render()
  expect(params()[23]).toBe(4)
  expect(params().slice(18, 20)).toEqual(new Float32Array([128, 32]))
  expect(params()[17]).toBeCloseTo(0.04)
  renderer.update({ heightmap, normal: { uniform: [127, 127, 255] } })
  renderer.render()
  expect(params()[23]).toBe(260)
  renderer.update({ heightmap })
  renderer.render()
  expect(params()[23]).toBe(4)
  renderer.dispose()
})
it('disables restricted relief and releases superseded maps', async () => {
  const { renderer } = await setup(false)
  renderer.update({ heightmap: { imageData: image() }, roughness: { imageData: image() } })
  renderer.render()
  expect(params()[23]).toBe(64)
  renderer.update({ roughness: { uniform: 51 }, color_unlit: { uniform: '#336699' } })
  renderer.render()
  expect(upload).toHaveBeenLastCalledWith(6, null)
  expect(params()[23]).toBe(128)
  expect(params()[24]).toBeCloseTo(0.2)
  expect(params()[48]).toBeCloseTo(0.2)
  renderer.dispose()
})
it('preserves orbit and zoom when a layer changes size and clamps lighting', async () => {
  const { renderer, canvas } = await setup()
  renderer.update({ color: { imageData: image() } })
  renderer.render()
  const before = params()[14]!
  canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
  renderer.render()
  const after = params()[14]!
  expect(after).toBeLessThan(before)
  renderer.update({ color: { imageData: image(4, 2) } })
  renderer.setLighting(99)
  renderer.render()
  expect(params()[14]).toBe(after)
  expect(params()[15]).toBe(3)
  renderer.setLighting(-2)
  renderer.render()
  expect(params()[15]).toBeCloseTo(0.05)
  renderer.dispose()
  renderer.dispose()
  expect(dispose).toHaveBeenCalledOnce()
  expect(canvas.style.touchAction).not.toBe('none')
})
it('binds only the winning packed layer', async () => {
  const { renderer } = await setup()
  const pixels = image()
  renderer.update({
    mers: { imageData: pixels },
    mer: { imageData: image() },
    metalness: { imageData: image() }
  })
  renderer.render()
  expect(upload.mock.calls).toEqual([[3, pixels]])
  expect(params()[23]).toBe(1544)
  renderer.dispose()
})
it('retires a device that finishes opening after unmount', async () => {
  const renderer = createTextureSetRenderer(document.createElement('canvas'))
  renderer.update({ color: { imageData: image() } })
  renderer.dispose()
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
  expect(request).not.toHaveBeenCalled()
  expect(upload).not.toHaveBeenCalled()
})

it('advances all strip layers by offset without copying pixels or resending repeated slots', async () => {
  const { renderer } = await setup()
  const color = image(2, 8),
    normal = image(2, 8)
  renderer.update({ frame: 1, color: { imageData: color }, normal: { imageData: normal } })
  renderer.render()
  expect(params()[16]).toBe(1)
  expect(upload.mock.calls).toEqual([
    [0, color, 1],
    [1, normal, 1]
  ])
  renderer.setFrame(2)
  renderer.render()
  expect(upload.mock.calls.slice(2)).toEqual([
    [0, color, 2],
    [1, normal, 2]
  ])
  renderer.setFrame(2)
  renderer.render()
  expect(upload).toHaveBeenCalledTimes(4)
  renderer.dispose()
})

it('only patches a matching material frame, falling back after skipped edits or frame changes', async () => {
  const { renderer } = await setup()
  const cursor = image(4, 12) as ImageData
  const owner = { pixelsFor: () => cursor }
  function show(pixels: ImageData | StudioDelta) {
    renderer.update({ frame: 1, color: { imageData: pixels } })
    renderer.render()
  }
  function paint(previous: ImageData | StudioDelta, y: number) {
    const next = new StudioDelta(
      previous instanceof StudioDelta ? previous : { imageData: previous },
      [{ rect: { x: 1, y, width: 2, height: 3 }, pixels: new Uint32Array(6) }],
      3
    )
    next.bindCursor(owner)
    return next
  }
  const start = image(4, 12) as ImageData
  show(start)
  const outside = paint(start, 0)
  show(outside)
  expect(upload).toHaveBeenCalledOnce()
  const clipped = paint(outside, 3)
  show(clipped)
  expect(upload).toHaveBeenLastCalledWith(0, cursor, 1, { left: 1, top: 0, right: 3, bottom: 2 })
  // Once an intermediate edit is flattened, ancestry cannot prove a partial upload safe.
  const skipped = paint(paint(clipped, 5).imageData, 6)
  show(skipped)
  expect(upload).toHaveBeenLastCalledWith(0, cursor, 1)
  renderer.setFrame(0)
  renderer.render()
  expect(upload).toHaveBeenLastCalledWith(0, cursor, 0)
  renderer.dispose()
})

it('borrows only the live history cursor and clips distant linked edits to the selected slot', async () => {
  const { renderer } = await setup()
  const cursor = image(4, 400) as ImageData
  let active: StudioDelta
  const owner = { pixelsFor: (delta: StudioDelta) => (delta === active ? cursor : undefined) }
  const start = { imageData: image(4, 400) as ImageData }
  const region = (y: number, color: number) => ({
    rect: { x: 1, y, width: 1, height: 1 },
    pixels: Uint32Array.of(color)
  })
  const first = new StudioDelta(start, [region(1, 11), region(397, 22)], 1)
  const second = new StudioDelta(first, [region(397, 33)], 2)
  try {
    renderer.update({ frame: 99, color: { imageData: start.imageData } })
    renderer.render()
    active = first
    first.bindCursor(owner)
    cursor.data[(397 * 4 + 1) * 4] = 22
    renderer.update({ frame: 99, color: { imageData: first } })
    renderer.render()
    const offset = (397 * 4 + 1) * 4
    expect(upload).toHaveBeenCalledTimes(2)
    expect(upload.mock.calls[1]![3]).toEqual({ left: 1, top: 1, right: 2, bottom: 2 })
    expect(upload.mock.calls[1]![1].data[offset]).toBe(22)
    expect(first.previous).toBe(start)
    active = second
    second.bindCursor(owner)
    cursor.data[offset] = 33
    renderer.update({ frame: 99, color: { imageData: second } })
    renderer.render()
    expect(upload.mock.calls[2]![1].data[offset]).toBe(33)
    expect(second.previous).toBe(first)
    const third = new StudioDelta(second, [region(398, 44)], 3)
    const fourth = new StudioDelta(third, [region(399, 55)], 4)
    active = fourth
    fourth.bindCursor(owner)
    cursor.data[offset + 16] = 44
    cursor.data[offset + 32] = 55
    renderer.update({ frame: 99, color: { imageData: fourth } })
    renderer.render()
    expect(upload.mock.calls.slice(3).map(call => call[3]?.top)).toEqual([3, 2])
    expect(third.previous).toBe(second)
    expect(first.previous).toBe(start)
    renderer.update({ frame: 99, color: { imageData: first } })
    renderer.render()
    expect(upload.mock.calls.at(-1)![1].data[offset]).toBe(22)
    expect(start.imageData.data[offset]).toBe(0)
    expect(second.imageData.data[offset]).toBe(33)
  } finally {
    renderer.dispose()
  }
})
