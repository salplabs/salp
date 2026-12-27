import { expect, it } from 'vite-plus/test'
import { searchMatchColumnsFromMatches, searchMatchesFromColumns } from './searchMatchColumns'

it('round-trips search hits through columnar packing with a shared path table', () => {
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
  const columns = searchMatchColumnsFromMatches(matches)
  expect(columns.paths).toEqual(['BP/a.json', 'RP/b.json'])
  expect(columns.pathIndex).toEqual([0, 0, 1])
  expect(searchMatchesFromColumns(columns)).toEqual(matches)
})
