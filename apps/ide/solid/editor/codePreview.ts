import type { EditorSyntaxRole } from '../../app/workbench/codemirror/editorTheme'

type CodeToken = { text: string; role?: EditorSyntaxRole }

const MOLANG =
  /(\s+)|('(?:[^'\\]|\\.)*'?)|(\d+(?:\.\d+)?f?)|((?:query|q|variable|v|temp|t|context|c|math|geometry|material|texture|array)\.[A-Za-z_][\w.]*)|([A-Za-z_]\w*)|(&&|\|\||[=!<>]=|->|\?\?|[-+*/%<>=!?:])|([;,()[\]{}])|(.)/gy
const MOLANG_KEYWORDS = new Set([
  'return',
  'loop',
  'for_each',
  'break',
  'continue',
  'this',
  'true',
  'false'
])
const FUNCTION_NAMESPACES = new Set(['query', 'q', 'math'])

/** A fast lexical highlight for previews; the live editor uses the full grammar and language server. */
export function tokenizeMolang(source: string): CodeToken[] {
  const tokens: CodeToken[] = []
  MOLANG.lastIndex = 0
  for (let match = MOLANG.exec(source); match; match = MOLANG.exec(source)) {
    const [text, space, string, number, scoped, word, operator, punctuation] = match
    const role: EditorSyntaxRole | undefined = space
      ? undefined
      : string
        ? 'string'
        : number
          ? 'number'
          : scoped
            ? FUNCTION_NAMESPACES.has(scoped.slice(0, scoped.indexOf('.')))
              ? 'function'
              : 'property'
            : word
              ? MOLANG_KEYWORDS.has(word.toLowerCase())
                ? 'keyword'
                : 'name'
              : operator
                ? 'operator'
                : punctuation
                  ? 'punctuation'
                  : 'invalid'
    tokens.push({ text, ...(role ? { role } : {}) })
  }
  return tokens
}

const COMMAND =
  /(\s+)|("(?:[^"\\]|\\.)*"?)|(@[aeprsn](?:\[[^\]]*\]?)?)|([~^]?-?\d+(?:\.\d+)?|[~^])|([\w:./-]+)|(.)/gy

export function tokenizeMcfunction(source: string): CodeToken[] {
  const tokens: CodeToken[] = []
  let first = true
  COMMAND.lastIndex = 0
  for (let match = COMMAND.exec(source); match; match = COMMAND.exec(source)) {
    const [text, space, string, selector, number, word] = match
    let role: EditorSyntaxRole | undefined
    if (space) role = undefined
    else if (first && (word || text === '/')) role = 'keyword'
    else
      role = string
        ? 'string'
        : selector
          ? 'property'
          : number
            ? 'number'
            : word
              ? 'name'
              : 'punctuation'
    if (!space && text !== '/') first = false
    tokens.push({ text, ...(role ? { role } : {}) })
  }
  return tokens
}

export function tokenizeCode(source: string, language: string): CodeToken[] {
  if (language === 'molang') return tokenizeMolang(source)
  if (language === 'mcfunction') return tokenizeMcfunction(source)
  return [{ text: source }]
}
