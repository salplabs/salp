import { describe, expect, it } from 'vite-plus/test'
import {
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  appendJsoncRootProperty,
  duplicateJsoncNode,
  hasJsoncValue,
  jsoncNodeValue,
  moveJsoncArrayItem,
  renameJsoncProperty,
  removeJsoncProperty,
  replaceJsoncValue,
  moveJsoncObjectProperty,
  moveJsoncNodes,
  swapJsoncArrayItems
} from './jsoncSourceEdit'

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
    expect(appendJsoncRootProperty(source, 'enabled', true)).toContain('// Keep this note')
    expect(appendJsoncRootProperty(source, 'enabled', true)).toContain('"enabled": true')
  })

  it('supports nested object/array insertion and property removal', () => {
    const source = '{\n  "outer": {\n    "items": [1]\n  },\n  "remove": true\n}\n'
    const withObject = appendJsoncObjectProperty(source, '/outer', 'enabled', false)
    expect(withObject).toContain('"enabled": false')
    const withArray = appendJsoncArrayItem(withObject!, '/outer/items', 2)
    expect(withArray).toContain('1,')
    expect(withArray).toContain('2')
    expect(removeJsoncProperty(withArray!, '/remove')).not.toContain('"remove"')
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
      '{\n  "minecraft:entity": { "description": { "identifier": "demo:mob" },\n    "components": {\n      "minecraft:health": {\n        "value": 20\n      }\n    }\n  }\n}\n'
    )
    const nested = '{\n\t"list": [\n\t\t1\n\t]\n}'
    expect(appendJsoncArrayItem(nested, '/list', { a: [1] })).toBe(
      '{\n\t"list": [\n\t\t1,\n\t\t{\n\t\t\t"a": [\n\t\t\t\t1\n\t\t\t]\n\t\t}\n\t]\n}'
    )
    expect(appendJsoncRootProperty('{\n  "a": 1\n}', 'b', { c: true })).toBe(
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

    const rootEdited = appendJsoncRootProperty(root, 'b', 2)!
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

describe('bridge-inspired structural JSONC edits', () => {
  it('moves selected array siblings atomically and returns updated pointers', () => {
    const result = moveJsoncNodes(
      '{ "items": ["a", "b", "c", "d"] }',
      ['/items/1', '/items/2'],
      '/items/3'
    )
    expect(result?.source).toBe('{ "items": ["a", "d", "b", "c"] }')
    expect(result?.pointers).toEqual(['/items/2', '/items/3'])
  })

  it('honors an explicit before/after drop placement', () => {
    expect(
      moveJsoncNodes('{ "items": ["a", "b", "c"] }', ['/items/0'], '/items/2', 'after')?.source
    ).toBe('{ "items": ["b", "c", "a"] }')
    expect(
      moveJsoncNodes('{ "items": ["a", "b", "c"] }', ['/items/2'], '/items/0', 'before')?.source
    ).toBe('{ "items": ["c", "a", "b"] }')
  })

  it('moves selected object siblings without losing comments', () => {
    const source = '{\n  "first": 1,\n  // keep b\n  "second": 2,\n  "third": 3\n}'
    const result = moveJsoncNodes(source, ['/second'], '/first')
    expect(result?.source).toContain('// keep b')
    expect(JSON.parse(result!.source.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, ''))).toEqual({
      second: 2,
      first: 1,
      third: 3
    })
    expect(result?.pointers).toEqual(['/second'])
  })

  it('refuses to reorder objects with duplicate keys instead of dropping a member', () => {
    expect(moveJsoncNodes('{ "a": 1, "b": 2, "a": 3 }', ['/b'], '/a', 'before')).toBeNull()
  })
})

describe('JSON tree node operations', () => {
  it('removes array items and object properties', () => {
    const source = '{\n  "items": [1, 2, 3],\n  "keep": true\n}\n'
    expect(removeJsoncProperty(source, '/items/1')).toContain('[1, 3]')
    expect(removeJsoncProperty(source, '/keep')).not.toContain('"keep"')
  })

  it.each([
    { source: '{"a":1, // note\n "b":2, "c":3\n}', pointer: '/b', expected: { a: 1, c: 3 } },
    { source: '[1, // note\n 2,\r 3\n]', pointer: '/1', expected: [1, 3] },
    { source: '[1, // note\r\n 2, 3\r\n]', pointer: '/1', expected: [1, 3] }
  ])(
    'keeps the next value out of a line comment when removing $pointer',
    ({ source, pointer, expected }) => {
      const edited = removeJsoncProperty(source, pointer)!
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
    expect(object?.source).toContain('"a_copy": 1')
    expect(object?.pointer).toBe('/a_copy')
    const array = duplicateJsoncNode('{ "items": [1, 2] }', '/items/0')
    expect(array?.source).toContain('1, 2')
    expect(array?.pointer).toBe('/items/2')
  })

  it('swaps adjacent array items', () => {
    const source = '{ "items": ["a", "b", "c"] }'
    expect(swapJsoncArrayItems(source, '/items', 0, 1)).toBe('{ "items": ["b", "a", "c"] }')
    expect(moveJsoncArrayItem(source, '/items/2', -1)?.source).toBe('{ "items": ["a", "c", "b"] }')
  })

  it('moves object properties while preserving comments and layout', () => {
    const source = '{\n  // first\n  "first": 1,\n  /* second */\n  "second": 2\n}'
    const moved = moveJsoncObjectProperty(source, '/second', -1)
    expect(moved?.pointer).toBe('/second')
    expect(moved?.source).toContain('"second": 2')
    expect(moved?.source).toContain('"first": 1')
    expect(moved?.source).toContain('// first')
    expect(moved?.source).toContain('/* second */')
    expect(JSON.parse(moved!.source.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, ''))).toEqual({
      second: 2,
      first: 1
    })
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
    ).toBe(
      '{\n\t"a": {\n\t\t"b": {\n\t\t\t"c": 2,\n\t\t\t"d": [\n\t\t\t\t3\n\t\t\t]\n\t\t}\n\t}\n}'
    )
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
    expect(duplicateJsoncNode(source, '/a')?.pointer).toBe('/a_copy')
  })
})

it.each([' /* keep */ ', '\r\n  // keep\r\n'])(
  'preserves %j in an otherwise empty root object',
  note => {
    const result = appendJsoncRootProperty('{' + note + '}', 'enabled', true)!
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
  const result = appendJsoncRootProperty('{"a":1 /* describes a */, // also a\n}', 'b', 2)!
  expect(result).toContain('1 /* describes a */, // also a\n  "b": 2')
  expect(jsoncNodeValue(result, '')).toEqual({ a: 1, b: 2 })
})

it('keeps a comment on the preceding member when removing the final member', () => {
  const result = removeJsoncProperty('{"a":1, // describes a\n "b":2}', '/b')!
  expect(result).toContain('// describes a')
  expect(jsoncNodeValue(result, '')).toEqual({ a: 1 })
})

it('keeps a container on its one line when a simple value is added', () => {
  expect(appendJsoncArrayItem('{\n  "a": ["x"]\n}', '/a', 'y')).toBe('{\n  "a": ["x", "y"]\n}')
  expect(appendJsoncArrayItem('["x",]', '', 'y')).toBe('["x", "y",]')
  expect(appendJsoncRootProperty('{ "x": 1 /* why */ }', 'y', null)).toBe(
    '{ "x": 1, "y": null /* why */ }'
  )
})
