import assert from 'node:assert/strict'
import { it } from 'vite-plus/test'
import { readingMinutes } from './readingTime.ts'

it('estimates how long a post takes to read', () => {
  const words = (count: number) => Array(count).fill('word').join(' ')
  assert.equal(readingMinutes(''), 1)
  assert.equal(readingMinutes(words(220)), 1)
  assert.equal(readingMinutes(words(1100)), 5)
  assert.equal(readingMinutes(`${words(220)}\n<BlogFigure\n alt="${words(900)}" />`), 1)
})
