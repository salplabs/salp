import { expect, it } from 'vitest'
import { parseJsonc } from './jsonc'

it('reads JSON with a byte order mark, comments and trailing commas', () => {
  expect(parseJsonc('\uFEFF{ // note\n "a": ["//", /* b */ 1,], }')).toEqual({ a: ['//', 1] })
})
