import { describe, expect, it, vi } from 'vitest'
import { brushColor, createModelPaint, stampSquare, type PaintTarget } from './modelPaint'

const image = (width: number, height: number) =>
  ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as unknown as ImageData
const pixel = (target: PaintTarget, x: number, y: number) =>
  Array.from(
    target.image.data.slice((y * target.image.width + x) * 4, (y * target.image.width + x) * 4 + 4)
  )

describe('painting on the model', () => {
  it('stamps square dabs in logical texels, scaled for high-resolution textures', () => {
    const target = { path: 'a.png', image: image(8, 8), scale: 2 }
    expect(stampSquare(target, [1, 1], 1, [255, 0, 0, 255])).toEqual({
      left: 2,
      top: 2,
      right: 4,
      bottom: 4
    })
    expect(pixel(target, 2, 2)).toEqual([255, 0, 0, 255])
    expect(pixel(target, 3, 3)).toEqual([255, 0, 0, 255])
    expect(pixel(target, 4, 4)).toEqual([0, 0, 0, 0])
    expect(stampSquare(target, [1, 1], 1, [255, 0, 0, 255])).toBeNull()
    // Clipped at the edge.
    expect(stampSquare(target, [3, 3], 3, [0, 255, 0, 255])).toEqual({
      left: 4,
      top: 4,
      right: 8,
      bottom: 8
    })
    expect(pixel(target, 7, 7)).toEqual([0, 255, 0, 255])
    expect(brushColor('#ff8000', 128)).toEqual([255, 128, 0, 128])
  })

  it('loads the texture once, shows each dab and saves when a stroke ends', async () => {
    const target = { path: 'a.png', image: image(4, 4), scale: 1 }
    const host = {
      texelAt: (x: number) => (x < 0 ? null : ([x, 0] as [number, number])),
      load: vi.fn(async () => target),
      show: vi.fn(),
      save: vi.fn(async () => undefined)
    }
    const paint = createModelPaint(host)
    await paint.dab(0, 0, 1, [1, 2, 3, 255])
    await paint.dab(1, 0, 1, [1, 2, 3, 255])
    await paint.dab(-1, 0, 1, [1, 2, 3, 255])
    expect(host.load).toHaveBeenCalledTimes(1)
    expect(host.show).toHaveBeenCalledTimes(2)
    expect(host.show).toHaveBeenLastCalledWith(target, { left: 1, top: 0, right: 2, bottom: 1 })
    await paint.end()
    await paint.end()
    expect(host.save).toHaveBeenCalledTimes(1)
  })

  it('saves a single click whose dab lands after the stroke ends', async () => {
    const target = { path: 'a.png', image: image(4, 4), scale: 1 }
    let loaded!: () => void
    const host = {
      texelAt: () => [0, 0] as [number, number],
      load: vi.fn(
        () =>
          new Promise<PaintTarget>(resolve => {
            loaded = () => resolve(target)
          })
      ),
      show: vi.fn(),
      save: vi.fn(async () => undefined)
    }
    const paint = createModelPaint(host)
    // Pointer down, then up before the texture has loaded.
    void paint.dab(0, 0, 1, [1, 2, 3, 255])
    const ending = paint.end()
    loaded()
    await ending
    expect(host.save).toHaveBeenCalledWith(target)
  })
})

it('clips a centered brush at the top left without shifting it inward', () => {
  const target = { path: 'a.png', image: image(4, 4), scale: 1 }
  expect(stampSquare(target, [0, 0], 3, [1, 2, 3, 255])).toEqual({
    left: 0,
    top: 0,
    right: 2,
    bottom: 2
  })
  expect(pixel(target, 2, 0)).toEqual([0, 0, 0, 0])
  expect(pixel(target, 0, 2)).toEqual([0, 0, 0, 0])
  expect(stampSquare(target, [-3, 0], 3, [4, 5, 6, 255])).toBeNull()
})

it('keeps the active stroke when the previous save reloads the same texture', async () => {
  const firstSave = Promise.withResolvers<void>()
  const saved: number[][] = []
  const host = {
    texelAt: (x: number) => [x, 0] as [number, number],
    load: vi.fn(async () => ({ path: 'a.png', image: image(4, 1), scale: 1 })),
    show: vi.fn(),
    save: async (target: PaintTarget) => {
      saved.push([0, 1, 2].map(x => pixel(target, x, 0)[0]!))
      if (saved.length === 1) await firstSave.promise
    }
  }
  const paint = createModelPaint(host)
  await paint.dab(0, 0, 1, [1, 0, 0, 255])
  const saving = paint.end()
  await vi.waitFor(() => expect(saved).toHaveLength(1))
  await paint.dab(1, 0, 1, [2, 0, 0, 255])
  firstSave.resolve()
  await saving
  paint.reset()
  await paint.dab(2, 0, 1, [3, 0, 0, 255])
  await paint.end()
  expect(saved).toEqual([
    [1, 0, 0],
    [1, 2, 3]
  ])
  await paint.dab(0, 0, 1, [4, 0, 0, 255])
  expect(host.load).toHaveBeenCalledTimes(2)
})

it.each([true, false])(
  'keeps pending strokes separate when switching files is %s',
  async switching => {
    const wait = Promise.withResolvers<PaintTarget>()
    const first = { path: 'a.png', image: image(2, 1), scale: 1 }
    const second = { path: 'b.png', image: image(2, 1), scale: 1 }
    const saved: Array<[string, number, number]> = []
    const paint = createModelPaint({
      texelAt: x => [x, 0],
      load: vi.fn(async () => second).mockReturnValueOnce(wait.promise),
      show: vi.fn(),
      save: async target => {
        saved.push([target.path, pixel(target, 0, 0)[0]!, pixel(target, 1, 0)[0]!])
      }
    })
    void paint.dab(0, 0, 1, [1, 0, 0, 255])
    const a = paint.end()
    if (switching) paint.reset()
    void paint.dab(1, 0, 1, [2, 0, 0, 255])
    const b = paint.end()
    wait.resolve(first)
    await Promise.all([a, b])
    expect(saved.sort()).toEqual([['a.png', 1, 0], switching ? ['b.png', 0, 2] : ['a.png', 1, 2]])
  }
)

it('reloads only after the previous pending stroke has saved its pixels', async () => {
  const ready = Promise.withResolvers<void>()
  const disk = image(2, 1)
  const snapshots: number[][] = []
  const paint = createModelPaint({
    texelAt: x => [x, 0],
    load: async (prior?: Promise<void>) => {
      await prior
      await ready.promise
      const pixels = image(2, 1)
      pixels.data.set(disk.data)
      return { path: 'a.png', image: pixels, scale: 1 }
    },
    show: vi.fn(),
    save: async target => {
      disk.data.set(target.image.data)
      snapshots.push([disk.data[0]!, disk.data[4]!])
    }
  })
  void paint.dab(0, 0, 1, [1, 0, 0, 255])
  const first = paint.end()
  paint.reset()
  void paint.dab(1, 0, 1, [2, 0, 0, 255])
  const second = paint.end()
  ready.resolve()
  await Promise.all([first, second])
  expect(snapshots).toEqual([
    [1, 0],
    [1, 2]
  ])
})
