import { Language, LanguageSupport } from '@codemirror/language'
import { highlightTree, tagHighlighter } from '@lezer/highlight'
import { languageExtension } from './languageSupport'
import { languageFromPath } from './editorLanguage'
import { editorSyntaxColor, SYNTAX_TAGS, type EditorSyntaxRole } from './editorTheme'

type CodeSpan = { text: string; color: string | null }

const highlighter = tagHighlighter(
  SYNTAX_TAGS.map(({ role, tag }) => ({ class: role, tag: tag as never }))
)

/** Fences name languages, not extensions. */
const EXTENSIONS: Record<string, string> = { javascript: 'js', typescript: 'ts' }

/** Color code outside an editor, by a file name or a Markdown fence's language. */
export function highlightCode(code: string, language: string): CodeSpan[] {
  const support = languageExtension(
    languageFromPath(language.includes('.') ? language : `code.${EXTENSIONS[language] ?? language}`)
  )
  const parser =
    support instanceof LanguageSupport
      ? support.language.parser
      : support instanceof Language
        ? support.parser
        : null
  if (!parser) return [{ text: code, color: null }]
  const spans: CodeSpan[] = []
  let end = 0
  highlightTree(parser.parse(code), highlighter, (from, to, role) => {
    if (from > end) spans.push({ text: code.slice(end, from), color: null })
    spans.push({
      text: code.slice(from, to),
      color: editorSyntaxColor(role.split(' ')[0] as EditorSyntaxRole)
    })
    end = to
  })
  if (end < code.length) spans.push({ text: code.slice(end), color: null })
  return spans
}
