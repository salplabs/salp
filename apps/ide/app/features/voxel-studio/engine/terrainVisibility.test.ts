import { describe, expect, it } from 'vitest'
import {
  ALL_FACES_CONNECTED,
  DistanceOrder,
  buildSectionGrid,
  facePairBit,
  walkVisibleSections
} from './terrainVisibility'

type Section = { at: [number, number, number]; visibility: number }

function walk(
  sections: Section[],
  start: [number, number, number],
  inFrustum = (_x: number, _y: number, _z: number) => true
) {
  const grid = buildSectionGrid(
    sections.map((_, id) => id),
    id => sections[id]!.at
  )!
  const seen: number[] = []
  walkVisibleSections(
    grid,
    start,
    id => sections[id]!.visibility,
    inFrustum,
    id => seen.push(id),
    { visited: new Uint8Array(0), queue: new Int32Array(0) }
  )
  return seen
}

describe('section occlusion walk', () => {
  it('matches the Rust face pair numbering', () => {
    const bits = new Set<number>()
    for (let a = 0; a < 6; a++)
      for (let b = a + 1; b < 6; b++) {
        expect(facePairBit(a, b)).toBe(facePairBit(b, a))
        bits.add(facePairBit(a, b))
      }
    expect([...bits].sort((a, b) => a - b)).toEqual(Array.from({ length: 15 }, (_, i) => i))
  })

  it('hides sections behind a solid wall', () => {
    // A row along +x: camera, solid, hidden.
    const sections: Section[] = [
      { at: [0, 0, 0], visibility: ALL_FACES_CONNECTED },
      { at: [1, 0, 0], visibility: 0 },
      { at: [2, 0, 0], visibility: ALL_FACES_CONNECTED }
    ]
    // Going around through open cells would need a step back towards the
    // camera's row, which the walk never takes.
    const seen = walk(sections, [0, 0, 0])
    expect(seen.sort()).toEqual([0, 1])
    // Enclosed by solid sections, the one behind the wall stays hidden while
    // the wall itself is drawn.
    const boxed = walk(
      [
        ...sections,
        ...[-1, 0, 1, 2, 3].flatMap(x =>
          [
            [x, 1, 0],
            [x, -1, 0],
            [x, 0, 1],
            [x, 0, -1]
          ].map(at => ({ at: at as [number, number, number], visibility: 0 }))
        ),
        { at: [-1, 0, 0], visibility: 0 },
        { at: [3, 0, 0], visibility: 0 }
      ],
      [0, 0, 0]
    )
    expect(boxed).toContain(1)
    expect(boxed).not.toContain(2)
  })

  it('sees through a section whose entry and exit faces connect', () => {
    const tunnel = 1 << facePairBit(0, 1)
    const sections: Section[] = [
      { at: [0, 0, 0], visibility: ALL_FACES_CONNECTED },
      { at: [1, 0, 0], visibility: tunnel },
      { at: [2, 0, 0], visibility: ALL_FACES_CONNECTED }
    ]
    const box = (x: number) =>
      [
        [x, 1, 0],
        [x, -1, 0],
        [x, 0, 1],
        [x, 0, -1]
      ].map(at => ({ at: at as [number, number, number], visibility: 0 }))
    const enclosed = [...sections, ...[0, 1, 2, 3].flatMap(box), { at: [3, 0, 0], visibility: 0 }]
    expect(walk(enclosed as Section[], [0, 0, 0])).toContain(2)
    // The same section turned by 90°: no line of sight.
    enclosed[1] = { at: [1, 0, 0], visibility: 1 << facePairBit(4, 5) }
    expect(walk(enclosed as Section[], [0, 0, 0])).not.toContain(2)
  })

  it('never walks back towards the camera and respects the frustum', () => {
    const sections: Section[] = Array.from({ length: 5 }, (_, x) => ({
      at: [x - 2, 0, 0] as [number, number, number],
      visibility: ALL_FACES_CONNECTED
    }))
    // Only x >= 0 is in front of the camera.
    const seen = walk(sections, [0, 0, 0], x => x >= 0)
    expect(seen.sort()).toEqual([2, 3, 4])
  })

  it('falls back to the frustum when the camera is outside the grid', () => {
    const sections: Section[] = [
      { at: [0, 0, 0], visibility: 0 },
      { at: [5, 0, 0], visibility: 0 }
    ]
    expect(walk(sections, [100, 0, 0], x => x < 3)).toEqual([0])
  })

  it('still occludes underground sections when flying above the grid', () => {
    // 3×3 solid surface cap at y=1 over an enclosed underground room at y=0,
    // surrounded by solid side walls so the sky cannot sneak in from the side.
    const sections: Section[] = []
    for (let x = -1; x <= 1; x++) {
      for (let z = -1; z <= 1; z++) {
        sections.push({ at: [x, 1, z], visibility: 0 })
        sections.push({ at: [x, 0, z], visibility: x === 0 && z === 0 ? ALL_FACES_CONNECTED : 0 })
      }
    }
    const undergroundId = sections.findIndex(
      section => section.at[0] === 0 && section.at[1] === 0 && section.at[2] === 0
    )
    const capId = sections.findIndex(
      section => section.at[0] === 0 && section.at[1] === 1 && section.at[2] === 0
    )
    const seen = walk(sections, [0, 5, 0])
    expect(seen).toContain(capId)
    expect(seen).not.toContain(undergroundId)
    // Nearest surface cap directly under the camera is drawn before outer corners.
    const cornerId = sections.findIndex(
      section => section.at[0] === 1 && section.at[1] === 1 && section.at[2] === 1
    )
    expect(seen.indexOf(capId)).toBeLessThan(seen.indexOf(cornerId))
    // Opening a shaft through the cap exposes the underground section.
    sections[capId] = { at: [0, 1, 0], visibility: 1 << facePairBit(2, 3) }
    expect(walk(sections, [0, 5, 0])).toContain(undergroundId)
  })
})

it('avoids creating a giant mostly empty walk grid during a teleport', () => {
  expect(buildSectionGrid([0, 1], id => [id * 100000, 0, 0])).toBeNull()
})

it('uses one packed queue word per visit and reuses the allocation', () => {
  const grid = buildSectionGrid([0], () => [0, 0, 0])!
  const scratch = { visited: new Uint8Array(0), queue: new Int32Array(0) }
  const visible: number[] = []
  const run = () =>
    walkVisibleSections(
      grid,
      [0, 0, 4],
      () => 0,
      () => true,
      id => visible.push(id),
      scratch
    )
  run()
  const queue = scratch.queue
  expect(queue.length).toBe(27 + 5)
  run()
  expect(scratch.queue).toBe(queue)
  expect(visible).toEqual([0, 0])
})

it('orders sparse section ids stably across capacity growth and shrinking frames', () => {
  const order = new DistanceOrder()
  for (const n of [0, 1, 16, 17, 64, 65, 1237, 49, 3]) {
    order.length = 0
    const list = Array.from({ length: n }, (_, i) => ({ id: 900000 - i, key: (i * 17) % 37 }))
    for (const entry of list) order.push(entry.id, entry.key)
    order.sort()
    expect(Array.from({ length: n }, (_, i) => order.at(i))).toEqual(
      list.sort((a, b) => a.key - b.key).map(item => item.id)
    )
  }
})
