import { describe, expect, it } from 'vite-plus/test'
import {
  formatTransformerStatement,
  notesIn,
  planTransformerEdit,
  type TransformerCommentSource,
  type TransformerEdit
} from './transformerComment'

function applyTransformerEdit(
  source: string,
  current: TransformerCommentSource | null,
  edit: TransformerEdit
): string | null {
  const change = planTransformerEdit(source, current, edit)
  return change ? `${source.slice(0, change.from)}${change.insert}${source.slice(change.to)}` : null
}

function applyStructuredTransformerEdit(
  source: string,
  current: TransformerCommentSource | null,
  edit: TransformerEdit
): { source: string; comment: TransformerCommentSource | null } | null {
  const change = planTransformerEdit(source, current, edit)
  return change
    ? {
        source: `${source.slice(0, change.from)}${change.insert}${source.slice(change.to)}`,
        comment: change.comment
      }
    : null
}

/** What the language server reports for these fixtures. */
function comment(source: string, names: string[]): TransformerCommentSource {
  const start = source.indexOf('/*')
  const end = source.indexOf('*/') + 2
  let cursor = start
  return {
    start,
    end,
    statements: names.map(name => {
      const at = source.indexOf(`@${name}`, cursor)
      let stop = at + 1 + name.length
      const rest = source.slice(stop)
      const tail = rest.match(/^(<[^>]*>)?(\([^)]*\))?/)?.[0] ?? ''
      stop += tail.length
      cursor = stop
      return {
        name,
        arguments: [],
        options: {},
        argumentLiterals: [],
        optionLiterals: {},
        start: at,
        end: stop
      }
    })
  }
}

describe('transformer comment edits', () => {
  it('formats statements, quoting values with structure characters', () => {
    expect(
      formatTransformerStatement({
        name: 'import',
        arguments: ['./base.json'],
        options: { array: 'replace', omit: '' }
      })
    ).toBe('@import<array=replace>(./base.json)')
    expect(
      formatTransformerStatement({ name: 'debug', arguments: ['my event'], options: {} })
    ).toBe('@debug("my event")')
    expect(formatTransformerStatement({ name: 'omit', arguments: [], options: {} })).toBe('@omit')
  })

  it('adds a comment, then statements in its style', () => {
    const added = applyTransformerEdit('{\n  "a": 1\n}', null, {
      kind: 'add',
      statement: { name: 'omit', arguments: [], options: {} }
    })!
    expect(added).toBe('/* @omit */\n{\n  "a": 1\n}')
    expect(
      applyTransformerEdit(added, comment(added, ['omit']), {
        kind: 'add',
        statement: { name: 'import', arguments: ['./a.json'], options: {} }
      })
    ).toBe('/* @omit @import(./a.json) */\n{\n  "a": 1\n}')
    const block = '/**\n * @omit\n */\n{}'
    expect(
      applyTransformerEdit(block, comment(block, ['omit']), {
        kind: 'add',
        statement: { name: 'extend', arguments: ['./b.json'], options: {} }
      })
    ).toBe('/**\n * @omit\n * @extend(./b.json)\n */\n{}')
  })

  it('adds statements below an ignore comment instead of into it', () => {
    const source = '/* salp-ignore a/b: why */\n{}'
    const edit = applyStructuredTransformerEdit(source, comment(source, []), {
      kind: 'add',
      statement: { name: 'omit', arguments: [], options: {} }
    })!
    expect(edit.source).toBe('/* salp-ignore a/b: why \n@omit */\n{}')
    const entry = edit.comment!.statements[0]!
    expect(edit.source.slice(entry.start, entry.end)).toBe('@omit')

    const wrapped = '/* salp-ignore a/b: set\n by others */\n{}'
    expect(
      applyStructuredTransformerEdit(wrapped, comment(wrapped, []), {
        kind: 'add',
        statement: { name: 'omit', arguments: [], options: {} }
      })!.source
    ).toBe('/* salp-ignore a/b: set\n by others \n@omit */\n{}')
  })

  it('leaves numbers and switches as they are, but quotes names that look like one', () => {
    const edit = applyStructuredTransformerEdit('{}', null, {
      kind: 'add',
      statement: {
        name: 'variant',
        arguments: ['./base.json', '3', 'null', '1e3', 'x, y', 'step_1'],
        options: { level: '5', omit: 'true', id: '42' },
        names: ['1e3', 'x, y', 'step_1', '42']
      }
    })!
    expect(edit.source).toBe(
      '/* @variant<level=5, omit=true, id="42">(./base.json, 3, null, "1e3", "x, y", step_1) */\n{}'
    )
  })

  it('keeps the quotes of a name that stays', () => {
    const source = "/* @debug('a:b') */\n{}"
    const parsed = comment(source, ['debug'])
    const statement = parsed.statements[0]!
    statement.arguments = ['a:b']
    statement.argumentLiterals = ["'a:b'"]
    const names = ['a:b', 'c:d']
    const edit = applyStructuredTransformerEdit(source, parsed, {
      kind: 'set',
      index: 0,
      statement: { name: 'debug', arguments: names, options: {}, names }
    })!
    expect(edit.source).toBe("/* @debug('a:b', c:d) */\n{}")
  })

  it.each(['"false"', 'false', '"42"', '42', '""'])(
    'keeps the argument and option literal %s when changing only mode',
    literal => {
      const source = `/* @demo<mode=a, value=${literal}>(first, ${literal}) */\n{}`
      const parsed = comment(source, ['demo'])
      const statement = parsed.statements[0]!
      // The server reports quoted and unquoted values alike, and how they are written.
      const value = String(JSON.parse(literal))
      statement.arguments = ['first', value]
      statement.argumentLiterals = ['first', literal]
      statement.options = { mode: 'a', value }
      statement.optionLiterals = { mode: 'a', value: literal }
      const edited = applyStructuredTransformerEdit(source, parsed, {
        kind: 'set',
        index: 0,
        statement: { ...statement, options: { ...statement.options, mode: 'b' } }
      })!
      expect(edited.source).toBe(source.replace('mode=a', 'mode=b'))
      // Also in the next edit, before the server has parsed the first one.
      const again = applyStructuredTransformerEdit(edited.source, edited.comment, {
        kind: 'set',
        index: 0,
        statement: { ...edited.comment!.statements[0]!, arguments: [value] }
      })!
      expect(again.source).toBe(`/* @demo<mode=b, value=${literal}>(${literal}) */\n{}`)
      const cleared = applyStructuredTransformerEdit(again.source, again.comment, {
        kind: 'set',
        index: 0,
        statement: { name: 'demo', arguments: ['"'], options: {} }
      })!
      expect(cleared.source).toBe('/* @demo("\\"") */\n{}')
    }
  )

  it('replaces and removes statements', () => {
    const source = '/**\n * @import(./a.json)\n * @omit\n */\n{}'
    const parsed = comment(source, ['import', 'omit'])
    expect(
      applyTransformerEdit(source, parsed, {
        kind: 'set',
        index: 0,
        statement: { name: 'import', arguments: ['./a.json', './b.json'], options: {} }
      })
    ).toBe('/**\n * @import(./a.json, ./b.json)\n * @omit\n */\n{}')
    expect(applyTransformerEdit(source, parsed, { kind: 'remove', index: 1 })).toBe(
      '/**\n * @import(./a.json)\n */\n{}'
    )
    const single = '/* @omit */\n{}'
    expect(
      applyTransformerEdit(single, comment(single, ['omit']), { kind: 'remove', index: 0 })
    ).toBe('{}')
  })

  it('preserves documentation when removing the last transformer', () => {
    const source = '/**\n * Shared settings for this pack.\n * @omit\n */\n{}'
    expect(
      applyTransformerEdit(source, comment(source, ['omit']), { kind: 'remove', index: 0 })
    ).toBe('/**\n * Shared settings for this pack.\n */\n{}')
  })

  it('refuses values that would end the comment', () => {
    expect(
      applyTransformerEdit('{}', null, {
        kind: 'add',
        statement: { name: 'import', arguments: ['*/'], options: {} }
      })
    ).toBeNull()
  })

  it('advances ranges through consecutive edits without reparsing, including duplicate statements and Unicode', () => {
    let current: { source: string; comment: TransformerCommentSource | null } = {
      source: '{}',
      comment: null
    }
    const statement = { name: 'import', arguments: ['./über.json'], options: {} }
    const edits: Array<TransformerEdit> = [
      { kind: 'add' as const, statement },
      { kind: 'add' as const, statement },
      {
        kind: 'set' as const,
        index: 0,
        statement: {
          ...statement,
          arguments: ['./longer name.json'],
          options: { array: 'replace' }
        }
      },
      { kind: 'remove' as const, index: 0 },
      {
        kind: 'set' as const,
        index: 0,
        statement: { name: 'omit', arguments: [], options: {} }
      },
      { kind: 'remove' as const, index: 0 }
    ]
    for (const edit of edits) {
      current = applyStructuredTransformerEdit(current.source, current.comment, edit)!
      expect(current).not.toBeNull()
      for (const entry of current.comment?.statements ?? []) {
        expect(current.source.slice(entry.start, entry.end)).toBe(formatTransformerStatement(entry))
      }
      if (current.comment)
        expect(current.source.slice(current.comment.end - 2, current.comment.end)).toBe('*/')
    }
    expect(current).toEqual({ source: '{}', comment: null })
  })

  it('keeps documented multiline comments editable after removing a statement', () => {
    const source = '/**\n * Pack notes.\n * @omit\n */\n{}'
    const removed = applyStructuredTransformerEdit(source, comment(source, ['omit']), {
      kind: 'remove',
      index: 0
    })!
    expect(removed.comment?.statements).toEqual([])
    const added = applyStructuredTransformerEdit(removed.source, removed.comment, {
      kind: 'add',
      statement: { name: 'omit', arguments: [], options: {} }
    })!
    expect(added.source).toBe(source)
    const entry = added.comment!.statements[0]!
    expect(added.source.slice(entry.start, entry.end)).toBe('@omit')
  })

  it('refuses stale offsets', () => {
    const source = '/* @omit */\n{}'
    const stale = comment(source, ['omit'])
    expect(applyTransformerEdit(`  ${source}`, stale, { kind: 'remove', index: 0 })).toBeNull()
  })
})

describe('notes beside the statements', () => {
  it.each([
    ['only statements', '/* @omit */', []],
    ['several on one line', '/* @extend(./a.json, "b (1).json") @omit @debug */', []],
    ['one on each line', '/**\n * @import<array=replace>(./a.json)\n *\n * @omit\n */', []],
    ['windows line ends', '/**\r\n * @omit\r\n */', []],
    ['a list on several lines', '/* @import(\n  ./a.json,\n  ./b.json\n) */', []],
    ['one with nothing in its lists', '/* @omit<>() @mine:step< >( ) */', []],
    ['one with a comma at the end', '/* @import<array=replace, >(./a.json, ) */', []],
    ['one with quotes', `/* @mine:step<a=",=>", b=''>(",)", '@') */`, []],
    ['a note on the same line', '/* A bee. @omit */', ['/* A bee. */']],
    ['a note behind one', '/* @extend(./a.json) for its wings */', ['/* for its wings */']],
    [
      'notes above',
      '/**\n * A bee.\n *\n * It stings.\n *\n * @omit\n */',
      ['/**', '* A bee.', '*', '* It stings.', '*/']
    ],
    ['notes below', '/* @omit\n\n * A bee.\n */', ['/*', '* A bee.', '*/']],
    ['an ignore', '/* salp-ignore a/b: hits @s\n @omit */', ['/* salp-ignore a/b: hits @s', '*/']]
  ])('leaves out %s', (_, source, notes) => {
    expect(notesIn(source)).toEqual(notes)
  })

  it.each([
    '/* A bee. */',
    '/**\n * A bee.\n *\n */',
    '/* */',
    '/* Ask me@bees.example why */',
    '/* salp-ignore a/b: hits @s */',
    // The user has to see what is wrong with these.
    '/* @import(./a.json */',
    '/* @omit this one */',
    '/* @import(,./a.json) */',
    '/* @import(./a.json, ,./b.json) */',
    '/* @import(./a@b.json) */',
    '/* @import<array=replace>(,./a.json) */',
    '/* @import<omit>(./a.json) */',
    '/* @import<omit=>(./a.json) */',
    '/* @import<=true>(./a.json) */',
    '/* @import<a=b=c>(./a.json) */'
  ])('leaves %j as it is', source => {
    expect(notesIn(source)).toBeNull()
  })
})
