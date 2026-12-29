import type { Language } from '../language/language'
import { TokenRuns, runEnd, runRole, TOKEN_ROLES } from '../language/tokens'
import { composeFlow, stateAfter } from '../text/flow'
import { BracketList, rise, lowest } from '../text/reading'
import { Text } from '../text/text'

export interface LexerExample {
  readonly source: string
  /** Expected non-plain tokens, as "role text". */
  readonly tokens: readonly string[]
  /** Active brackets, in order. */
  readonly brackets: string
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

/** Reproducible checks for finite lexers. Throws on the first counterexample. */
export function verifyLanguage(
  language: Language,
  examples: readonly LexerExample[],
  rounds = 6000
) {
  const { scan, advance, findBrackets, sumBrackets, stateCount } = language
  check(scan && stateCount, 'Expected scan and stateCount')
  check(examples.length, 'Supply at least one independent example')
  const runs = new TokenRuns()
  const found = new BracketList()
  const partial = new BracketList()
  const pieces = [
    ...'\'"`/*\\${}[]()=#.~@-;\t \n',
    'word',
    'return',
    '1.5',
    '//',
    '/*',
    '*/',
    'é',
    '😀'
  ]
  let seed = 7
  function next(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % n
  }
  function paint(
    doc: Text,
    start: number,
    length: number,
    from: number,
    to: number,
    state: number,
    tokens?: string[]
  ) {
    const text = doc.slice(start + from, start + to)
    runs.reset()
    const after = language.tokenize(text, state, runs, doc, {
      from: start + from,
      start: from,
      length
    })
    runs.finish(text.length)
    const roles = new Uint8Array(text.length)
    let at = 0
    for (let i = 0; i < runs.length; i++) {
      const run = runs.data[i]!
      const end = runEnd(run),
        role = runRole(run)
      check(end > at && end <= text.length && TOKEN_ROLES[role], 'Invalid run in ' + text)
      if (role) tokens?.push(TOKEN_ROLES[role] + ' ' + text.slice(at, end))
      roles.fill(role, at, end)
      at = end
    }
    if (to === length)
      check(
        after === advance(text + '\n', 0, text.length + 1, state),
        'Wrong newline state in ' + JSON.stringify([text, state, after])
      )
    return roles
  }
  function verify(source: string, example?: LexerExample) {
    const cut = next(source.length + 1)
    const left = source.slice(0, cut),
      right = source.slice(cut)
    const flow = scan!(source)
    check(
      flow === composeFlow(scan!(left), scan!(right)),
      'Split flow ' + JSON.stringify([source, cut])
    )
    const doc = Text.of(source, language)
    for (let state = 0; state < stateCount!; state++) {
      const end = advance(source, 0, source.length, state)
      check(
        stateAfter(flow, state) === end && end >= 0 && end < stateCount!,
        'Wrong destination ' + JSON.stringify([source, state])
      )
      if (!source.includes('\n')) paint(doc, 0, source.length, 0, source.length, state)
      if (!findBrackets) {
        if (example) check(!example.brackets.length, 'Expected a bracket finder')
        continue
      }
      found.count = 0
      check(findBrackets(source, 0, source.length, state, found) === end, 'Wrong bracket state')
      partial.count = 0
      const middle = findBrackets(source, 0, cut, state, partial)
      const before = partial.count
      check(
        middle === advance(source, 0, cut, state) &&
          findBrackets(source, cut, source.length, middle, partial) === end &&
          partial.count === found.count,
        'Wrong split bracket state'
      )
      let depth = 0,
        min = 0,
        previous = -1,
        active = ''
      for (let i = 0; i < found.count; i++) {
        const entry = found.data[i]!,
          at = entry >> 1
        check(
          partial.data[i]! + (i < before ? 0 : cut * 2) === entry,
          'Wrong split bracket position'
        )
        const char = source[at]!
        check(
          at > previous && '{}[]()'.includes(char) && (entry & 1) === Number('}])'.includes(char)),
          'Invalid bracket'
        )
        previous = at
        active += char
        depth += entry & 1 ? -1 : 1
        min = Math.min(min, depth)
      }
      if (!state && example) check(active === example.brackets, 'Wrong brackets ' + active)
      if (sumBrackets)
        check(
          sumBrackets(source, state) === end && rise === depth && lowest === min,
          'Wrong bracket summary'
        )
    }
    const tokens: string[] = []
    let position = 0
    for (const line of source.split('\n')) {
      const length = line.length
      const roles = paint(doc, position, length, 0, length, doc.stateAt(position), tokens)
      const start = example ? 0 : next(length + 1)
      for (let at = start; at <= (example ? length : start); at++) {
        const suffix = paint(doc, position, length, at, length, doc.stateAt(position + at))
        const prefix = paint(doc, position, length, 0, at, doc.stateAt(position))
        check(
          roles.every((role, i) => role === (i < at ? prefix[i] : suffix[i - at])),
          'Wrong color at cut ' + JSON.stringify([source, at])
        )
      }
      position += length + 1
    }
    if (example)
      check(
        JSON.stringify(tokens) === JSON.stringify(example.tokens),
        'Unexpected tokens ' + JSON.stringify(tokens)
      )
  }
  for (const example of examples) verify(example.source, example)
  for (let i = 0; i < rounds; i++) {
    let source = ''
    for (let n = next(24); n > 0; n--) source += pieces[next(pieces.length)]
    verify(source)
  }
  for (const cut of [511, 512, 513, 32767, 32768, 32769]) {
    const source = ' '.repeat(cut - 1) + '😀/* } */[\n"abc"\n]'
    const doc = Text.of(source, language)
    const edit = doc.replace(cut, cut, doc.create("'"))
    for (const text of [doc, edit, edit.replace(cut, cut + 1, doc.create(''))]) {
      const full = text.toString()
      for (let at = cut - 1; at <= full.length; at++)
        check(text.stateAt(at) === advance(full, 0, at, 0), 'Wrong tree state at ' + at)
    }
  }
}
