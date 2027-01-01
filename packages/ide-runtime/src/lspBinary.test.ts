import { readdirSync } from 'node:fs'
import { expect, it } from 'vite-plus/test'
import type { CompletionItems } from '@salplabs/pegea-lsp'
import {
  decodeFrame,
  EDITOR_ANSWER_KIND,
  EDITOR_COLORS_HEADER,
  EDITOR_COLORS_WIDE_HEADER,
  EDITOR_COLORS_WORDS,
  EDITOR_MENU_COUNT,
  EDITOR_MENU_DETAIL_END,
  EDITOR_MENU_DETAIL_START,
  EDITOR_MENU_HEADER,
  EDITOR_MENU_LABEL_END,
  EDITOR_MENU_SHAPE,
  EDITOR_MENU_SHAPES_LENGTH,
  encodeFrame
} from '@salplabs/protocol'
import edits from '../../../crates/lsp/tests/editor_messages/edit.json'
import colorsRequests from '../../../crates/lsp/tests/editor_messages/colorsRequest.json'
import completionRequests from '../../../crates/lsp/tests/editor_messages/completionRequest.json'
import colorsAnswers from '../../../crates/lsp/tests/editor_messages/colorsAnswer.json'
import menus from '../../../crates/lsp/tests/editor_messages/menu.json'
import {
  binaryAnswer,
  completionCommand,
  decodeBatch,
  editorCommand,
  tokenAnswer
} from './lspBinary'

/** Part of an example message. Long ones are a short one and how often it repeats. */
type Part = { text?: string; hex?: string; times?: number }

const textOf = ({ text = '', times = 1 }: Part): string => text.repeat(times)
const bytesOf = ({ bytes }: { bytes: Part[] }): Uint8Array =>
  new Uint8Array(
    Buffer.concat(
      bytes.map(part =>
        part.hex === undefined
          ? Buffer.from(textOf(part))
          : Buffer.from(part.hex.repeat(part.times ?? 1), 'hex')
      )
    )
  )
const rangeOf = ([a, b, c, d]: number[]) => ({
  start: { line: a!, character: b! },
  end: { line: c!, character: d! }
})
/** Without a list of every byte when long ones differ. */
const isSame = (bytes: Uint8Array | undefined, example: { bytes: Part[] }) =>
  !!bytes && Buffer.compare(bytes, bytesOf(example)) === 0

/** What to do when a message is not what its example says. */
const differs = (name: string) =>
  `"${name}" differs from its example in crates/lsp/tests/editor_messages. If the layout ` +
  'should change, change it in crates/editor_types/src/editor_wire.rs, then run `cargo protocol`.'

// The tests of `crates/lsp` read the same files.
it('has a test for every kind of message', () => {
  const files = readdirSync(new URL('../../../crates/lsp/tests/editor_messages', import.meta.url))
  expect(
    files.sort(),
    'Read or write the new kind in lspBinary.ts and test its example here'
  ).toEqual([
    'colorsAnswer.json',
    'colorsRequest.json',
    'completionRequest.json',
    'edit.json',
    'menu.json'
  ])
})

it('writes the example commands', () => {
  for (const edit of edits) {
    const { uri, range, version, text, name } = edit
    const bytes = editorCommand(textOf(uri), rangeOf(range), version, textOf(text))
    expect(isSame(bytes, edit), differs(name)).toBe(true)
  }
  for (const request of colorsRequests) {
    const bytes = editorCommand(textOf(request.uri), rangeOf(request.range), request.id)
    expect(isSame(bytes, request), differs(request.name)).toBe(true)
  }
  for (const request of completionRequests) {
    const { uri, position, id, trigger, character, name } = request
    const [line, column] = position
    const at = { line: line!, character: column! }
    const bytes = completionCommand(textOf(uri), at, id, trigger, character)
    expect(isSame(bytes, request), differs(name)).toBe(true)
  }
})

/** Every item of a menu, or the integers of colors. */
const read = (bytes: Uint8Array) => {
  const { id, result } = binaryAnswer(bytes)
  if (result.data) return { id, data: [...result.data] }
  const { items, isIncomplete } = result as { items: CompletionItems; isIncomplete: boolean }
  const made = Array.from({ length: items.length }, (_, index) => items.at(index))
  return { id, isIncomplete, isSorted: items.isSorted, items: made }
}

it('reads the example answers', () => {
  for (const answer of colorsAnswers) {
    const { id, data, times = 1 } = answer as typeof answer & { times?: number }
    const all = Array.from({ length: times }, () => data).flat()
    expect(read(bytesOf(answer)), differs(answer.name)).toEqual({ id, data: all })
  }
  for (const menu of menus) {
    const { id, handle, isIncomplete, isSorted, name } = menu
    const items = (menu.items as { label: Part; detail?: Part }[]).map((item, index) => ({
      ...item,
      label: textOf(item.label),
      ...(item.detail && { detail: textOf(item.detail) }),
      data: { $salp: [handle, index] }
    }))
    expect(read(bytesOf(menu)), differs(name)).toEqual({ id, isIncomplete, isSorted, items })
  }
})

/** Both ends of a message, where all of its numbers are, and some of what is between them. */
const places = (length: number) =>
  Array.from({ length }, (_, at) => at).filter(
    at => at < 200 || length - at < 200 || at % 1009 === 0
  )

it('rejects cut-off answers', () => {
  for (const menu of menus) {
    const bytes = bytesOf(menu)
    for (const length of places(bytes.length))
      expect(() => binaryAnswer(bytes.subarray(0, length)), `${menu.name} at ${length}`).toThrow()
  }
  for (const answer of colorsAnswers) {
    const bytes = bytesOf(answer)
    const width = bytes[EDITOR_ANSWER_KIND]!
    const header = width === 4 ? EDITOR_COLORS_WIDE_HEADER : EDITOR_COLORS_HEADER
    for (const length of places(bytes.length)) {
      const cut = bytes.subarray(0, length)
      if (length < header || (length - header) % (EDITOR_COLORS_WORDS * width))
        expect(() => binaryAnswer(cut), `${answer.name} at ${length}`).toThrow()
      // A cut between two tokens is for the frame to find, which knows the length.
      else expect(read(cut).data).toHaveLength((length - header) / width)
    }
  }
  const messages = [...menus, ...colorsAnswers].slice(0, 6).map(bytesOf)
  const frame = encodeFrame({ messages, pending: false })
  expect(decodeBatch(decodeFrame(frame)).messages).toHaveLength(messages.length)
  for (const length of places(frame.length))
    expect(() => decodeFrame(frame.subarray(0, length))).toThrow('truncated frame')
})

it('reads or rejects damaged answers, but always ends', () => {
  for (const answer of [...menus, ...colorsAnswers]) {
    const bytes = bytesOf(answer)
    if (bytes.length > 2000) continue
    bytes.forEach((before, at) => {
      for (const value of [0, 1, before ^ 1, before ^ 128, 254, 255]) {
        bytes[at] = value
        try {
          read(bytes)
        } catch (error) {
          expect(error).toBeInstanceOf(Error)
        }
      }
      bytes[at] = before
    })
  }
  // Every number that says where something is.
  const [, menu] = menus
  const count = 2
  const at = (column: number, index: number) => EDITOR_MENU_HEADER + 4 * (column * count + index)
  for (const [offset, value] of [
    [EDITOR_MENU_COUNT, 2 ** 32 - 1],
    [EDITOR_MENU_COUNT, 1],
    [EDITOR_MENU_SHAPES_LENGTH, 2 ** 32 - 1],
    [EDITOR_MENU_SHAPES_LENGTH, 0],
    [at(EDITOR_MENU_SHAPE, 1), 1],
    [at(EDITOR_MENU_LABEL_END, 0), 3],
    [at(EDITOR_MENU_LABEL_END, 1), 2 ** 32 - 1],
    [at(EDITOR_MENU_DETAIL_START, 0), 5],
    [at(EDITOR_MENU_DETAIL_END, 1), 5]
  ] as const) {
    const bytes = bytesOf(menu!)
    new DataView(bytes.buffer, bytes.byteOffset).setUint32(offset, value, true)
    expect(() => binaryAnswer(bytes), `${value} at ${offset}`).toThrow()
  }
})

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

/** Writes a menu as the language server does. */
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
