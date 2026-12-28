import { expect, it } from 'vitest'
import { savedScroll, savedSelection } from './viewState'

it('reads a selection only if it fits the text', () => {
  const ranges = [
    { anchor: 4, head: 2 },
    { anchor: 6, head: 6 }
  ]
  expect(savedSelection({ ranges, main: 1 }, 6)).toMatchObject({ ranges, main: 1 })
  expect(savedSelection({ ranges, main: 7 }, 6)).toMatchObject({ main: 0 })
  expect(savedSelection({ ranges }, 5)).toBeNull()
  for (const saved of [null, {}, { ranges: [] }, { ranges: [{ anchor: -1, head: 0 }] }, 'x'])
    expect(savedSelection(saved, 9)).toBeNull()
})

it('reads a scroll position only if it is complete', () => {
  expect(savedScroll({ line: 3, offset: 0.5, left: 0 })).toEqual({ line: 3, offset: 0.5, left: 0 })
  expect(savedScroll({ line: 3 })).toBeNull()
})
