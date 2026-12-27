import { EditorState, type Extension } from '@codemirror/state'
import { javascript } from '@codemirror/lang-javascript'
import {
  continuedIndent,
  foldService,
  foldInside,
  foldNodeProp,
  indentNodeProp,
  LanguageSupport,
  LRLanguage
} from '@codemirror/language'
import { styleTags, tags } from '@lezer/highlight'
import { parseMixed } from '@lezer/common'
import { parser } from './jsoncParser'
import { molang } from './molangLanguage'
import { langLanguage } from './langLanguage'
import { transformerLanguage } from './transformerLanguage'
import { contributedLanguage, type ContributedLanguage } from '../../extensions/languages'
import type { EditorLanguage } from './editorLanguage'
import { contributedIndentation } from './indent'

export type { EditorLanguage, LspLanguageId } from './editorLanguage'
export { languageFromPath, lspLanguageIdFromPath, isSalpLspLanguage } from './editorLanguage'

/**
 * JSON and JSONC use the comment-aware grammar below. The local grammar owns
 * structural and baseline syntax highlighting so files look correct before
 * LSP semantic tokens arrive; Salp LSP adds diagnostics, schema completion,
 * and richer semantic information when connected.
 *
 * Brace-aware indent lives in the shared editor setup (`salpIndentService`)
 * Tab vs spaces is detected per document (Bedrock packs often use tabs).
 */

export const jsoncLanguage = LRLanguage.define({
  name: 'jsonc',
  parser: parser.configure({
    wrap: parseMixed((node, input) => {
      if (node.name !== 'BlockComment') return null
      // Bound reads so ordinary comments late in a large file do not copy
      // the entire document prefix just to reject it as a directive host.
      for (let from = 0; from < node.from; from += 256) {
        if (!/^[ \t\r\n\f]*$/.test(input.read(from, Math.min(from + 256, node.from)))) return null
      }
      const from = node.from + 2
      const closed = input.read(node.to - 2, node.to) === '*/'
      const to = node.to - (closed ? 2 : 0)
      return from < to ? { parser: transformerLanguage.parser, overlay: [{ from, to }] } : null
    }),
    props: [
      styleTags({
        LineComment: tags.lineComment,
        BlockComment: tags.blockComment,
        PropertyName: tags.propertyName,
        JsonNumber: tags.number,
        True: tags.bool,
        False: tags.bool,
        Null: tags.null,
        '"{" "}" "[" "]" "," ":"': tags.punctuation
      }),
      indentNodeProp.add({
        JsonObject: continuedIndent({ except: /^\s*\}/ }),
        JsonArray: continuedIndent({ except: /^\s*\]/ })
      }),
      foldNodeProp.add({
        'JsonObject JsonArray': foldInside
      })
    ]
  }),
  languageData: {
    commentTokens: { line: '//', block: { open: '/*', close: '*/' } },
    closeBrackets: { brackets: ['[', '{', '"'] },
    indentOnInput: /^\s*[}\]]$/
  }
})

export function jsonc() {
  return new LanguageSupport(jsoncLanguage)
}

/** Fold consecutive comment lines in mcfunction files. */
export function mcfunctionFoldRange(
  state: EditorState,
  lineStart: number,
  _lineEnd: number
): { from: number; to: number } | null {
  const first = state.doc.lineAt(lineStart)
  if (!first.text.trimStart().startsWith('#')) {
    return null
  }

  let last = first.number
  while (
    last < state.doc.lines &&
    state.doc
      .line(last + 1)
      .text.trimStart()
      .startsWith('#')
  ) {
    last++
  }
  if (last === first.number) {
    return null
  }
  return { from: first.to, to: state.doc.line(last).to }
}

const mcfunctionFolding = foldService.of((state, lineStart, lineEnd) =>
  mcfunctionFoldRange(state, lineStart, lineEnd)
)

/** Comment syntax for languages highlighted by the server. */
const hashComments = EditorState.languageData.of(() => [{ commentTokens: { line: '#' } }])

export function languageExtension(
  language: EditorLanguage,
  languages?: readonly ContributedLanguage[]
): Extension {
  switch (language) {
    case 'json':
    case 'jsonc':
      return jsonc()
    case 'javascript':
      return javascript({ typescript: true })
    case 'mcfunction':
      return [mcfunctionFolding, hashComments]
    case 'lang':
      return langLanguage
    case 'molang':
      return molang()
    default: {
      const contribution = contributedLanguage(language, languages)
      const comment = contribution?.lineComment
      return [
        contributedIndentation(contribution?.indentation, comment),
        comment ? EditorState.languageData.of(() => [{ commentTokens: { line: comment } }]) : []
      ]
    }
  }
}
