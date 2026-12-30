import { expect, it } from 'vite-plus/test'
import type { CompletionItems } from '@salpland/pegea-lsp'
import { binaryAnswer, completionCommand, editorCommand, tokenAnswer } from './lspBinary'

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

/** Writes a menu as `crates/lsp/src/handlers/completion/packed.rs` does. */
function menu(
  shapes: unknown[],
  items: [shape: number, label: string, detail?: string][],
  { flags = 0, offset = 0 } = {}
): Uint8Array {
  const encoder = new TextEncoder()
  const json = encoder.encode(JSON.stringify(shapes))
  const text = encoder.encode(
    items.map(([, label]) => label).join('') + items.map(([, , detail = '']) => detail).join('')
  )
  const at = 24 + 16 * items.length
  const bytes = new Uint8Array(offset + at + json.length + text.length).subarray(offset)
  const view = new DataView(bytes.buffer, offset)
  bytes.set([255, 3, 1, 1, 0, 0, flags])
  view.setUint32(8, 9, true)
  view.setUint32(12, 1, true)
  view.setUint32(16, items.length, true)
  view.setUint32(20, json.length, true)
  let label = 0
  let detail = 0
  items.forEach(([shape, name, about = ''], index) => {
    const row = [shape, (label += name.length), detail, (detail += about.length)]
    row.forEach((word, column) =>
      view.setUint32(24 + 4 * (column * items.length + index), word, true)
    )
  })
  bytes.set(json, at)
  bytes.set(text, at + json.length)
  return bytes
}

it('asks for a menu with its trigger', () => {
  const position = { line: 2, character: 4 }
  const bytes = completionCommand('file:///a', position, 7, 2, ':')!
  expect([...bytes.slice(0, 26)]).toEqual([
    255, 3, 7, 0, 0, 0, 2, 0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0, 58, 0, 0, 0, 9, 0, 0, 0
  ])
  expect([...completionCommand('file:///a', position, 7)!.slice(14, 22)]).toEqual([
    1, 0, 0, 0, 0, 0, 0, 0
  ])
})

it('makes the items of a packed menu from their shapes', () => {
  const range = { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } }
  const shapes = [
    { item: { label: '', kind: 10, textEdit: { range, newText: '' } }, text: ['"', '": $1'] },
    { item: { label: '', sortText: 'x' }, text: ['whole', null], filter: ['"', '"'] },
    { item: { label: '', kind: 3 } }
  ]
  const data = (index: number) => ({ $salp: [2 ** 32 + 9, index] })
  for (const offset of [0, 1, 4]) {
    const bytes = menu(
      shapes,
      [
        [0, '\ufeff😀雪', 'Two\nlines 雪'],
        [1, 'b$&'],
        [0, 'c', 'C'],
        [2, 'd']
      ],
      { flags: 3, offset }
    )
    const { id, result } = binaryAnswer(bytes)
    const items = result.items as CompletionItems
    expect(id).toBe(257)
    expect(result.isIncomplete).toBe(true)
    expect(items.isSorted).toBe(true)
    expect(items.names).toEqual(['\ufeff😀雪', '"b$&"', 'c', 'd'])
    expect(items.shapeAt!(0)).toBe(items.shapeAt!(2))
    expect(Array.from({ length: items.length + 1 }, (_, index) => items.at(index))).toEqual([
      {
        label: '\ufeff😀雪',
        kind: 10,
        detail: 'Two\nlines 雪',
        textEdit: { range, newText: '"\ufeff😀雪": $1' },
        data: data(0)
      },
      { label: 'b$&', sortText: 'x', insertText: 'whole', filterText: '"b$&"', data: data(1) },
      {
        label: 'c',
        kind: 10,
        detail: 'C',
        textEdit: { range, newText: '"c": $1' },
        data: data(2)
      },
      { label: 'd', kind: 3, data: data(3) },
      undefined
    ])
  }
  const empty = binaryAnswer(menu([], [])).result
  expect(empty.isIncomplete).toBe(false)
  expect(empty.items).toHaveLength(0)
  const bytes = menu(shapes, [[2, 'd']])
  for (const length of [2, 23, 30, 60])
    expect(() => binaryAnswer(bytes.subarray(0, length))).toThrow()
})
