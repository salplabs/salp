import { describe, expect, it } from 'vite-plus/test'
import { langValues, parseLangEntries, upsertLangEntries } from './langFile'

describe('parseLangEntries', () => {
  it('reads keys and values, skipping comments and trailing comments', () => {
    const source =
      '## header\n# note=not an entry\nentity.demo:pig.name=Pig\t# the pig\n  item.x = X \nbad line\n=no key\n'
    expect(parseLangEntries(source)).toEqual([
      { key: 'entity.demo:pig.name', value: 'Pig', line: 2 },
      { key: 'item.x', value: 'X', line: 3 }
    ])
  })

  it('reads CRLF files and a byte order mark', () => {
    expect(parseLangEntries('﻿a=1\r\nb=2\r\n').map(entry => [entry.key, entry.value])).toEqual([
      ['a', '1'],
      ['b', '2']
    ])
  })

  it('keeps the last definition of a key, as the game does', () => {
    expect(langValues('a=first\na=second\n').get('a')).toBe('second')
  })
})

describe('upsertLangEntries', () => {
  it('starts a missing file', () => {
    expect(upsertLangEntries(null, [['a', 'A']])).toBe('a=A\n')
  })

  it('replaces the effective definition and appends new keys', () => {
    expect(
      upsertLangEntries('# c\na=old\nb=keep\na=effective\t# note', [
        ['a', 'new'],
        ['c', 'line\nbreak']
      ])
    ).toBe('# c\na=old\nb=keep\na=new\t# note\nc=line break\n')
  })

  it('never edits a commented-out key', () => {
    expect(upsertLangEntries('#a=commented\n', [['a', 'A']])).toBe('#a=commented\na=A\n')
  })

  it('keeps CRLF line endings and a byte order mark', () => {
    expect(upsertLangEntries('﻿a=1\r\nb=2\r\n', [['b', '3']])).toBe('﻿a=1\r\nb=3\r\n')
  })
})
