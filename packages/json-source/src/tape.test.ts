import { Strings } from '@salplabs/columns'
import { EditorDocument } from '@salplabs/pegea/document'
import { expect, it, vi } from 'vite-plus/test'
import { Snapshot } from './snapshot'
import { ARRAY, NONE, STRING, Tape } from './tape'

function open(source: string) {
  const document = new EditorDocument(source)
  const tape = new Tape(document.text, new Strings())
  const tags = tape.addTags()
  const snapshot = new Snapshot(tape)
  if (!tape.isBroken) snapshot.read()
  document.subscribe(({ after, changes }) => {
    if (tape.update(after, changes)) snapshot.outdate()
  })
  const edit = (from: number, to: number, insert: string) =>
    document.edit({ changes: [{ from, to, insert: document.text.create(insert) }] })
  return { document, tape, tags, snapshot, edit }
}

/** Everything a tape knows, so that two of them can be compared. */
function dump(tape: Tape): unknown[] {
  const entries: unknown[] = []
  const { comments } = tape
  if (comments)
    for (let i = 0; i < comments.count; i++)
      entries.push([
        comments.start(i),
        comments.end(i),
        comments.trailing(i),
        comments.multiline(i)
      ])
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
  const { tape, tags, edit, document } = open(SOURCE)
  const a = tape.find('/minecraft:entity/events/demo:a')
  const b = tape.find('/minecraft:entity/events/demo:b')
  tags.set(a, 1)
  tags.set(b, 2)
  tags.set(tape.find('/minecraft:entity/events/demo:b/sequence/1'), 3)
  const nodeAt = (pointer: string) => tags.of(tape.find(pointer))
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
  const lost: number[] = []
  tags.follow(true, new Int32Array(4), tag => lost.push(tag))
  expect(lost).toEqual([1])
  expect(nodeAt('/minecraft:entity/events/demo:b')).toBe(2)
})

it('keeps the last structure while the text is broken', () => {
  const { tape, edit, document } = open(SOURCE)
  const at = document.text.toString().indexOf('"demo:a"')
  edit(at, at, '"demo:new": ')
  expect(tape.isBroken).toBe(true)
  const b = tape.find('/minecraft:entity/events/demo:b')
  expect(document.text.slice(tape.start(b), tape.start(b) + 3)).toBe('{ "')
  // What was there before can still be read, also inside the broken part.
  const before = new Tape(document.text.create(SOURCE), new Strings())
  edit(document.text.length - 4, document.text.length - 4, '{')
  for (let entry = 0; entry < before.count; entry++) {
    expect(tape.source(entry, true)).toBe(before.source(entry))
    expect(tape.string(entry, true)).toBe(before.string(entry))
  }
  edit(document.text.length - 5, document.text.length - 4, '')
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
  let { document, tape, edit, snapshot } = open(SOURCE)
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
        else ({ document, tape, edit, snapshot } = open(SOURCE))
      }
      continue
    }
    wasRead++
    // Whoever reads it can skip some edits.
    if (random(2)) expect(snapshot.read(), message).toEqual(tape.value(0))
    expect(dump(tape), message).toEqual(dump(new Tape(document.text, new Strings())))
    for (let entry = 0; entry < tape.count; entry++) {
      let parent = entry - 1
      while (parent >= 0 && tape.after(parent) <= entry) parent--
      expect(tape.parent(entry), message).toBe(parent)
    }
  }
  expect(wasRead).toBeGreaterThan(3000)
})

it('follows several changes at once, and reads only the values if nothing else changes', () => {
  let seed = 5
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >>> 8) % limit
  }
  const VALUES = [
    '7',
    '-12.5',
    'true',
    '"text"',
    '"a \\"quote\\""',
    '""',
    '{ "new": [1] }',
    '1, 2',
    '"'
  ]
  let { document, tape, tags, snapshot } = open(SOURCE)
  let inPlace = 0
  for (let step = 0; step < 3000; step++) {
    const isSafe = random(4) > 0
    const changes = []
    for (let at = 1 + random(4); at < tape.count; at += 1 + random(9)) {
      if (tape.kind(at) <= ARRAY) continue
      tags.set(at, at)
      // Two changes can also be in the same value.
      const from = tape.start(at)
      const to = tape.end(at)
      if (tape.kind(at) === STRING && random(2) && to - from > 5) {
        changes.push({ from: from + 1, to: from + 2, insert: document.text.create('xyz') })
        changes.push({ from: to - 1, to: to - 1, insert: document.text.create('!') })
      } else {
        const value = tape.kind(at) === STRING ? 3 + random(3) : random(3)
        const insert = VALUES[isSafe ? value : random(VALUES.length)]!
        changes.push({ from, to, insert: document.text.create(insert) })
      }
    }
    const { count } = tape
    document.edit({ changes })
    const source = document.text.toString()
    expect(tape.isBroken, source).toBe(!isJson(source))
    if (tape.isBroken) {
      ;({ document, tape, tags, snapshot } = open(SOURCE))
      continue
    }
    if (random(2)) expect(snapshot.read(), source).toEqual(tape.value(0))
    expect(dump(tape), source).toEqual(dump(new Tape(document.text, new Strings())))
    if (isSafe && changes.length) {
      inPlace++
      expect(tape.damage).toMatchObject({ isSameShape: true, grown: 0 })
      expect(tape.count).toBe(count)
      for (let at = 0; at < count; at++) if (tags.of(at) !== NONE) expect(tags.of(at)).toBe(at)
    } else {
      ;({ document, tape, tags, snapshot } = open(SOURCE))
    }
  }
  expect(inPlace).toBeGreaterThan(1000)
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

it('finds every value by its place and its pointer', () => {
  const { tape, document } = open('{ "a/b": [1, [2, {}], "x"], /* c */ "c": { "d": [] }, "e": 5 }')
  const entries = Array.from({ length: tape.count }, (_, entry) => entry)
  expect(tape.pointers(entries)).toEqual(entries.map(entry => tape.pointer(entry)))
  expect(tape.pointers([3, 9])).toEqual([tape.pointer(3), tape.pointer(9)])
  for (let position = 0; position <= document.text.length; position++) {
    const around = entries.filter(
      entry => tape.memberStart(entry) <= position && tape.end(entry) >= position
    )
    expect(tape.entryAt(position)).toBe(around.at(-1) ?? NONE)
  }
})

it('keeps the owners of many members in another order, and of the one with another name', () => {
  const names = Array.from({ length: 20_000 }, (_, at) => `name_${at}`)
  const write = (names: readonly string[]) =>
    JSON.stringify(Object.fromEntries(names.map(name => [name, 1])))
  const { tape, tags, edit, document } = open(write(names))
  for (let at = 0; at < tape.count; at++) tags.set(at, at)
  const started = performance.now()
  edit(
    0,
    document.text.length,
    write([...names.toReversed(), 'other']).replace('"name_7"', '"new"')
  )
  expect(performance.now() - started).toBeLessThan(450)
  expect(tags.of(tape.find('/name_9'))).toBe(10)
  expect(tags.of(tape.find('/new'))).toBe(NONE)
  edit(0, document.text.length, document.text.toString().replace('"name_9"', '"renamed"'))
  expect(tags.of(tape.find('/renamed'))).toBe(10)
})

it('indexes only real comments and follows scalar growth, structural edits and recovery', () => {
  const document = new EditorDocument('// top\n{"a":"//", /* b */ "b":[2, /*inner*/3], "c":4}//end')
  const tape = new Tape(document.text, new Strings())
  const ranges = (t: Tape) => {
    const comments = t.comments!
    return Array.from({ length: comments.count }, (_, i) => [
      comments.start(i),
      comments.end(i),
      t.text.slice(comments.start(i), comments.end(i))
    ])
  }
  expect(ranges(tape).map(r => r[2])).toEqual(['// top', '/* b */', '/*inner*/', '//end'])
  document.subscribe(({ after, changes }) => {
    tape.update(after, changes)
    const fresh = new Tape(after, new Strings())
    expect(tape.isBroken).toBe(fresh.isBroken)
    if (!fresh.isBroken) expect(ranges(tape)).toEqual(ranges(fresh))
  })
  const replace = (old: string, value: string) => {
    const from = document.text.toString().indexOf(old)
    expect(from).toBeGreaterThanOrEqual(0)
    document.edit({
      changes: [{ from, to: from + old.length, insert: document.text.create(value) }]
    })
  }
  replace('2', '2000')
  replace('"//"', '"long /* string */"')
  replace('inner', 'nested')
  replace('2000', '1')
  replace('/* b */', '')
  replace('[1', '[/*new*/ 1')
  replace('/*new*/', '/*new')
  replace('/*new', '/*new*/')
  replace('// top', '/*doc*/')
  replace('//end', '')
  replace('/*nested*/', '// one\n// two\n')
})

it('finds many pointers at once like one after the other, in any order', () => {
  const { tape, edit } = open(
    '{"a":{"b":[1,{"c":2},3],"d/e":4,"f~g":5},"ab":6,"twice":7,"twice":[8],"":{"":9}}'
  )
  const pointers = [
    '',
    '/a',
    '/a/b',
    '/a/b/0',
    '/a/b/1/c',
    '/a/b/2',
    '/a/b/1',
    '/a/d~1e',
    '/a/f~0g',
    '/ab',
    '/twice/0',
    '/',
    '/a/b/0',
    '//'
  ]
  const read = (order: readonly string[]) => {
    const values: Record<string, unknown> = {}
    tape.findAll(order, (entry, isThere, pointer) => {
      expect(isThere, pointer).toBe(true)
      values[pointer] = tape.value(entry)
    })
    return values
  }
  const all = read(pointers)
  expect(all).toMatchObject({ '/a/b/1/c': 2, '/a/b/2': 3, '/a/d~1e': 4, '/a/f~0g': 5 })
  expect(all).toMatchObject({ '/ab': 6, '/twice/0': 8, '//': 9 })
  expect(read(pointers.toReversed())).toEqual(all)
  for (const pointer of pointers) expect(tape.value(tape.find(pointer))).toEqual(all[pointer])

  edit(6, 6, '"new":[0],')
  const inside = pointers.slice(2)
  expect(read(inside)).toEqual(Object.fromEntries(inside.map(pointer => [pointer, all[pointer]])))
})

it('says how far a pointer leads that leads to nothing', () => {
  const { tape } = open('{"a":{"b":[1,2]},"c":3}')
  const ends: [string, string][] = []
  const pointers = ['/a/x/y', '/a/b/2', '/a/b/-1', '/a/b/1/z', '/c/d', '/nothing', 'a', '/a/b/1']
  tape.findAll(pointers, (entry, isThere, pointer) => {
    expect(isThere).toBe(pointer === '/a/b/1')
    ends.push([pointer, tape.pointer(entry)])
  })
  expect(ends).toEqual([
    ['/a/x/y', '/a'],
    ['/a/b/2', '/a/b'],
    ['/a/b/-1', '/a/b'],
    ['/a/b/1/z', '/a/b/1'],
    ['/c/d', '/c'],
    ['/nothing', ''],
    ['a', ''],
    ['/a/b/1', '/a/b/1']
  ])
  expect(tape.find('/a/b/2')).toBe(NONE)
})

it('knows the members of the object that was visited last, also after an edit', () => {
  const { tape, edit } = open('{"a":{"x":1,"y":2},"b":{"y":3}}')
  const key = (name: string) => tape.strings.find(name)
  const a = tape.find('/a')
  tape.visit(a)
  expect([tape.has(key('x')), tape.has(key('y')), tape.has(key('b'))]).toEqual([true, true, false])
  tape.visit(tape.find('/b'))
  expect([tape.has(key('x')), tape.has(key('y'))]).toEqual([false, true])
  edit(6, 12, '')
  tape.visit(a)
  expect([tape.has(key('x')), tape.has(key('y'))]).toEqual([false, true])
  expect(tape.lastOf(a)).toBe(tape.find('/a/y'))
  expect(tape.lastOf(tape.find('/a/y'))).toBe(NONE)
  expect(tape.lastOf(0, tape.find('/b'))).toBe(tape.find('/a'))
})

it('stops reading at the next member after editing a short block comment', () => {
  const source = '[/*x*/1,"' + 'a'.repeat(10000) + '"]'
  const { tape, document } = open(source)
  const next = document.text.create(source.replace('x', 'y'))
  let furthest = 0
  const slice = next.slice.bind(next)
  next.slice = (from, to) => {
    furthest = Math.max(furthest, to ?? next.length)
    return slice(from, to)
  }
  expect(tape.update(next, [{ from: 3, to: 4, insert: { length: 1 } }])).toBe(true)
  expect(furthest).toBeLessThan(1024)
  expect(tape.comments.multiline(0)).toBe(false)
})

it('reads an item again that has lost its start while the text was broken', () => {
  const { document, tape, edit } = open('[{"a":1},{"b":2}]')
  // Without its bracket, the second item begins where the broken part ends.
  edit(9, 10, '')
  expect(tape.isBroken).toBe(true)
  edit(6, 6, ' ')
  expect(tape.isBroken).toBe(true)
  edit(10, 10, '{')
  expect(tape.isBroken).toBe(false)
  expect(dump(tape)).toEqual(dump(new Tape(document.text, new Strings())))
})

it('refuses as many levels in an edit as in a file that is opened', () => {
  const { document, tape, edit } = open(`${'['.repeat(500)}1${']'.repeat(500)}`)
  expect(tape.isBroken).toBe(false)
  for (const [insert, isBroken] of [
    ['[1]', false],
    ['[[1]]', true],
    ['1', false]
  ] as const) {
    edit(500, document.text.length - 500, insert)
    expect(tape.isBroken, insert).toBe(isBroken)
    expect(new Tape(document.text, new Strings()).isBroken, insert).toBe(isBroken)
  }
  expect(dump(tape)).toEqual(dump(new Tape(document.text, new Strings())))
})

it('takes the numbers and words that JSON has, and no others', () => {
  const parts = ['0', '1', '10', '01', '-0', '-', '.5', '1.', '1.5', '1.50.', '0.0', '1.5e3', '1e']
  parts.push('1E-2', '1.e1', '0x1', '1a', 'true', 'truer', 'null', 'nul', '-true', '1-1', '+1')
  for (const part of parts) {
    let value: unknown
    let isBroken = false
    try {
      value = JSON.parse(part)
    } catch {
      isBroken = true
    }
    for (const source of [part, `[${part}]`, `{"a": ${part} , "b":0}`]) {
      const tape = new Tape<string>(source, new Strings())
      expect(tape.isBroken, source).toBe(isBroken)
      if (!isBroken && source === part) expect(tape.value(0)).toBe(value)
    }
  }
})

it('updates leading and trailing comments without reparsing the JSON body or invalidating snapshots', () => {
  const { document, tape, snapshot, edit } = open('/* @omit */\n{"a": 1, "b": [2, 3]}\n// tail')
  const first = snapshot.read()
  const wholeReads = vi.spyOn(tape as unknown as { readAll: () => boolean }, 'readAll')
  try {
    edit(3, 8, '@import(./base.json)')
    expect(wholeReads).not.toHaveBeenCalled()
    expect(tape.isBroken).toBe(false)
    expect(snapshot.read()).toBe(first)
    expect(dump(tape)).toEqual(dump(new Tape(document.text, new Strings())))

    edit(document.text.length, document.text.length, ' more')
    expect(wholeReads).not.toHaveBeenCalled()
    expect(tape.isBroken).toBe(false)
    expect(snapshot.read()).toBe(first)
    expect(dump(tape)).toEqual(dump(new Tape(document.text, new Strings())))

    // Breaking a leading comment still marks the tape broken and recovers cleanly.
    edit(0, 1, '')
    expect(tape.isBroken).toBe(true)
    edit(0, 0, '/')
    expect(tape.isBroken).toBe(false)
    expect(dump(tape)).toEqual(dump(new Tape(document.text, new Strings())))
  } finally {
    wholeReads.mockRestore()
  }
})
