import { StreamLanguage } from '@codemirror/language'

/** Bedrock text stays readable before the shared LSP has attached. */
export const langLanguage = StreamLanguage.define<{ value: boolean }>({
  name: 'lang',
  startState: () => ({ value: false }),
  token(stream, state) {
    if (stream.sol()) {
      state.value = false
      if (stream.match(/^\s*(?:#|\/\/).*/)) return 'comment'
    }
    if (!state.value) {
      if (stream.eat('=')) {
        state.value = true
        return 'operator'
      }
      if (stream.eatSpace()) return null
      stream.eatWhile(/[^=]/)
      return 'propertyName'
    }
    if (stream.match(/^\t#.*/)) return 'comment'
    while (!stream.eol() && !stream.match(/^\t#/, false)) stream.next()
    return 'string'
  },
  languageData: {
    commentTokens: { line: '#' }
  }
})
