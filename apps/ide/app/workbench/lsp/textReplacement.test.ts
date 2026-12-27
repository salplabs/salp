import { ChangeSet, Text } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { textReplacement } from './textReplacement'

const text = (source: string) => Text.of(source.split('\n'))

/** Applying the replacement must reproduce `next` exactly. */
function roundTrip(previous: string, next: string) {
  const document = text(previous)
  const replacement = textReplacement(document, next)
  if (!replacement) {
    expect(next).toBe(previous)
    return null
  }
  const applied = ChangeSet.of(replacement, document.length).apply(document).toString()
  expect(applied).toBe(next)
  return replacement
}

describe('textReplacement', () => {
  it('reports equal documents as unchanged', () => {
    expect(textReplacement(text(''), '')).toBeNull()
    expect(textReplacement(text('a\nb\n'), 'a\nb\n')).toBeNull()
  })

  it('replaces only the span between the common prefix and suffix', () => {
    expect(roundTrip('{\n  "a": 1,\n  "b": 2\n}', '{\n  "a": 10,\n  "b": 2\n}')).toEqual({
      from: 10,
      to: 10,
      insert: '0'
    })
    expect(roundTrip('abc\ndef', 'abc\nxyz\ndef')).toEqual({ from: 4, to: 4, insert: 'xyz\n' })
    expect(roundTrip('abc\nxyz\ndef', 'abc\ndef')).toEqual({ from: 4, to: 8, insert: '' })
    expect(roundTrip('', 'new')).toEqual({ from: 0, to: 0, insert: 'new' })
    expect(roundTrip('old', '')).toEqual({ from: 0, to: 3, insert: '' })
  })

  it('never lets the prefix and suffix overlap on repeated text', () => {
    expect(roundTrip('aaaa', 'aa')).toEqual({ from: 2, to: 4, insert: '' })
    expect(roundTrip('aa', 'aaaa')).toEqual({ from: 2, to: 2, insert: 'aa' })
    expect(roundTrip('a\na', 'a\na\na')).toEqual({ from: 3, to: 3, insert: '\na' })
  })

  it('keeps surrogate pairs whole at both ends', () => {
    // 😀 and 😁 share their high surrogate; 😀 and 🙀 share the low one.
    expect(roundTrip('x😀y', 'x😁y')).toEqual({ from: 1, to: 3, insert: '😁' })
    expect(roundTrip('x😀y', 'x🙀y')).toEqual({ from: 1, to: 3, insert: '🙀' })
  })

  it('finds edits in documents spanning several 4096-character blocks', () => {
    const block = 4096
    // 64 characters, a divisor of the block size, so misplaced blocks still
    // compare equal and a wrong slice bound yields a wrong range.
    const line = 'abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz"\n'
    const previous = line.repeat(Math.ceil((block * 3 + 100) / line.length))
    const at = [
      0,
      1,
      block - 1,
      block,
      block + 1,
      2 * block,
      previous.length >> 1,
      previous.length - block,
      previous.length - 1,
      previous.length
    ]
    for (const offset of at) {
      for (const [removed, inserted] of [
        [0, 'X'],
        [1, ''],
        [3, 'YZ'],
        [block + 7, '']
      ] as const) {
        const end = Math.min(previous.length, offset + removed)
        const next = previous.slice(0, offset) + inserted + previous.slice(end)
        const replacement = roundTrip(previous, next)
        if (replacement) {
          // The span never grows past the edit by more than the repeated
          // text that makes its ends ambiguous (one line here).
          expect(replacement.to - replacement.from).toBeLessThanOrEqual(end - offset + line.length)
        }
      }
    }
    // A surrogate pair straddling a block boundary keeps both halves.
    const emoji = 'a'.repeat(block - 1) + '😀' + 'b'.repeat(block * 2)
    expect(roundTrip(emoji, emoji.replace('😀', '🙀'))).toEqual({
      from: block - 1,
      to: block + 1,
      insert: '🙀'
    })
    const tail = 'b'.repeat(block * 2) + '😀' + 'a'.repeat(block - 1)
    expect(roundTrip(tail, tail.replace('😀', '😁'))).toEqual({
      from: block * 2,
      to: block * 2 + 2,
      insert: '😁'
    })
  })

  it('matches a per-character scan on documents of repeated blocks', () => {
    // Per-character reference with the same surrogate rules.
    const naive = (previous: string, next: string) => {
      if (previous === next) return null
      const shorter = Math.min(previous.length, next.length)
      let prefix = 0
      while (prefix < shorter && previous[prefix] === next[prefix]) prefix++
      if (prefix > 0 && /[\uD800-\uDBFF]/u.test(next[prefix - 1]!)) prefix--
      let suffix = 0
      while (
        suffix < shorter - prefix &&
        previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
      )
        suffix++
      if (suffix > 0 && /[\uDC00-\uDFFF]/u.test(next[next.length - suffix]!)) suffix--
      return {
        from: prefix,
        to: previous.length - suffix,
        insert: next.slice(prefix, next.length - suffix)
      }
    }
    const block = 4096
    // Documents of repeated blocks make misplaced block compares succeed, so a
    // wrong slice bound or limit shows up as a wrong range rather than a
    // slower scan. Every block-level edit is tried, also shifted by one.
    const fills = ['a'.repeat(block), 'b'.repeat(block), '😀'.repeat(block / 2)]
    const sequences = (length: number): string[][] =>
      length === 0
        ? [[]]
        : sequences(length - 1).flatMap(rest => fills.map(fill => [fill, ...rest]))
    const documents = [1, 2, 3].flatMap(sequences)
    const insertions = [0, 1, 2].flatMap(sequences).map(parts => parts.join(''))
    let cases = 0
    for (const parts of documents) {
      const previous = parts.join('')
      for (let start = 0; start <= parts.length; start++) {
        for (let end = start; end <= parts.length; end++) {
          for (const inserted of insertions) {
            for (const shift of [0, 1]) {
              const at = Math.min(previous.length, start * block + shift)
              const to = Math.min(previous.length, Math.max(at, end * block + shift))
              const next = previous.slice(0, at) + inserted + previous.slice(to)
              expect(textReplacement(text(previous), next), `${at}..${to}`).toEqual(
                naive(previous, next)
              )
              cases++
            }
          }
        }
      }
    }
    expect(cases).toBe(8658)
  })

  it('matches a full replacement on random edits of multiline documents', () => {
    let seed = 0x2545f491
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) >>> 0
      return seed % limit
    }
    const alphabet = ['a', 'b', '\n', ' ', '😀', '"']
    const word = (limit: number) =>
      Array.from({ length: random(limit) }, () => alphabet[random(alphabet.length)]).join('')
    for (let run = 0; run < 2000; run++) {
      const previous = word(40)
      const at = random(previous.length + 1)
      const end = Math.min(previous.length, at + random(6))
      roundTrip(previous, previous.slice(0, at) + word(6) + previous.slice(end))
      roundTrip(previous, word(40))
    }
  })
})
