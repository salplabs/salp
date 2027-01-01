import { expect, it } from 'vite-plus/test'
import { searchMatchesFromColumns } from './searchMatchColumns'

it('expands search hits with a shared path table', () => {
  const matches = [
    {
      path: 'BP/a.json',
      line: 1,
      column: 2,
      endColumn: 5,
      preview: 'alpha',
      previewStartColumn: 1
    },
    {
      path: 'BP/a.json',
      line: 3,
      column: 1,
      endColumn: 4,
      preview: 'beta',
      previewTruncatedEnd: true
    },
    { path: 'RP/b.json', line: 9, column: 4, endColumn: 8, preview: 'gamma' }
  ]
  const columns = {
    paths: ['BP/a.json', 'RP/b.json'],
    pathIndex: [0, 0, 1],
    line: [1, 3, 9],
    column: [2, 1, 4],
    endColumn: [5, 4, 8],
    preview: ['alpha', 'beta', 'gamma'],
    previewStartColumn: [1, 0, 0],
    previewTruncatedEnd: [false, true, false]
  }
  expect(searchMatchesFromColumns(columns)).toEqual(matches)
})
