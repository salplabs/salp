import { StreamLanguage, type StringStream } from '@codemirror/language'
import { tags } from '@lezer/highlight'

type Mode = 'prose' | 'name' | 'afterName' | 'option' | 'value' | 'argument'
type TransformerState = { mode: Mode; quote: string | null; escaped: boolean }

/** Immediate, offline highlighting of the directive DSL; execution and editor
 * validation remain owned by the shared Rust parser. Mounted only in the
 * executable leading JSONC block comment by jsoncLanguage. */
export const transformerLanguage = StreamLanguage.define<TransformerState>({
  name: 'salp-transformer',
  startState: () => ({ mode: 'prose', quote: null, escaped: false }),
  token(stream: StringStream, state: TransformerState): string | null {
    if (stream.sol()) {
      if (state.mode === 'name') state.mode = 'prose'
      // The physical line break consumes any pending escape in a string.
      state.escaped = false
    }
    if (state.quote) return quotedToken(stream, state)
    if (stream.eatSpace()) return null

    if (!['value', 'argument'].includes(state.mode) && stream.match(/^@[a-z0-9_:-]*/i)) {
      state.mode = 'name'
      return 'transformerName'
    }
    const next = stream.peek()
    if ((state.mode === 'name' || state.mode === 'afterName') && (next === '<' || next === '(')) {
      stream.next()
      state.mode = next === '<' ? 'option' : 'argument'
      return 'operator'
    }
    if (state.mode === 'name' || state.mode === 'afterName') state.mode = 'prose'
    if (state.mode === 'prose') {
      if (!stream.match(/^[^@]+/)) stream.next()
      return 'comment'
    }
    if (next === '=' && state.mode === 'option') {
      stream.next()
      state.mode = 'value'
      return 'operator'
    }
    if (next === ',' && ['option', 'value', 'argument'].includes(state.mode)) {
      stream.next()
      if (state.mode !== 'argument') state.mode = 'option'
      return 'operator'
    }
    if (next === '>' && (state.mode === 'option' || state.mode === 'value')) {
      stream.next()
      state.mode = 'afterName'
      return 'operator'
    }
    if (next === ')' && state.mode === 'argument') {
      stream.next()
      state.mode = 'prose'
      return 'operator'
    }
    if (next === '"' || next === "'") {
      stream.next()
      state.quote = next
      state.escaped = false
      return quotedToken(stream, state)
    }
    const scalar = stream.match(/^[^\s=,>)]+/) as RegExpMatchArray | null
    if (scalar) {
      if (state.mode === 'option') return 'propertyName'
      if (['true', 'false', 'null'].includes(scalar[0])) return 'keyword'
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(scalar[0])) return 'number'
      return 'string'
    }
    stream.next()
    return 'operator'
  },
  tokenTable: { transformerName: tags.function(tags.variableName) }
})

function quotedToken(stream: StringStream, state: TransformerState): string {
  while (!stream.eol()) {
    const char = stream.next()
    if (state.escaped) state.escaped = false
    else if (char === '\\') state.escaped = true
    else if (char === state.quote) {
      state.quote = null
      break
    }
  }
  return 'string'
}
