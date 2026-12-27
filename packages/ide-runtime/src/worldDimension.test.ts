import { expect, it } from 'vite-plus/test'
import { HostFailure } from './protocol'
import { dimensionId } from './worldPreview'

it.each([
  ['overworld', 0],
  ['nether', 1],
  ['the_end', 2],
  ['42', 42],
  ['-3', -3],
  ['+7', 7],
  ['01', 1],
  ['2147483647', 2147483647],
  ['-2147483648', -2147483648]
])('resolves the complete dimension identifier %s', (dimension, expected) => {
  expect(dimensionId(dimension)).toBe(expected)
})

it.each(['', 'typo', '1tail', '2.5', '1e2', '0x10', 'Infinity', '2147483648', '-2147483649'])(
  'rejects invalid dimension %s instead of redirecting world operations',
  dimension => {
    expect(() => dimensionId(dimension)).toThrow(HostFailure)
    expect(() => dimensionId(dimension)).toThrow(expect.objectContaining({ code: 'invalid-input' }))
  }
)
