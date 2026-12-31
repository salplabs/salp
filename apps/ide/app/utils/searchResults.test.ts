import { describe, expect, it } from 'vitest'
import type { ProjectSearchMatch } from '@salplabs/ide-runtime/protocol'
import { groupSearchMatches, parseGlobList, searchPreview } from './searchResults'

function match(
  path: string,
  line: number,
  column: number,
  endColumn: number,
  preview: string
): ProjectSearchMatch {
  return { path, line, column, endColumn, preview }
}

describe('searchResults', () => {
  it('groups matches per file in path and line order', () => {
    const groups = groupSearchMatches([
      match('b.json', 3, 1, 2, 'x'),
      match('a10.json', 1, 1, 2, 'x'),
      match('b.json', 1, 1, 2, 'x'),
      match('a2.json', 1, 1, 2, 'x')
    ])
    expect(groups.map(group => group.path)).toEqual(['a2.json', 'a10.json', 'b.json'])
    expect(groups[2]!.matches.map(entry => entry.line)).toEqual([1, 3])
  })

  it('builds a trimmed preview around the match', () => {
    expect(searchPreview(match('a', 1, 7, 10, '    "cow": 1'))).toEqual({
      before: '"c',
      match: 'ow"',
      after: ': 1'
    })
    const long = searchPreview(match('a', 1, 61, 64, `${'x'.repeat(60)}cow`), 10)
    expect(long.before).toBe(`…${'x'.repeat(9)}`)
    expect(long.match).toBe('cow')
  })

  it('parses include/exclude globs', () => {
    expect(parseGlobList('BP/entities, *.png,  ,RP/')).toEqual(['BP/entities/**', '*.png', 'RP/**'])
  })

  it('highlights bounded previews with absolute UTF-16 source columns', () => {
    expect(
      searchPreview({
        ...match('long', 1, 103, 109, '😀needle tail'),
        previewStartColumn: 101,
        previewTruncatedEnd: true
      })
    ).toEqual({ before: '…😀', match: 'needle', after: ' tail…' })
    expect(
      searchPreview({
        ...match('long', 1, 1, 10_001, 'needle'),
        previewStartColumn: 1,
        previewTruncatedEnd: true
      })
    ).toEqual({ before: '', match: 'needle', after: '…' })
  })
})
