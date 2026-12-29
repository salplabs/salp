import { expect, it } from 'vite-plus/test'
import { editorCommand, tokenAnswer } from './lspBinary'

it('preserves UTF-16 columns and UTF-8 bytes in the edit command', () => {
  const range = { start: { line: 2, character: 4 }, end: { line: 3, character: 0 } }
  const uri = 'file:///雪'
  const edit = editorCommand(uri, range, -2, '😀')!
  expect([...edit.slice(0, 26)]).toEqual([
    255, 1, 254, 255, 255, 255, 2, 0, 0, 0, 4, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 11, 0, 0, 0
  ])
  expect(new TextDecoder().decode(edit.slice(26))).toBe(uri + '😀')
  expect(editorCommand(uri, range, 2 ** 32)).toBeUndefined()
  expect(editorCommand(uri, range, 1, '\ud800')).toBeUndefined()
})
it('reads packed token words from unaligned frame blobs without truncating', () => {
  for (const width of [1, 2, 4] as const) {
    for (const offset of [0, 1, 2]) {
      const header = width === 4 ? 8 : 6
      const buffer = new Uint8Array(offset + header + width * 5).subarray(offset)
      buffer.set([255, width, 1, 1, 0, 0])
      buffer.fill(255, header)
      const answer = tokenAnswer(buffer)
      expect(answer.id).toBe(257)
      expect([...answer.result.data]).toEqual(Array(5).fill(2 ** (8 * width) - 1))
      if (width === 1 || offset === 0) expect(answer.result.data.buffer).toBe(buffer.buffer)
    }
  }
  for (const invalid of [[255], [255, 3, 0, 0, 0, 0], [255, 1, 0, 0, 0, 0, 1]])
    expect(() => tokenAnswer(Uint8Array.from(invalid))).toThrow()
})
