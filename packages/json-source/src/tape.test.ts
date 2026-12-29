import { Strings } from '@salpland/catena/strings'
import { EditorDocument } from '@salpland/pegea/document'
import { expect, it } from 'vite-plus/test'
import { NONE, Tape } from './tape'

function open(source: string) {
  const document = new EditorDocument(source)
  const tape = new Tape(document.text, new Strings())
  document.subscribe(({ after, changes }) => {
    const from = changes[0]!.from
    const to = changes.at(-1)!.to
    tape.update(after, from, to, after.length - tape.text.length + to - from)
  })
  const edit = (from: number, to: number, insert: string) =>
    document.edit({ changes: [{ from, to, insert: document.text.create(insert) }] })
  return { document, tape, edit }
}

/** Everything a tape knows, so that two of them can be compared. */
function dump(tape: Tape): unknown[] {
  const entries = []
  for (let at = 0; at < tape.count; at++)
    entries.push([
      tape.kind(at),
      tape.memberStart(at),
      tape.start(at),
      tape.end(at),
      tape.after(at),
      tape.keyText(at)
    ])
  return entries
}

/** A simple reader that is easy to trust. */
function isJson(source: string): boolean {
  const plain = source.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, part =>
    part[0] === '"' ? part : ' '
  )
  // A comma needs a value before it.
  if (/[[{,:]\s*,/.test(plain.replace(/"(?:[^"\\]|\\.)*"/g, '0'))) return false
  try {
    JSON.parse(
      plain.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[\]}])/g, part => (part === ',' ? '' : part))
    )
    return true
  } catch {
    return false
  }
}

const SOURCE = `{
  // A comment, with "quotes" and { brackets
  "format_version": "1.21.0",
  "minecraft:entity": {
    "components": { "minecraft:health": { "value": 20, "max": 20 }, "minecraft:physics": {} },
    "events": {
      "demo:a": { "add": { "component_groups": ["x", "y"] } },
      "demo:b": { "sequence": [{ "trigger": "demo:a" }, { "weight": 2, }, /* end */ ] }
    }
  }
}
`

it('reads comments, trailing commas and escapes', () => {
  const { tape } = open('{ "a\\u0062": [1, "x\\n", true, null,], /* c */ "~/": { } }')
  expect(tape.value(0)).toEqual({ ab: [1, 'x\n', true, null], '~/': {} })
  expect(tape.pointer(tape.named(0, '~/'))).toBe('/~0~1')
  expect(tape.find('/ab/2')).toBe(4)
  expect(tape.find('/ab/9')).toBe(NONE)
})

it('keeps the owners of entries when they are renamed, moved by others or deleted', () => {
  const { tape, edit, document } = open(SOURCE)
  const a = tape.find('/minecraft:entity/events/demo:a')
  const b = tape.find('/minecraft:entity/events/demo:b')
  tape.setNode(a, 1)
  tape.setNode(b, 2)
  tape.setNode(tape.find('/minecraft:entity/events/demo:b/sequence/1'), 3)
  const nodeAt = (pointer: string) => tape.node(tape.find(pointer))
  const at = document.text.toString().indexOf('demo:a"')
  edit(at + 5, at + 6, 'renamed')
  expect(nodeAt('/minecraft:entity/events/demo:renamed')).toBe(1)
  expect(tape.damage.end - tape.damage.first).toBeLessThan(8)
  const step = document.text.toString().indexOf('{ "trigger"')
  edit(step, step, '{ "remove": {} }, ')
  expect(nodeAt('/minecraft:entity/events/demo:b/sequence/2')).toBe(3)
  const start = tape.memberStart(tape.find('/minecraft:entity/events/demo:renamed'))
  const end = tape.memberStart(tape.find('/minecraft:entity/events/demo:b'))
  edit(start, end, '')
  expect([...tape.lost.subarray(0, tape.lostCount)]).toEqual([1])
  expect(nodeAt('/minecraft:entity/events/demo:b')).toBe(2)
})

it('keeps the last structure while the text is broken', () => {
  const { tape, edit, document } = open(SOURCE)
  const at = document.text.toString().indexOf('"demo:a"')
  edit(at, at, '"demo:new": ')
  expect(tape.isBroken).toBe(true)
  const b = tape.find('/minecraft:entity/events/demo:b')
  expect(document.text.slice(tape.start(b), tape.start(b) + 3)).toBe('{ "')
  edit(at + 12, at + 12, '{}, ')
  expect(tape.isBroken).toBe(false)
  expect(dump(tape)).toEqual(dump(new Tape(document.text, new Strings())))
})

it('is the same as reading the text again after thousands of random edits', () => {
  let seed = 11
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >>> 8) % limit
  }
  const PIECES = [
    '{',
    '}',
    '[',
    ']',
    ',',
    ':',
    '"',
    '"key": 1, ',
    '{ "a": 1 }, ',
    '"x"',
    ' ',
    '\n',
    '1',
    '//',
    '/*',
    '*/',
    '\\',
    'true',
    ', "z": []',
    '"demo:a"',
    '-',
    '.5'
  ]
  let { document, tape, edit } = open(SOURCE)
  let broken = 0
  let wasRead = 0
  for (let step = 0; step < 12_000; step++) {
    const { length } = document.text
    const from = random(length + 1)
    const to = random(3) ? from : Math.min(length, from + random(12))
    edit(from, to, random(4) ? PIECES[random(PIECES.length)]! : '')
    const source = document.text.toString()
    const message = `step ${step}: ${source}`
    expect(tape.isBroken, message).toBe(!isJson(source))
    if (tape.isBroken) {
      // Most edits break the text, so it is repaired after a few of them, like somebody would.
      if (++broken > random(5)) {
        broken = 0
        if (random(3))
          document.edit({
            changes: [{ from: 0, to: document.text.length, insert: document.text.create(SOURCE) }]
          })
        else ({ document, tape, edit } = open(SOURCE))
      }
      continue
    }
    wasRead++
    expect(dump(tape), message).toEqual(dump(new Tape(document.text, new Strings())))
    // In any order, because the tape remembers where it was asked last.
    for (let count = 0; count < 4 && tape.count; count++) {
      const entry = random(tape.count)
      let parent = entry - 1
      while (parent >= 0 && tape.after(parent) <= entry) parent--
      expect(tape.parent(entry), message).toBe(parent)
    }
  }
  expect(wasRead).toBeGreaterThan(3000)
})

it.each([
  ['{"a":1 "b":2}', 7],
  ['{"a" 1}', 5],
  ['[1, tru]', 4],
  ['{"a":"x\n"}', 7],
  ['{"a":[1,2}', 9],
  ['{"a":1} x', 8],
  ['{"a":', 5],
  ['/* open', 7],
  ['', 0]
])('says where %j is wrong', (source, position) => {
  expect(open(source).tape.problem).toBe(position)
})
