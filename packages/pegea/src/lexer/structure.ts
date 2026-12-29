import { createTableLexer } from '../language/table'
import type { LexerSpec } from './spec'

/** One graph drives summaries, bracket scans and entry into a partial token. */
export function structure({ comments, strings = [], brackets = '' }: LexerSpec) {
  const line = comments?.line
  const block = comments?.block
  let count = 1
  const slash = line === '//' || block ? count++ : -1
  const dash = line === '--' ? count++ : -1
  const comment = line ? count++ : -1
  const inside = block ? count++ : -1
  const star = block ? count++ : -1
  const quotes = new Uint8Array(128)
  const closing = new Uint8Array(9)
  const escapes = new Uint8Array(9)
  const escaped = new Uint8Array(9)
  const newline = new Uint8Array(9)
  const crossing = block ? ['/*', '*/'] : []
  for (const { quote, escape, multiline } of strings) {
    const state = count++
    quotes[quote.charCodeAt(0)] = state
    closing[state] = quote.charCodeAt(0)
    if (multiline) {
      crossing.push(quote)
      newline[state] = state
    }
    if (escape) {
      escaped[count] = state
      newline[count] = newline[state]!
      escapes[state] = count++
    }
  }
  if (block) newline[inside] = newline[star] = inside
  const single = line?.length === 1 ? line.charCodeAt(0) : -1
  function transition(code: number, state: number) {
    if (code === 10) return newline[state]!
    if (state === comment) return comment
    if (state === inside || state === star)
      return state === star && code === 47 ? 0 : code === 42 ? star : inside
    if (escaped[state]) return escaped[state]!
    if (closing[state])
      return code === closing[state] ? 0 : code === 92 && escapes[state] ? escapes[state]! : state
    if (state === slash && code === 42 && block) return inside
    if (
      code === single ||
      (state === slash && code === 47 && line === '//') ||
      (state === dash && code === 45)
    )
      return comment
    if (code === 47 && slash > 0) return slash
    if (code === 45 && dash > 0) return dash
    return quotes[code] ?? 0
  }
  const classes = [...new Set('\n/*-\\' + (line ?? '') + strings.map(x => x.quote).join(''))]
  const next = [' ', ...classes].map(c =>
    Array.from({ length: count }, (_, s) => transition(c.charCodeAt(0), s))
  )
  const lexer = createTableLexer({
    classes,
    next,
    lineCrossing: crossing,
    brackets: brackets ? { states: [0, slash, dash], pairs: brackets } : undefined
  })
  return {
    lexer,
    count,
    slash,
    dash,
    comment,
    inside,
    star,
    single,
    quotes,
    closing,
    escapes,
    escaped,
    newline
  }
}
