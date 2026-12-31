import { describe, expect, it, vi } from 'vitest'
import type {
  WorldBlockEditInput,
  WorldDimension,
  WorldPreviewSession
} from '@salplabs/ide-runtime/protocol'
import {
  WorldDraftJournal,
  parseWorldDraft,
  sameWorldDraftCell,
  worldDraftCellKey
} from './worldDraft'

const stone = { name: 'minecraft:stone', states: {}, version: 1 }
const gold = { name: 'minecraft:gold_block', states: {}, version: 1 }
const pos = { x: -17, y: 64, z: 0 }
const before = {
  ...pos,
  block: stone,
  voxelData: { positionData: [10, 0, 0], entities: [[10, 1, 2]] }
}

function session(initial: WorldBlockEditInput = before) {
  let current = structuredClone(initial)
  const readBlocks = vi.fn(async () => ({
    palette: [current.block!],
    indices: [0],
    voxelData: { 0: current.voxelData! }
  }))
  return {
    host: { readBlocks } as unknown as WorldPreviewSession,
    set: (value: WorldBlockEditInput) => {
      current = structuredClone(value)
    },
    readBlocks
  }
}

describe('world draft journal', () => {
  it('retains the first baseline and reads final authoritative NBT after repeated edits', async () => {
    const fixture = session()
    const journal = new WorldDraftJournal()
    const first = { ...pos, block: gold }
    await journal.rememberBefore(fixture.host, [first], 'overworld')
    journal.markChanged([first], 'overworld')
    fixture.set({ ...pos, block: gold, voxelData: { entities: [[10, 3, 4]] } })
    await journal.rememberBefore(fixture.host, [first], 'overworld')
    fixture.set({
      ...pos,
      block: stone,
      voxelData: { entities: [[10, 5, 6]], positionData: [10, 7, 8] }
    })
    const draft = await journal.capture(fixture.host, 'worlds/demo')
    expect(draft.cells).toEqual([
      {
        dimension: 'overworld',
        before,
        after: {
          ...pos,
          block: stone,
          voxelData: { entities: [[10, 5, 6]], positionData: [10, 7, 8] }
        }
      }
    ])
    expect(parseWorldDraft(draft, 'worlds/demo')).toEqual(draft)
    expect(parseWorldDraft(draft, 'worlds/other')).toBeNull()
  })

  it('coalesces concurrent baseline reads and clears clean or reverted drafts', async () => {
    const fixture = session()
    const journal = new WorldDraftJournal()
    await Promise.all([
      journal.rememberBefore(fixture.host, [before], 'overworld'),
      journal.rememberBefore(fixture.host, [before], 'overworld')
    ])
    expect(fixture.readBlocks).toHaveBeenCalledOnce()
    journal.markChanged([before], 'overworld')
    expect((await journal.capture(fixture.host, 'worlds/demo')).cells).toEqual([])
    journal.clear()
    expect((await journal.capture(fixture.host, 'worlds/demo')).cells).toEqual([])
  })

  it('reads columns concurrently and forgets the baselines of a failed batch', async () => {
    let active = 0
    let peak = 0
    let failing = true
    const readBlocks = vi.fn(async ([x]: number[]) => {
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--
      if (failing && x === 32) throw new Error('read failed')
      return { palette: [stone], indices: [0] }
    })
    const host = { readBlocks } as unknown as WorldPreviewSession
    const edits = Array.from({ length: 12 }, (_, index) => ({ x: index * 16, y: 0, z: 0 }))
    const journal = new WorldDraftJournal()
    await expect(journal.rememberBefore(host, edits, 'overworld')).rejects.toThrow('read failed')
    expect(peak).toBe(8)
    failing = false
    readBlocks.mockClear()
    await journal.rememberBefore(host, edits, 'overworld')
    expect(readBlocks).toHaveBeenCalledTimes(12)
    journal.markChanged(edits, 'overworld')
    readBlocks.mockImplementation(async () => ({ palette: [gold], indices: [0] }))
    const { cells } = await journal.capture(host, 'worlds/demo')
    expect(cells.map(cell => cell.before)).toEqual(
      edits.map(edit => ({ ...edit, block: stone, voxelData: {} }))
    )
  })

  it('rejects malformed or duplicate coordinates and pending coordinate transforms', () => {
    const cell = {
      dimension: 'overworld' as WorldDimension,
      before,
      after: { ...before, block: gold }
    }
    const draft = { version: 1, worldPath: 'worlds/demo', cells: [cell] }
    expect(parseWorldDraft({ ...draft, cells: [cell, cell] }, 'worlds/demo')).toBeNull()
    expect(
      parseWorldDraft(
        { ...draft, cells: [{ ...cell, after: { ...cell.after, x: 2 } }] },
        'worlds/demo'
      )
    ).toBeNull()
    expect(
      parseWorldDraft(
        {
          ...draft,
          cells: [{ ...cell, after: { ...cell.after, voxelData: { entities: [[256]] } } }]
        },
        'worlds/demo'
      )
    ).toBeNull()
    expect(
      sameWorldDraftCell(before, {
        ...before,
        voxelData: { ...before.voxelData, entities: [[10, 1, 3]] }
      })
    ).toBe(false)
    expect(worldDraftCellKey(before, 'nether')).not.toEqual(worldDraftCellKey(before, 'overworld'))
  })
})
