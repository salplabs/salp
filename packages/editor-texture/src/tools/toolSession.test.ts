import type { ToolId } from './textureTools'
import { describe, expect, it } from 'vite-plus/test'
import { compositeFrame } from '../sprite/composite'
import { packRgba, type PackedColor } from '../sprite/packedColor'
import { SpriteDocument } from '../sprite/spriteDocument'
import { createSprite } from '../sprite/spriteEdits'
import { Selection } from './selection'
import {
  DEFAULT_TOOL_SETTINGS,
  ToolSession,
  type ToolHost,
  type ToolPointer,
  type ToolSettings
} from './toolSession'

const RED = packRgba(255, 0, 0)
const BLUE = packRgba(0, 0, 255)

function studio(
  width = 8,
  height = 8,
  settings: Partial<ToolSettings> = {},
  extra: Partial<ToolHost> = {}
) {
  const document = new SpriteDocument(createSprite(width, height))
  let selection: Selection | null = null
  const picked: PackedColor[] = []
  const palette = [packRgba(10, 10, 10), packRgba(20, 20, 20), packRgba(30, 30, 30)]
  const host: ToolHost = {
    document,
    layerId: () => 'l1',
    frameId: () => 'f1',
    settings: () => ({ ...DEFAULT_TOOL_SETTINGS, pixelPerfect: false, ...settings }),
    color: button => (button === 'primary' ? RED : BLUE),
    palette: () => palette,
    selection: () => selection,
    setSelection: next => {
      selection = next
    },
    picked: color => {
      picked.push(color)
    },
    ...extra
  }
  const session = new ToolSession(host)
  const pointer = (x: number, y: number, extra: Partial<ToolPointer> = {}): ToolPointer => ({
    x: x + 0.5,
    y: y + 0.5,
    button: 'primary',
    shift: false,
    alt: false,
    ...extra
  })
  const drag = (tool: ToolId, points: [number, number][], extra: Partial<ToolPointer> = {}) => {
    const [first, ...rest] = points
    session.down(tool, pointer(...first!, extra))
    for (const point of rest) session.move(tool, pointer(...point, extra))
    return session.up()
  }
  const pixels = () => compositeFrame(document.sprite, 'f1')
  const at = (x: number, y: number) => pixels()[y * width + x]
  return {
    document,
    session,
    drag,
    pointer,
    at,
    picked,
    palette,
    selection: () => selection,
    select: (next: Selection | null) => (selection = next)
  }
}

describe('ToolSession', () => {
  it('draws a connected pencil stroke as one undo step', () => {
    const s = studio()
    s.drag('pencil', [
      [0, 0],
      [4, 0]
    ])
    for (let x = 0; x <= 4; x++) expect(s.at(x, 0)).toBe(RED)
    expect(s.document.undoLabel).toBe('Pencil')
    s.document.undo()
    expect(s.at(2, 0)).toBe(0)
  })

  it('lets the host adjust every pixel an ink paints after blending', () => {
    const mask = (pixel: PackedColor) => ((pixel & 0x00ffffff) | (200 << 24)) >>> 0
    const s = studio(8, 8, {}, { painted: mask })
    s.drag('pencil', [[1, 1]])
    expect(s.at(1, 1)).toBe(mask(RED))
    // Blending over the painted pixel would make it opaque again; the host keeps it on its layer.
    s.drag('pencil', [[1, 1]])
    expect(s.at(1, 1)! >>> 24).toBe(200)
    s.drag('eraser', [[1, 1]])
    expect(s.at(1, 1)).toBe(0)
  })

  it('hands the host the brush color with the blended pixel', () => {
    const seen: [PackedColor, PackedColor][] = []
    const s = studio(
      8,
      8,
      {},
      {
        painted: (blended, color) => (seen.push([blended, color]), color)
      }
    )
    s.drag('pencil', [[2, 2]])
    expect(seen).toEqual([[RED, RED]])
  })

  it('leaves lock alpha and shading results to the ink', () => {
    const mask = (pixel: PackedColor) => ((pixel & 0x00ffffff) | (200 << 24)) >>> 0
    const lock = studio(8, 8, { ink: 'lockAlpha' }, { painted: mask })
    const seed = lock.document.begin('Seed')
    seed.pixels('l1', 'f1')!.set(0, 0, BLUE)
    seed.commit()
    lock.drag('pencil', [[0, 0]])
    expect(lock.at(0, 0)).toBe(RED)

    const shade = studio(8, 8, { ink: 'shading' }, { painted: mask })
    const gesture = shade.document.begin('Seed')
    gesture.pixels('l1', 'f1')!.set(0, 0, shade.palette[2]!)
    gesture.commit()
    shade.drag('pencil', [[0, 0]], { button: 'secondary' })
    shade.drag('pencil', [[0, 0]], { button: 'secondary' })
    expect(shade.at(0, 0)).toBe(shade.palette[0])
  })

  it('paints the secondary color with the secondary button', () => {
    const s = studio()
    s.drag('pencil', [[1, 1]], { button: 'secondary' })
    expect(s.at(1, 1)).toBe(BLUE)
  })

  it('does not build up translucent paint within one stroke', () => {
    const glass = packRgba(255, 0, 0, 128)
    const s = studio(8, 8, {}, { color: () => glass })
    s.drag('pencil', [
      [2, 2],
      [3, 2],
      [2, 2]
    ])
    expect(s.at(2, 2)).toBe(glass)
  })

  it('reports the button holding the press in progress', () => {
    const s = studio()
    expect(s.session.button).toBeNull()
    s.session.down('pencil', s.pointer(1, 1, { button: 'secondary' }))
    expect(s.session.button).toBe('secondary')
    s.session.up()
    expect(s.session.button).toBeNull()
  })

  it('removes L corners in pixel-perfect strokes', () => {
    const s = studio(8, 8)
    const perfect = studio(8, 8, { pixelPerfect: true })
    const path: [number, number][] = [
      [0, 0],
      [1, 0],
      [1, 1],
      [2, 1]
    ]
    s.drag('pencil', path)
    perfect.drag('pencil', path)
    expect(s.at(1, 0)).toBe(RED)
    expect(perfect.at(1, 0)).toBe(0)
    expect(perfect.at(1, 1)).toBe(RED)
  })

  it('keeps pixels a pixel-perfect stroke painted earlier when it crosses back over them', () => {
    const s = studio(8, 8, { pixelPerfect: true })
    // Along row 1, down and back along row 3, then up through (2, 1) and right again.
    s.drag('pencil', [
      [0, 1],
      [5, 1],
      [5, 3],
      [2, 3],
      [2, 1],
      [3, 1]
    ])
    expect([0, 1, 2, 3, 4].map(x => s.at(x, 1))).toEqual([RED, RED, RED, RED, RED])
  })

  it('keeps a held pixel-perfect stroke from erasing pixels as the pointer jitters', () => {
    const s = studio(8, 8, { pixelPerfect: true })
    s.drag('pencil', [
      [1, 1],
      [2, 1],
      [2, 2],
      [2, 1],
      [2, 2],
      [2, 1]
    ])
    expect(s.at(2, 1)).toBe(RED)
  })

  it('mirrors across both axes', () => {
    const s = studio(8, 8, { mirrorX: true, mirrorY: true })
    s.drag('pencil', [[1, 2]])
    expect([s.at(1, 2), s.at(6, 2), s.at(1, 5), s.at(6, 5)]).toEqual([RED, RED, RED, RED])
  })

  it('reflects the covered pixels of an even brush in the cursor and stroke', () => {
    const s = studio(8, 8, { size: 2, mirrorX: true, mirrorY: true })
    const preview = s.session.footprint(s.pointer(1, 2))
    s.drag('pencil', [[1, 2]])
    for (let y = 0; y < 8; y++)
      for (let x = 0; x < 8; x++) {
        const covered = [1, 2, 5, 6].includes(x) && y >= 2 && y <= 5
        expect(preview.some(p => p.x === x && p.y === y)).toBe(covered)
        expect(s.at(x, y)).toBe(covered ? RED : 0)
      }
  })

  it('draws a line from the last stroke end on Shift', () => {
    const s = studio()
    s.drag('pencil', [[0, 0]])
    s.drag('pencil', [[3, 3]], { shift: true })
    expect(s.at(1, 1)).toBe(RED)
    expect(s.at(2, 2)).toBe(RED)
  })

  it('stamps the brush size and dithers', () => {
    const s = studio(8, 8, { size: 3 })
    s.drag('pencil', [[3, 3]])
    expect(s.at(2, 2)).toBe(RED)
    expect(s.at(4, 4)).toBe(RED)
    const d = studio(8, 8, { size: 3, dither: true })
    d.drag('pencil', [[3, 3]])
    expect(d.at(2, 2)).toBe(RED)
    expect(d.at(3, 2)).toBe(0)
  })

  it('erases', () => {
    const s = studio()
    s.drag('pencil', [[2, 2]])
    s.drag('eraser', [[2, 2]])
    expect(s.at(2, 2)).toBe(0)
  })

  it('previews shapes live and commits only the final one', () => {
    const s = studio()
    s.drag('rectangle', [
      [0, 0],
      [6, 6],
      [2, 2]
    ])
    expect(s.at(2, 2)).toBe(RED)
    expect(s.at(6, 6)).toBe(0)
    expect(s.at(1, 1)).toBe(0)
    s.document.undo()
    expect(s.at(0, 0)).toBe(0)
  })

  it('fills a contiguous region within the selection', () => {
    const s = studio()
    s.drag('line', [
      [0, 3],
      [7, 3]
    ])
    s.drag('bucket', [[0, 0]], { button: 'secondary' })
    expect(s.at(5, 1)).toBe(BLUE)
    expect(s.at(5, 5)).toBe(0)
    s.select(Selection.rect(8, 8, { x: 0, y: 5, width: 2, height: 2 }))
    s.drag('bucket', [[0, 6]])
    expect(s.at(1, 6)).toBe(RED)
    expect(s.at(3, 6)).toBe(0)
  })

  it('reports a fill on release so the host commits it as one step', () => {
    const s = studio()
    expect(s.session.down('bucket', s.pointer(0, 0))).toBe(true)
    // The fill shows at once, before the release commits it.
    expect(s.at(4, 4)).toBe(RED)
    const change = s.session.up()
    expect(change?.pixels.length).toBeGreaterThan(0)
    expect(s.document.canUndo).toBe(true)
    s.document.undo()
    expect(s.at(4, 4)).toBe(0)
    expect(s.document.canUndo).toBe(false)
  })

  it('puts the pixels back when a fill press is cancelled', () => {
    const s = studio()
    s.session.down('bucket', s.pointer(0, 0))
    s.session.cancel()
    expect(s.at(4, 4)).toBe(0)
    expect(s.document.canUndo).toBe(false)
  })

  it('picks the composited color with the pick tool and Alt', () => {
    const s = studio()
    s.drag('pencil', [[2, 2]])
    s.drag('pick', [[2, 2]])
    s.drag('pencil', [[0, 0]], { alt: true })
    expect(s.picked).toEqual([RED, 0])
    expect(s.at(0, 0)).toBe(0)
  })

  it('does not select pixels when the marquee stays left of the canvas', () => {
    const s = studio()
    s.drag('marquee', [
      [-3, 0],
      [-2, 0]
    ])
    expect(s.selection()).toBeNull()
  })

  it.each([true, false])('respects selection gaps when filling (contiguous=%s)', contiguous => {
    const s = studio(3, 1, { contiguous })
    s.drag('marquee', [[0, 0]], { shift: true })
    s.drag('marquee', [[2, 0]], { shift: true })
    s.drag('bucket', [[0, 0]])
    expect(s.at(0, 0)).toBe(RED)
    expect(s.at(1, 0)).toBe(0)
    expect(s.at(2, 0)).toBe(contiguous ? 0 : RED)
  })

  it('selects with the marquee, adding with Shift and clearing on click', () => {
    const s = studio()
    s.drag('marquee', [
      [1, 1],
      [2, 2]
    ])
    expect(s.selection()?.bounds).toEqual({ x: 1, y: 1, width: 2, height: 2 })
    s.drag('marquee', [[5, 5]], { shift: true })
    expect(s.selection()?.contains(5, 5)).toBe(true)
    s.drag('marquee', [[0, 7]])
    expect(s.selection()).toBeNull()
  })

  it('selects matching colors with the wand', () => {
    const s = studio()
    s.drag('pencil', [
      [0, 0],
      [1, 0]
    ])
    s.drag('wand', [[0, 0]])
    expect(s.selection()?.bounds).toEqual({ x: 0, y: 0, width: 2, height: 1 })
  })

  it('moves the selected pixels and the selection together', () => {
    const s = studio()
    s.drag('pencil', [[1, 1]])
    s.select(Selection.rect(8, 8, { x: 1, y: 1, width: 1, height: 1 }))
    s.drag('move', [
      [1, 1],
      [5, 5],
      [3, 4]
    ])
    expect(s.at(1, 1)).toBe(0)
    expect(s.at(5, 5)).toBe(0)
    expect(s.at(3, 4)).toBe(RED)
    expect(s.selection()?.bounds).toEqual({ x: 3, y: 4, width: 1, height: 1 })
    s.document.undo()
    expect(s.at(1, 1)).toBe(RED)
  })

  it('steps through the palette with the shading ink', () => {
    const s = studio(8, 8, { ink: 'shading' })
    const gesture = s.document.begin('Seed')
    gesture.pixels('l1', 'f1')!.set(0, 0, s.palette[1]!)
    gesture.commit()
    s.drag('pencil', [[0, 0]])
    expect(s.at(0, 0)).toBe(s.palette[2])
    s.drag('pencil', [[0, 0]], { button: 'secondary' })
    s.drag('pencil', [[0, 0]], { button: 'secondary' })
    expect(s.at(0, 0)).toBe(s.palette[0])
    s.drag('pencil', [[3, 3]])
    expect(s.at(3, 3)).toBe(0)
  })

  it('keeps transparency with the lock-alpha ink', () => {
    const s = studio(8, 8, { ink: 'lockAlpha' })
    s.drag('pencil', [[0, 0]])
    expect(s.at(0, 0)).toBe(0)
  })

  it('will not paint a locked layer and cancels cleanly', () => {
    const s = studio()
    s.document.apply({ kind: 'updateLayer', layerId: 'l1', props: { locked: true } })
    expect(s.session.down('pencil', s.pointer(0, 0))).toBe(false)
    s.document.apply({ kind: 'updateLayer', layerId: 'l1', props: { locked: false } })
    s.session.down('pencil', s.pointer(0, 0))
    s.session.cancel()
    expect(s.at(0, 0)).toBe(0)
    expect(s.document.undoLabel).toBe('updateLayer')
  })

  it('reports dirty regions for the renderer', () => {
    const s = studio()
    s.session.down('pencil', s.pointer(2, 3))
    expect(s.session.takeDirty()).toEqual({ x: 2, y: 3, width: 1, height: 1 })
    expect(s.session.takeDirty()).toBeNull()
    s.session.up()
  })
})

describe('lasso and gradient', () => {
  it('selects the inside of a lasso outline, outline included', () => {
    const s = studio(10, 10)
    s.drag('lasso', [
      [1, 1],
      [8, 1],
      [8, 8],
      [1, 8]
    ])
    const selection = s.selection()!
    expect(selection.bounds).toEqual({ x: 1, y: 1, width: 8, height: 8 })
    expect(selection.contains(4, 4)).toBe(true)
    expect(selection.contains(0, 0)).toBe(false)
  })

  it('selects a triangle and ignores a lasso that is only a click', () => {
    const s = studio(10, 10)
    s.drag('lasso', [
      [0, 0],
      [9, 0],
      [0, 9]
    ])
    expect(s.selection()!.contains(2, 2)).toBe(true)
    expect(s.selection()!.contains(8, 8)).toBe(false)
    s.drag('lasso', [[5, 5]])
    expect(s.selection()).toBeNull()
  })

  it('draws the selected gradient colors after switching from shading ink', () => {
    const s = studio(3, 1, { ink: 'shading' })
    s.drag('gradient', [
      [0, 0],
      [2, 0]
    ])
    expect(s.at(0, 0)).toBe(RED)
    expect(s.at(2, 0)).toBe(BLUE)
  })

  it('draws a gradient from the primary to the secondary color, as one step', () => {
    const s = studio(8, 1)
    s.drag('gradient', [
      [0, 0],
      [7, 0]
    ])
    expect(s.at(0, 0)).toBe(RED)
    expect(s.at(7, 0)).toBe(BLUE)
    const middle = s.at(3, 0)!
    expect(middle & 0xff).toBeGreaterThan(0)
    expect((middle >>> 16) & 0xff).toBeGreaterThan(0)
    s.document.undo()
    expect(s.at(3, 0)).toBe(0)
  })

  it('dithers a gradient between the two colors only', () => {
    const s = studio(8, 4, { dither: true })
    s.drag('gradient', [
      [0, 0],
      [7, 0]
    ])
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 8; x++) expect([RED, BLUE]).toContain(s.at(x, y))
  })

  it('keeps a gradient inside the selection', () => {
    const s = studio(8, 8)
    s.select(Selection.rect(8, 8, { x: 2, y: 2, width: 2, height: 2 }))
    s.drag('gradient', [
      [0, 0],
      [7, 7]
    ])
    expect(s.at(0, 0)).toBe(0)
    expect(s.at(2, 2)).not.toBe(0)
  })
})

/** Outline segments as text, in a fixed order. */
function segments(selection: Selection): string[] {
  const outline = selection.outline()
  return Array.from({ length: outline.length / 4 }, (_, index) =>
    outline.subarray(index * 4, index * 4 + 4).join(',')
  ).sort()
}

describe('Selection', () => {
  it('outlines a selection with one segment per straight run', () => {
    const selection = Selection.rect(4, 4, { x: 1, y: 1, width: 2, height: 1 })!
    expect(segments(selection)).toEqual(['1,1,1,2', '1,1,3,1', '1,2,3,2', '3,1,3,2'])
    // Touching the canvas edges.
    expect(segments(Selection.all(4, 4))).toEqual(['0,0,0,4', '0,0,4,0', '0,4,4,4', '4,0,4,4'])
  })

  it('outlines holes, corners and scattered pixels exactly', () => {
    const size = 9
    for (let seed = 1; seed <= 40; seed++) {
      let state = seed * 7919
      const mask = new Uint8Array(size * size).map(() => {
        state = (state * 1103515245 + 12345) >>> 0
        return (state >>> 16) & 1
      })
      const selection = Selection.fromMask(size, size, mask)!
      const expected: string[] = []
      for (let y = 0; y <= size; y++)
        for (let x = 0; x <= size; x++) {
          if (selection.contains(x, y) !== selection.contains(x, y - 1))
            expected.push(`${x},${y},${x + 1},${y}`)
          if (selection.contains(x, y) !== selection.contains(x - 1, y))
            expected.push(`${x},${y},${x},${y + 1}`)
        }
      const units: string[] = []
      const outline = selection.outline()
      for (let index = 0; index < outline.length; index += 4) {
        const [x1, y1, x2, y2] = outline.subarray(index, index + 4) as unknown as number[]
        for (let x = x1!; x < x2!; x++) units.push(`${x},${y1},${x + 1},${y1}`)
        for (let y = y1!; y < y2!; y++) units.push(`${x1},${y},${x1},${y + 1}`)
      }
      expect(units.sort()).toEqual(expected.sort())
    }
  })

  it('inverts and translates', () => {
    const selection = Selection.rect(4, 4, { x: 0, y: 0, width: 4, height: 2 })!
    expect(selection.invert()?.bounds).toEqual({ x: 0, y: 2, width: 4, height: 2 })
    expect(selection.translate(0, 3)?.bounds).toEqual({ x: 0, y: 3, width: 4, height: 1 })
  })
})
