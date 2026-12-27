import { expect, it } from 'vite-plus/test'
import { createWritingReader } from './writing'

it('reads the file being written from partial arguments and starts over with the next one', () => {
  const reader = createWritingReader()
  reader.push('{"edits":[{"path":"BP/a.json","contents":"{\\n  \\"a\\": 1')
  expect(reader.read()).toEqual({ path: 'BP/a.json', lines: 2, tail: '{\n  "a": 1' })
  reader.push('\\n}"},{"path":"RP/b.lang"')
  expect(reader.read()).toEqual({ path: 'RP/b.lang', lines: 0, tail: '' })
  reader.push(',"old_string":"x","new_string":"y')
  expect(reader.read()).toEqual({ path: 'RP/b.lang', lines: 1, tail: 'y' })
})
