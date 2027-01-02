import { describe, expect, it, vi } from 'vitest'
import { createLineTool, createPencilTool } from './drawTools'
import {
  normalizeToolOptions,
  type StudioToolOptions,
  type ToolHost,
  type ToolPointer
} from './toolTypes'
import { boxContains, type Cell, type StudioBlock } from '../engine/studioTypes'

const stone: StudioBlock = { name: 'minecraft:stone', states: {}, version: 18168865 }
const dirt: StudioBlock = { name: 'minecraft:dirt', states: {}, version: 18168865 }

function setup(mode: StudioToolOptions['pencil']['mode'] = 'place') {
  const options = normalizeToolOptions({ pencil: { mode } })
  const host: ToolHost = {
    options: () => options,
    activeBlock: () => dirt,
    blockAt: cell => (cell.x === 0 && cell.y === 0 && cell.z === 0 ? stone : null),
    canEdit: cell => boxContains({ min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 2, z: 2 } }, cell),
    commit: vi.fn(async edits => edits.length),
    setPreview: vi.fn(),
    selection: () => null,
    setSelection: vi.fn(),
    handleAt: () => null,
    setActiveHandle: vi.fn(),
    setHint: vi.fn(),
    notify: vi.fn(),
    pickBlock: vi.fn(),
    rayAxis: () => null
  }
  return { host, tool: createPencilTool(host) }
}

function pointer(adjacent: Cell, shift = false): ToolPointer {
  return {
    clientX: 0,
    clientY: 0,
    shift,
    primary: true,
    clicks: 1,
    ray: { origin: { x: -2, y: 0.5, z: 0.5 }, direction: { x: 1, y: 0, z: 0 } },
    hit: { cell: { x: 0, y: 0, z: 0 }, adjacent, face: 'west', distance: 2 },
    plane: null,
    planeAxis: 'y'
  }
}

describe('pencil placement', () => {
  it('publishes one complete preview per move and commits the stroke once', () => {
    const { host, tool } = setup()
    const end = pointer({ x: 2, y: 1, z: 0 })
    tool.pointerDown!(pointer({ x: 0, y: 1, z: 0 }))
    expect(host.setPreview).toHaveBeenCalledOnce()
    tool.pointerMove!(end, true)
    expect(host.setPreview).toHaveBeenCalledTimes(2)
    const cells = [0, 1, 2].map(x => ({ x, y: 1, z: 0 }))
    expect(host.setPreview).toHaveBeenLastCalledWith({ cells, block: dirt })
    tool.pointerUp!(end)
    expect(host.commit).toHaveBeenCalledExactlyOnceWith(
      cells.map(cell => ({ ...cell, block: dirt })),
      'Place',
      'place'
    )
  })

  it.each([
    [
      { x: -1, y: 0, z: 0 },
      { x: 0, y: 1, z: 0 }
    ],
    [
      { x: -1, y: 0, z: 0 },
      { x: 0, y: 0, z: 1 }
    ],
    [
      { x: 0, y: -1, z: 0 },
      { x: 0, y: 0, z: 1 }
    ]
  ])('preserves a boundary block when dragging from %j to %j', (from, to) => {
    const { host, tool } = setup()
    tool.pointerDown!(pointer(from))
    tool.pointerMove!(pointer(to), true)
    tool.pointerUp!(pointer(to))
    expect(host.commit).toHaveBeenCalledExactlyOnceWith([{ ...to, block: dirt }], 'Place', 'place')
  })

  it('preserves occupied cells along Shift-click placement lines', () => {
    const { host, tool } = setup()
    const from = pointer({ x: -1, y: 0, z: 0 })
    const to = pointer({ x: 1, y: 0, z: 0 }, true)
    tool.pointerDown!(from)
    tool.pointerUp!(from)
    tool.pointerDown!(to)
    tool.pointerUp!(to)
    expect(host.commit).toHaveBeenCalledExactlyOnceWith(
      [{ x: 1, y: 0, z: 0, block: dirt }],
      'Place',
      'place'
    )
  })

  it.each(['paint', 'erase'] as const)('still allows %s on an occupied boundary cell', mode => {
    const { host, tool } = setup(mode)
    const event = pointer({ x: -1, y: 0, z: 0 })
    tool.pointerDown!(event)
    tool.pointerUp!(event)
    expect(host.commit).toHaveBeenCalledExactlyOnceWith(
      [{ x: 0, y: 0, z: 0, block: mode === 'erase' ? null : dirt }],
      mode === 'erase' ? 'Erase' : 'Paint'
    )
  })
})

it('keeps the first line endpoint through movement within its cell', () => {
  const { host } = setup()
  const tool = createLineTool(host)
  const start = pointer({ x: 1, y: 0, z: 0 })
  const end = pointer({ x: 2, y: 0, z: 0 })
  tool.pointerDown!(start)
  tool.pointerMove!({ ...start, clientX: 1 }, true)
  tool.pointerUp!(start)
  expect(host.commit).not.toHaveBeenCalled()
  tool.pointerDown!(end)
  expect(host.commit).toHaveBeenCalledWith(
    [
      { x: 1, y: 0, z: 0, block: dirt },
      { x: 2, y: 0, z: 0, block: dirt }
    ],
    'Line'
  )
})
