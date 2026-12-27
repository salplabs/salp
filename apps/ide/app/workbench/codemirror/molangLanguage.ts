import { StreamLanguage, type StringStream } from '@codemirror/language'
import { tags } from '@lezer/highlight'

const NAMESPACES = new Set([
  'query',
  'q',
  'variable',
  'v',
  'temp',
  't',
  'context',
  'c',
  'math',
  'geometry',
  'material',
  'texture',
  'array'
])
const KEYWORDS = new Set(['return', 'loop', 'for_each', 'break', 'continue', 'this'])

type MolangState = { afterNamespace: boolean }

/**
 * Local Molang highlighting. Expression fields render immediately and stay
 * readable offline; LSP semantic tokens refine it once the server attaches.
 */
const molangStream = StreamLanguage.define<MolangState>({
  name: 'molang',
  startState: () => ({ afterNamespace: false }),
  token(stream: StringStream, state: MolangState) {
    if (stream.eatSpace()) return null
    if (stream.match(/^\/\/.*/)) return 'comment'
    if (stream.match(/^'[^']*'?/)) return 'string'
    if (stream.match(/^(?:\d+\.?\d*|\.\d+)f?/i)) {
      state.afterNamespace = false
      return 'number'
    }
    const word = stream.match(/^[a-z_][a-z0-9_]*/i) as RegExpMatchArray | null
    if (word) {
      const name = word[0].toLowerCase()
      if (state.afterNamespace) {
        state.afterNamespace = false
        // math.sin(…) and query.is_on_ground(…) read as calls; variable.x as a member.
        return stream.match(/^\s*\(/, false) ? 'molangCall' : 'propertyName'
      }
      if (stream.peek() === '.' && NAMESPACES.has(name)) {
        state.afterNamespace = true
        return 'namespace'
      }
      if (KEYWORDS.has(name)) return 'keyword'
      if (name === 'true' || name === 'false') return 'bool'
      return 'variableName'
    }
    if (stream.eat('.')) return 'punctuation'
    if (stream.match(/^(?:->|\?\?|&&|\|\||[=!<>]=|[-+*/<>!?:=])/)) return 'operator'
    stream.next()
    return 'punctuation'
  },
  tokenTable: {
    molangCall: tags.function(tags.variableName),
    namespace: tags.namespace
  }
})

export function molang() {
  return molangStream
}
