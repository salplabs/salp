import { describe, expect, it, vi } from 'vite-plus/test'
import * as sourceEdits from './sourceEdits'
import { Tape } from './tape'
import { onTexts } from './testing'
import { childPointer, pointerSegments } from './jsonPointer'

const {
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  duplicateJsoncNode,
  hasJsoncValue,
  jsoncNodeLocation,
  jsoncNodeLocations,
  jsoncNodeValue,
  moveJsoncItem,
  renameJsoncProperty,
  removeJsoncNode,
  replaceJsoncValue,
  setJsoncPath
} = onTexts(sourceEdits)

describe('JSONC value and container edits', () => {
  it('edits a nested value without touching JSONC comments or layout', () => {
    const source =
      '{\n  // Friendly name\n  "minecraft:block": {\n    "description": { "identifier": "demo:old" }\n  }\n}\n'
    expect(replaceJsoncValue(source, '/minecraft:block/description/identifier', 'demo:new')).toBe(
      '{\n  // Friendly name\n  "minecraft:block": {\n    "description": { "identifier": "demo:new" }\n  }\n}\n'
    )
  })

  it('supports JSON Pointer escaping and array items', () => {
    const source = '{ "a/b": [true, 2] }'
    expect(replaceJsoncValue(source, '/a~1b/0', false)).toBe('{ "a/b": [false, 2] }')
  })

  it('edits a primitive root value', () => {
    expect(replaceJsoncValue('true', '', false)).toBe('false')
  })

  it('refuses malformed edits', () => {
    expect(replaceJsoncValue('{ "a": ', '/a', 'x')).toBeNull()
  })

  it('adds a root property without reserializing existing JSONC', () => {
    const source = '{\n  // Keep this note\n  "format_version": "1.21.0"\n}\n'
    expect(appendJsoncObjectProperty(source, '', 'enabled', true)).toContain('// Keep this note')
    expect(appendJsoncObjectProperty(source, '', 'enabled', true)).toContain('"enabled": true')
  })

  it('supports nested object/array insertion and property removal', () => {
    const source = '{\n  "outer": {\n    "items": [1]\n  },\n  "remove": true\n}\n'
    const withObject = appendJsoncObjectProperty(source, '/outer', 'enabled', false)
    expect(withObject).toContain('"enabled": false')
    const withArray = appendJsoncArrayItem(withObject!, '/outer/items', 2)
    expect(withArray).toContain('1,')
    expect(withArray).toContain('2')
    expect(removeJsoncNode(withArray!, '/remove')).not.toContain('"remove"')
  })

  it.each([
    ['{\n  // Keep this note\n}', '', '{\n  // Keep this note\n  "enabled": true\n}'],
    ['{ /* Keep this note */ }', '', '{ /* Keep this note */\n  "enabled": true\n}'],
    ['{\r\n\t// Keep this note\r\n}', '', '{\r\n\t// Keep this note\r\n\t"enabled": true\r\n}'],
    [
      '{\n  "outer": {\n    // Keep this note\n  }\n}',
      '/outer',
      '{\n  "outer": {\n    // Keep this note\n    "enabled": true\n  }\n}'
    ]
  ])(
    'preserves comments when inserting into a comment-only empty object: %s',
    (source, pointer, expected) => {
      expect(appendJsoncObjectProperty(source!, pointer!, 'enabled', true)).toBe(expected)
    }
  )

  it('adds a named component group to an empty entity map', () => {
    const source = '{\n  "minecraft:entity": {\n    "component_groups": {}\n  }\n}\n'
    const edited = appendJsoncObjectProperty(
      source,
      '/minecraft:entity/component_groups',
      'demo:adult',
      {}
    )
    expect(edited).toContain('"demo:adult": {}')
  })

  it('creates a missing dynamic map and its first named entry in one edit', () => {
    const source = '{\n  "minecraft:entity": {}\n}\n'
    const edited = appendJsoncObjectProperty(source, '/minecraft:entity', 'component_groups', {
      'demo:adult': {}
    })
    expect(edited).toContain('"component_groups"')
    expect(edited).toContain('"demo:adult": {}')
  })

  it('indents inserted values relative to their container', () => {
    const compact = '{\n  "minecraft:entity": { "description": { "identifier": "demo:mob" } }\n}\n'
    expect(
      appendJsoncObjectProperty(compact, '/minecraft:entity', 'components', {
        'minecraft:health': { value: 20 }
      })
    ).toBe(
      '{\n  "minecraft:entity": {\n    "description": { "identifier": "demo:mob" },\n    "components": {\n      "minecraft:health": {\n        "value": 20\n      }\n    }\n  }\n}\n'
    )
    const nested = '{\n\t"list": [\n\t\t1\n\t]\n}'
    expect(appendJsoncArrayItem(nested, '/list', { a: [1] })).toBe(
      '{\n\t"list": [\n\t\t1,\n\t\t{\n\t\t\t"a": [1]\n\t\t}\n\t]\n}'
    )
    expect(appendJsoncObjectProperty('{\n  "a": 1\n}', '', 'b', { c: true })).toBe(
      '{\n  "a": 1,\n  "b": {\n    "c": true\n  }\n}'
    )
  })

  it('appends an item to a root array', () => {
    const source = '[\n  "first"\n]\n'
    expect(appendJsoncArrayItem(source, '', 'second')).toContain('"second"')
    expect(appendJsoncArrayItem('[]', '', 1)).toContain('1')
  })

  it('does not create duplicate commas in trailing-comma JSONC', () => {
    const root = '{\n  "a": 1,\n}\n'
    const nested = '{\n  "object": {\n    "a": 1,\n  },\n  "items": [\n    1,\n  ],\n}\n'

    const rootEdited = appendJsoncObjectProperty(root, '', 'b', 2)!
    const objectEdited = appendJsoncObjectProperty(nested, '/object', 'b', 2)!
    const arrayEdited = appendJsoncArrayItem(nested, '/items', 2)!

    expect(rootEdited).not.toContain(',,')
    expect(objectEdited).not.toContain(',,')
    expect(arrayEdited).not.toContain(',,')
    expect(rootEdited).toContain('"b": 2')
    expect(objectEdited).toContain('"b": 2')
    expect(arrayEdited).toContain('2')
  })
})

describe('JSON tree node operations', () => {
  it('removes array items and object properties', () => {
    const source = '{\n  "items": [1, 2, 3],\n  "keep": true\n}\n'
    expect(removeJsoncNode(source, '/items/1')).toContain('[1, 3]')
    expect(removeJsoncNode(source, '/keep')).not.toContain('"keep"')
  })

  it.each([
    { source: '{"a":1, // note\n "b":2, "c":3\n}', pointer: '/b', expected: { a: 1, c: 3 } },
    { source: '[1, // note\n 2,\r 3\n]', pointer: '/1', expected: [1, 3] },
    { source: '[1, // note\r\n 2, 3\r\n]', pointer: '/1', expected: [1, 3] }
  ])(
    'keeps the next value out of a line comment when removing $pointer',
    ({ source, pointer, expected }) => {
      const edited = removeJsoncNode(source, pointer)!
      expect(edited).toContain('// note')
      expect(jsoncNodeValue(edited, '')).toEqual(expected)
    }
  )

  it('renames an object key without rewriting the value', () => {
    const source = '{\n  // keep\n  "old": { "inner": 1 }\n}\n'
    const edited = renameJsoncProperty(source, '/old', 'next')
    expect(edited).toContain('// keep')
    expect(edited).toContain('"next": { "inner": 1 }')
    expect(edited).not.toContain('"old"')
  })

  it('duplicates object properties and array items', () => {
    const object = duplicateJsoncNode('{ "a": 1 }', '/a')
    expect(object).toBe('{ "a": 1, "a_copy": 1 }')
    expect(duplicateJsoncNode(object!, '/a')).toBe('{ "a": 1, "a_copy": 1, "a_copy2": 1 }')
    const array = duplicateJsoncNode('{ "items": [1, 2] }', '/items/0')
    expect(array).toBe('{ "items": [1, 2, 1] }')
  })

  it('swaps adjacent array items', () => {
    const source = '{ "items": ["a", "b", "c"] }'
    expect(moveJsoncItem(source, '/items', 2, 1)).toBe('{ "items": ["a", "c", "b"] }')
  })
})

describe('replaceJsoncValue', () => {
  it('replaces arrays and objects while preserving surrounding JSONC', () => {
    const source =
      '{\n  // Preserve this comment\n  "values": [1, 2],\n  "unknown": { "keep": true }\n}\n'
    const edited = replaceJsoncValue(source, '/values', [3, 4])
    expect(edited).toContain('// Preserve this comment')
    expect(edited).toContain('"values": [3, 4]')
    expect(edited).toContain('"unknown": { "keep": true }')
    expect(hasJsoncValue(source, '/unknown/keep')).toBe(true)
  })

  it('indents a replaced object like the rest of the file', () => {
    expect(
      replaceJsoncValue('{\n\t"a": {\n\t\t"b": {\n\t\t\t"c": 1\n\t\t}\n\t}\n}', '/a/b', {
        c: 2,
        d: [3]
      })
    ).toBe('{\n\t"a": {\n\t\t"b": {\n\t\t\t"c": 2,\n\t\t\t"d": [3]\n\t\t}\n\t}\n}')
    expect(replaceJsoncValue('{\r\n    "a": {}\r\n}', '/a', { b: 1 })).toBe(
      '{\r\n    "a": {\r\n        "b": 1\r\n    }\r\n}'
    )
  })

  it('removes stale trailing array members when a visual list shrinks', () => {
    const source = '{\n  // Keep this source context\n  "nodes": [0, 0.5, 1]\n}\n'
    const edited = replaceJsoncValue(source, '/nodes', [0, 1])!
    expect(edited).toContain('// Keep this source context')
    expect(edited).not.toContain('0.5')
    expect(edited).toMatch(/"nodes":\s*\[\s*0,\s*1\s*\]/)
  })

  it('preserves comments attached to existing array items', () => {
    const source = '{ "values": [1, /* keep this */ 2] }'
    expect(replaceJsoncValue(source, '/values', [3, 4])).toBe(
      '{ "values": [3, /* keep this */ 4] }'
    )
  })
})

describe('jsoncNodeValue', () => {
  it('reads values with trailing commas and comments', () => {
    const source = '{\n  "a": [1, 2,], // two\n  "b": { "c": "x,]", },\n}\n'
    expect(jsoncNodeValue(source, '')).toEqual({ a: [1, 2], b: { c: 'x,]' } })
    expect(jsoncNodeValue(source, '/b')).toEqual({ c: 'x,]' })
  })
})

describe('malformed pointers', () => {
  const source = '{ "~": [1], "a": { "b": 1 } }'

  it('match no node when a tilde is not a ~0 or ~1 escape', () => {
    expect(hasJsoncValue(source, '/~')).toBe(false)
    expect(jsoncNodeValue(source, '/~2')).toBeUndefined()
    expect(hasJsoncValue(source, '/~0')).toBe(true)
  })

  it('are not duplicated without a leading slash', () => {
    expect(duplicateJsoncNode(source, 'a')).toBeNull()
    expect(duplicateJsoncNode(source, '/a')).toContain('"a_copy"')
  })
})

it.each([' /* keep */ ', '\r\n  // keep\r\n'])(
  'preserves %j in an otherwise empty root object',
  note => {
    const result = appendJsoncObjectProperty('{' + note + '}', '', 'enabled', true)!
    expect(result).toContain('keep')
    expect(jsoncNodeValue(result, '')).toEqual({ enabled: true })
  }
)

it.each([' /* keep */ ', '\r\n  // keep\r\n'])('preserves %j on the first array append', note => {
  const result = appendJsoncArrayItem('[' + note + ']', '', 'first')!
  expect(result).toContain('keep')
  expect(jsoncNodeValue(result, '')).toEqual(['first'])
})

it('keeps comments around a trailing comma with the previous member', () => {
  const result = appendJsoncObjectProperty('{"a":1 /* describes a */, // also a\n}', '', 'b', 2)!
  expect(result).toContain('1 /* describes a */, // also a\n  "b": 2')
  expect(jsoncNodeValue(result, '')).toEqual({ a: 1, b: 2 })
})

it('keeps a comment on the preceding member when removing the final member', () => {
  const result = removeJsoncNode('{"a":1, // describes a\n "b":2}', '/b')!
  expect(result).toContain('// describes a')
  expect(jsoncNodeValue(result, '')).toEqual({ a: 1 })
})

it('keeps a container on its one line when a simple value is added', () => {
  expect(appendJsoncArrayItem('{\n  "a": ["x"]\n}', '/a', 'y')).toBe('{\n  "a": ["x", "y"]\n}')
  expect(appendJsoncArrayItem('["x",]', '', 'y')).toBe('["x", "y",]')
  expect(appendJsoncObjectProperty('{ "x": 1 /* why */ }', '', 'y', null)).toBe(
    '{ "x": 1, "y": null /* why */ }'
  )
})

it('takes the comments of a member along when it is copied', () => {
  expect(duplicateJsoncNode('{\n  "a": {\n    // why\n    "x": 1\n  }\n}', '/a')).toBe(
    '{\n  "a": {\n    // why\n    "x": 1\n  },\n  "a_copy": {\n    // why\n    "x": 1\n  }\n}'
  )
})

it('moves items even if a comment has to stay behind', () => {
  expect(moveJsoncItem('[1, // one\n 2, 3]', '', 0, 2)).toBe('[2, // one\n 3, 1]')
  expect(moveJsoncItem('[1, 2]', '', 0, 2)).toBeNull()
  expect(moveJsoncItem('[1, 2]', '', -1, 0)).toBeNull()
})

it('sets values on the way to which something is missing', () => {
  expect(jsoncNodeValue(setJsoncPath('{}', ['a', 0, '1'], true), '')).toEqual({
    a: [{ '1': true }]
  })
  expect(setJsoncPath('{"a": 1}', ['b', 'c'], undefined)).toBe('{"a": 1}')
  expect(() => setJsoncPath('{"a": 1}', ['a', 'b'], 1)).toThrow('Could not write /a/b.')
})

it('appends to a list only if the path has a number', () => {
  expect(setJsoncPath('{"a": []}', ['a', 0], 1)).toBe('{"a": [1]}')
  expect(() => setJsoncPath('{"a": []}', ['a', '0'], 1)).toThrow('Could not write /a/0.')
})

it('leaves out members without a value, like JSON does', () => {
  expect(replaceJsoncValue('{"a": 1}', '/a', { b: undefined, c: 2 })).toBe('{"a": {\n  "c": 2\n}}')
})

it.each(['\n', '\r\n'])('ends up with the same values after thousands of edits (%j)', newline => {
  let seed = 3
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >>> 8) % limit
  }
  const START = `{
\t// First
\t"list": [1, /* two */ 2, { "x": [] }], // of three
\t"map": { "a": 1, "b/c": { "d": null, }, },
\t"rows": [
\t\t"one", // 1
\t\t"two" // 2
\t]
\t/* Last */
}`.replaceAll('\n', newline)
  const VALUES = [7, 'text', null, [], {}, [1, 2], [{ n: 1 }], { k: { v: [true] } }]
  let source = START
  let model = jsoncNodeValue(source, '') as Record<string, unknown>
  for (let step = 0; step < 4000; step++) {
    if (step % 40 === 0) {
      source = START
      model = jsoncNodeValue(source, '') as Record<string, unknown>
    }
    // Any container, and one of what is in it.
    let pointer = ''
    let container: any = model
    while (random(3)) {
      const inner = Object.keys(container).filter(key => container[key] instanceof Object)
      if (!inner.length) break
      const key = inner[random(inner.length)]!
      pointer = childPointer(pointer, key)
      container = container[key]
    }
    const keys = Object.keys(container)
    const key = keys[random(keys.length)]
    const at = childPointer(pointer, key ?? '')
    const value = structuredClone(VALUES[random(VALUES.length)])
    const isList = Array.isArray(container)
    const before = source
    let next: string | null = source
    const action = random(6)
    if (action === 0 && isList) {
      next = appendJsoncArrayItem(source, pointer, value)
      container.push(value)
    } else if (action === 0) {
      next = setJsoncPath(source, [...pointerSegments(pointer), `new ${step}`], value)
      container[`new ${step}`] = value
    } else if (key === undefined) continue
    else if (action === 1) {
      next = replaceJsoncValue(source, at, value)
      container[key] = value
    } else if (action === 2) {
      next = removeJsoncNode(source, at)
      if (isList) container.splice(Number(key), 1)
      else delete container[key]
    } else if (action === 3 && isList) {
      const to = random(keys.length)
      next = moveJsoncItem(source, pointer, Number(key), to)
      container.splice(to, 0, ...container.splice(Number(key), 1))
    } else if (action === 4 && !isList) {
      next = renameJsoncProperty(source, at, `name ${step}`)
      container[`name ${step}`] = container[key]
      delete container[key]
    } else if (action === 5) {
      next = duplicateJsoncNode(source, at)
      if (isList) container.push(structuredClone(container[key]))
      else {
        let copy = `${key}_copy`
        for (let count = 2; copy in container; count++) copy = `${key}_copy${count}`
        container[copy] = structuredClone(container[key])
      }
    }
    const message = `step ${step}, action ${action} at ${at}\n${before}\n---\n${next}`
    expect(next, message).not.toBeNull()
    expect(jsoncNodeValue(next!, ''), message).toEqual(model)
    // The same as for a text that nobody has read before.
    expect(jsoncNodeValue(`${next} `, ''), message).toEqual(model)
    if (newline === '\r\n') expect(next, message).not.toMatch(/[^\r]\n/)
    source = next!
  }
})

it('knows where names with escapes end', () => {
  const source = '{ "a\\"" : 1, "\\u0062": [2] }'
  const keyOf = (pointer: string) => {
    const { start, keyEnd } = jsoncNodeLocation(source, pointer)!
    return source.slice(start, keyEnd)
  }
  expect(keyOf('/a"')).toBe('"a\\""')
  expect(keyOf('/b')).toBe('"\\u0062"')
  expect([...jsoncNodeLocations(source).keys()]).toEqual(['', '/a"', '/b', '/b/0'])
})

describe('files that go from one edit to the next', () => {
  const { Jsonc, appendJsoncArrayItem, editJsonc, jsoncNodeValue, replaceJsoncValue } = sourceEdits

  it('leaves the file as it was, whichever of its copies is used', () => {
    const file = new Jsonc('{ "a": 1, "list": [] }')
    const left = replaceJsoncValue(file, '/a', 22222)!
    const right = appendJsoncArrayItem(file, '/list', 'x')!
    // Both come from the same file, and only one of them can go on with its structure.
    expect(jsoncNodeValue(left, '')).toEqual({ a: 22222, list: [] })
    expect(jsoncNodeValue(right, '')).toEqual({ a: 1, list: ['x'] })
    expect(jsoncNodeValue(file, '')).toEqual({ a: 1, list: [] })
    expect(replaceJsoncValue(left, '/list', [1])!.source).toBe('{ "a": 22222, "list": [1] }')
    expect(jsoncNodeValue(left, '/a')).toBe(22222)
  })

  it('reads the whole text only once for edits that follow each other', () => {
    const counted = vi.spyOn(Tape.prototype as never as { readAll(): boolean }, 'readAll')
    let file = new Jsonc(JSON.stringify({ values: Array.from({ length: 50 }, (_, at) => at) }))
    for (let at = 0; at < 50; at++) file = replaceJsoncValue(file, `/values/${at}`, at * 1000)!
    expect(jsoncNodeValue(file, '/values/49')).toBe(49000)
    const read = counted.mock.calls.length
    counted.mockRestore()
    expect(read).toBe(1)
  })

  it('is the same file if nothing changes', () => {
    const file = new Jsonc('{ "a": 1 }')
    expect(replaceJsoncValue(file, '/a', 1)).toBe(file)
    expect(editJsonc('{ "a": 1 }', now => replaceJsoncValue(now, '/b', 1))).toBeNull()
  })
})
