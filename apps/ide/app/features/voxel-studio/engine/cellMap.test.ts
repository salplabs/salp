import { expect, it } from 'vitest'
import { CellMap } from './cellMap'
import { sameBlock, type Cell } from './studioTypes'

it('matches a string-keyed Map in lookups and order while growing', () => {
  const cells = new CellMap<number>()
  const reference = new Map<string, number>()
  let value = 0
  const write = (cell: Cell) => {
    cells.set(cell, ++value)
    reference.set(`${cell.x},${cell.y},${cell.z}`, value)
  }
  for (let x = -20; x < 20; x++)
    for (let y = -4; y < 4; y++) for (let z = -20; z < 20; z++) write({ x, y, z })
  write({ x: 30_000_000, y: 319, z: -30_000_000 })
  // Rewrites keep their first position.
  write({ x: 0, y: 0, z: 0 })
  write({ x: -20, y: -4, z: -20 })
  expect(cells.size).toBe(reference.size)
  expect(cells.values).toEqual([...reference.values()])
  expect(cells.get({ x: 0, y: 0, z: 0 })).toBe(reference.get('0,0,0'))
  expect(cells.get({ x: 30_000_000, y: 319, z: -30_000_000 })).toBeDefined()
  expect(cells.get({ x: 20, y: 0, z: 0 })).toBeUndefined()
})

it('compares block states regardless of their key order', () => {
  const block = (states: Record<string, unknown>) => ({ name: 'a:b', states, version: 1 })
  expect(sameBlock(block({ a: 1, b: 2 }), block({ b: 2, a: 1 }))).toBe(true)
  expect(sameBlock(block({ a: 1 }), block({ a: 1, b: 2 }))).toBe(false)
  expect(sameBlock(block({ a: 1, b: 2 }), block({ a: 1 }))).toBe(false)
  expect(sameBlock(block({ a: 1 }), block({ a: 2 }))).toBe(false)
})
