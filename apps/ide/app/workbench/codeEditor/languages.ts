import { manifestLanguage } from '@salpland/pegea/lexer'
import {
  createBlockLanguage,
  javascript,
  json,
  lang,
  mcfunction,
  molang,
  plainText,
  type Language
} from '@salpland/pegea/languages'
import { renderCode } from '@salpland/pegea/features'
import { contributedLanguage, type ContributedLanguage } from '../../extensions/languages'
import { languageFromPath } from './editorLanguage'

const LANGUAGES: Record<string, Language> = {
  json,
  jsonc: json,
  javascript,
  typescript: javascript,
  mcfunction,
  lang,
  molang
}

/** A language of an extension stays the same object, so documents keep their colors. */
const contributed = new WeakMap<ContributedLanguage, Language>()

/** How the editor reads a language. Local colors are the base layer for server tokens. */
export function codeLanguage(id: string, languages?: readonly ContributedLanguage[]): Language {
  const known = Object.hasOwn(LANGUAGES, id) && LANGUAGES[id]
  if (known) return known
  const description = contributedLanguage(id, languages)
  if (!description) return plainText
  let language = contributed.get(description)
  if (!language) {
    const { lineComment, indentation, lexer } = description
    language = createBlockLanguage({
      name: id,
      lineComment: lineComment ?? undefined,
      indentation: indentation ?? undefined
    })
    if (lexer) {
      try {
        const local = manifestLanguage(id, lexer)
        language = { ...language, ...local, lineComment: local.lineComment ?? language.lineComment }
      } catch {
        // Discovery reports invalid manifests. A stale server registration still opens as text.
        language = plainText
      }
    }
    contributed.set(description, language)
  }
  return language
}

/** Markdown names languages, not extensions. */
const NAMES: Record<string, string> = { js: 'javascript', ts: 'javascript', material: 'jsonc' }

/** The language of a piece of code, by its name in Markdown or by the name of its file. */
export function namedLanguage(name: string): Language {
  if (name.includes('.')) return codeLanguage(languageFromPath(name))
  const id = NAMES[name] ?? name
  return LANGUAGES[id] ?? codeLanguage(languageFromPath(`code.${name}`))
}

/** A piece of code in the colors of the editor. The language goes by its name in Markdown. */
export function coloredCode(code: string, language: string): HTMLElement {
  const element = document.createElement('span')
  element.className = 'salp-code-colors'
  element.append(renderCode(code, namedLanguage(language)))
  return element
}
