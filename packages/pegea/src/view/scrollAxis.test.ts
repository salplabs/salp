import { expect, it } from 'vite-plus/test'
import { ScrollAxis } from './scrollAxis'

const scaled = () => {
  const axis = new ScrollAxis(1_000_000)
  axis.resize(100_000_000, 1000)
  return axis
}

it('leaves documents that fit to the browser', () => {
  const axis = new ScrollAxis(1_000_000)
  expect(axis.resize(5000, 1000)).toBeNull()
  expect(axis.scrolled(1200)).toBeNull()
  expect([axis.offset, axis.base, axis.elementSize]).toEqual([1200, 0, 5000])
})

it('scrolls large documents by the same distance as the page', () => {
  const axis = scaled()
  axis.scrolled(500_000)
  const { offset } = axis
  expect(offset / 100_000_000).toBeCloseTo(0.5, 2)
  expect(axis.scrolled(500_300)).toBeNull()
  expect(axis.offset).toBe(offset + 300)
})

it('reaches both ends with the scrollbar', () => {
  const axis = scaled()
  axis.scrolled(999_000)
  expect(axis.offset).toBe(99_999_000)
  axis.scrolled(0)
  expect(axis.offset).toBe(0)
})

it('makes room to keep scrolling when the page ends before the document does', () => {
  const axis = scaled()
  axis.scrolled(7000)
  axis.scrolled(1500)
  const { offset } = axis
  const position = axis.scrolled(0)
  expect(position).toBeGreaterThan(1000)
  expect(axis.offset).toBe(offset - 1500)
})

it('never traps the position close to an end', () => {
  const axis = scaled()
  expect(axis.scrollTo(30)).toBe(30)
  expect(axis.scrollTo(99_998_970)).toBe(998_970)
  expect(axis.offset).toBe(99_998_970)
})

it('stays inside a document that shrinks', () => {
  const axis = scaled()
  axis.scrollTo(50_000_000)
  expect(axis.resize(3000, 1000)).toBe(2000)
  expect([axis.offset, axis.base]).toEqual([2000, 0])
})
